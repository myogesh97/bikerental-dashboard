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
  const keyId = Deno.env.get("RAZORPAY_KEY_ID")!;
  const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET")!;
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    if (event.event === "payment.captured") {
      const payment = event.payload.payment.entity;
      const eventId = req.headers.get("x-razorpay-event-id") ?? `${payment.id}:captured`;

      const { data: result, error } = await supabase.rpc("confirm_payment_captured", {
        p_razorpay_order_id: payment.order_id,
        p_razorpay_payment_id: payment.id,
        p_event_id: eventId,
      });

      if (error) {
        console.error("confirm_payment_captured failed", error);
        return new Response("error", { status: 500 });
      }

      if (result === "needs_refund") {
        const refundRes = await fetch(`https://api.razorpay.com/v1/payments/${payment.id}/refund`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ amount: payment.amount, speed: "normal" }),
        });
        const refund = await refundRes.json();

        if (!refundRes.ok) {
          console.error("Auto-refund failed after hold expiry", refund);
          return new Response("refund_failed", { status: 502 });
        }

        await supabase.rpc("mark_payment_refunded", {
          p_razorpay_order_id: payment.order_id,
          p_razorpay_refund_id: refund.id,
          p_amount_paise: payment.amount,
          p_reason: "Booking hold expired before payment was captured; auto-refunded.",
        });
      }
    } else if (event.event === "payment.failed") {
      const payment = event.payload.payment.entity;
      const eventId = req.headers.get("x-razorpay-event-id") ?? `${payment.id}:failed`;

      const { error } = await supabase.rpc("mark_payment_failed", {
        p_razorpay_order_id: payment.order_id,
        p_event_id: eventId,
      });

      if (error) {
        console.error("mark_payment_failed failed", error);
        return new Response("error", { status: 500 });
      }
    }

    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error("Unhandled webhook error", err);
    return new Response("error", { status: 500 });
  }
});
