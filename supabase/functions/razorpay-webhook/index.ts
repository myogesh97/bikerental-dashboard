// Razorpay calls this directly (no customer JWT) when a payment's
// status changes. The trust boundary here is the HMAC signature in
// X-Razorpay-Signature, verified against the raw body before anything
// in the payload is believed - never the client-side "payment
// succeeded" callback in the browser, which is a UX signal only
// (see docs/data-model.md).
import { createClient } from "jsr:@supabase/supabase-js@2";

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature");
  const webhookSecret = Deno.env.get("RAZORPAY_WEBHOOK_SECRET");

  if (!signature || !webhookSecret) {
    return new Response("Missing signature.", { status: 400 });
  }

  const expected = await hmacSha256Hex(webhookSecret, rawBody);
  if (!timingSafeEqual(expected, signature)) {
    console.error("Razorpay webhook signature mismatch");
    return new Response("Invalid signature.", { status: 401 });
  }

  const event = JSON.parse(rawBody);
  const payment = event.payload?.payment?.entity;
  const eventId = req.headers.get("x-razorpay-event-id") ?? `${event.event}:${payment?.id ?? event.created_at}`;
  const razorpayAuth = `Basic ${btoa(`${Deno.env.get("RAZORPAY_KEY_ID")}:${Deno.env.get("RAZORPAY_KEY_SECRET")}`)}`;
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  // outcome stays NULL until processing finishes, so Razorpay's retry of an
  // event that failed half-way is reprocessed, while a finished one is skipped.
  const { error: inboxError } = await supabase.from("payment_events").insert({
    razorpay_event_id: eventId,
    event_type: event.event,
    razorpay_order_id: payment?.order_id ?? null,
    razorpay_payment_id: payment?.id ?? null,
    amount_paise: payment?.amount ?? null,
    currency: payment?.currency ?? null,
  });
  if (inboxError) {
    if (inboxError.code !== "23505") {
      console.error("payment_events insert failed", inboxError.code);
      return new Response("error", { status: 500 });
    }
    const { data: existing } = await supabase
      .from("payment_events")
      .select("outcome")
      .eq("razorpay_event_id", eventId)
      .single();
    if (existing?.outcome) {
      return new Response("duplicate", { status: 200 });
    }
  }

  try {
    let outcome = "ignored";

    if (event.event === "payment.captured") {
      const { data: result, error } = await supabase.rpc("confirm_payment_captured", {
        p_razorpay_order_id: payment.order_id,
        p_razorpay_payment_id: payment.id,
        p_event_id: eventId,
        p_amount_paise: payment.amount,
        p_currency: payment.currency,
      });

      if (error) {
        console.error("confirm_payment_captured failed", error.code);
        return new Response("error", { status: 500 });
      }

      outcome = result;

      if (result === "unknown_order") {
        console.warn("payment.captured for an order this system never created", { order_id: payment.order_id, event_id: eventId });
      }

      if (typeof result === "string" && result.startsWith("needs_refund:")) {
        const refundId = await refundPayment(payment.id, payment.amount, razorpayAuth);
        if (!refundId) {
          // The refunds row stays 'initiated', so Razorpay's retry of this event asks for the refund again.
          return new Response("refund_failed", { status: 502 });
        }
        const { error: recordError } = await supabase.rpc("record_refund_processed", {
          p_razorpay_order_id: payment.order_id,
          p_razorpay_refund_id: refundId,
        });
        if (recordError) {
          console.error("record_refund_processed failed", recordError.code);
          return new Response("error", { status: 500 });
        }
        outcome = `refunded:${result.slice("needs_refund:".length)}`;
      }
    } else if (event.event === "payment.failed") {
      const { error } = await supabase.rpc("mark_payment_failed", {
        p_razorpay_order_id: payment.order_id,
        p_event_id: eventId,
      });

      if (error) {
        console.error("mark_payment_failed failed", error.code);
        return new Response("error", { status: 500 });
      }
      outcome = "failed";
    }

    await supabase
      .from("payment_events")
      .update({ outcome, processed_at: new Date().toISOString() })
      .eq("razorpay_event_id", eventId);

    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error("Unhandled webhook error", err);
    return new Response("error", { status: 500 });
  }
});

// Checks Razorpay for an existing refund first: if an earlier attempt's refund
// call succeeded but recording it here failed, a blind second refund would
// either double-refund or fail forever on "amount exceeds captured".
async function refundPayment(paymentId: string, amountPaise: number, auth: string): Promise<string | null> {
  const listRes = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}/refunds`, {
    headers: { Authorization: auth },
  });
  if (!listRes.ok) {
    console.error("Could not list existing refunds", { payment_id: paymentId, status: listRes.status });
    return null;
  }
  const existing = await listRes.json();
  const prior = existing.items?.find((r: { status: string }) => r.status !== "failed");
  if (prior) return prior.id;

  const refundRes = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}/refund`, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: amountPaise, speed: "normal" }),
  });
  const refund = await refundRes.json();
  if (!refundRes.ok) {
    console.error("Razorpay refund failed", { payment_id: paymentId, status: refundRes.status, code: refund?.error?.code });
    return null;
  }
  return refund.id;
}
