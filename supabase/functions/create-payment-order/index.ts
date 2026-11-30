// Called by the browser (via supabase.functions.invoke, so the caller's
// own JWT is forwarded in the Authorization header) right after a
// booking hold is created. Creates a Razorpay order for the booking's
// advance_amount_paise and records a `payments` row via
// start_payment_attempt, which re-checks booking ownership/status
// server-side - this function never trusts the client for the amount
// or which booking it's allowed to pay for.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return jsonResponse({ error: "You must be logged in to pay for a booking." }, 401);
  }

  let bookingId: string | undefined;
  try {
    ({ booking_id: bookingId } = await req.json());
  } catch {
    return jsonResponse({ error: "Invalid request body." }, 400);
  }

  if (!bookingId) {
    return jsonResponse({ error: "booking_id is required." }, 400);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );

  const { data: booking, error: bookingError } = await supabase
    .from("bookings")
    .select("id, reference, status, hold_expires_at, advance_amount_paise")
    .eq("id", bookingId)
    .single();

  if (bookingError || !booking) {
    return jsonResponse({ error: "Booking not found." }, 404);
  }

  if (booking.status !== "held" || new Date(booking.hold_expires_at).getTime() <= Date.now()) {
    return jsonResponse({ error: "This booking hold has expired. Please start a new booking." }, 409);
  }

  const keyId = Deno.env.get("RAZORPAY_KEY_ID")!;
  const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET")!;

  const orderResponse = (orderId: string) =>
    jsonResponse({
      order_id: orderId,
      amount: booking.advance_amount_paise,
      currency: "INR",
      key_id: keyId,
      booking_reference: booking.reference,
    });

  // A second click, a second tab, or re-opening Checkout after closing it must
  // pay the same order - two live orders for one booking can both be captured.
  const { data: openPayment } = await supabase
    .from("payments")
    .select("razorpay_order_id, amount_paise")
    .eq("booking_id", booking.id)
    .eq("status", "created")
    .maybeSingle();

  if (openPayment && openPayment.amount_paise === booking.advance_amount_paise) {
    return orderResponse(openPayment.razorpay_order_id);
  }

  const orderRes = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: booking.advance_amount_paise,
      currency: "INR",
      receipt: booking.reference,
      notes: { booking_id: booking.id },
    }),
  });

  const order = await orderRes.json();

  if (!orderRes.ok) {
    console.error("Razorpay order creation failed", order);
    return jsonResponse({ error: "Could not start payment. Please try again." }, 502);
  }

  // If a concurrent click won the race, this returns that click's order and
  // the one just created above is simply never paid.
  const { data: attempt, error: attemptError } = await supabase.rpc("start_payment_attempt", {
    p_booking_id: booking.id,
    p_razorpay_order_id: order.id,
    p_amount_paise: booking.advance_amount_paise,
  });

  if (attemptError) {
    console.error("start_payment_attempt failed", attemptError);
    return jsonResponse({ error: attemptError.message }, 400);
  }

  return orderResponse(attempt.razorpay_order_id);
});
