-- Phase 4: Razorpay payment capture. Four SECURITY DEFINER functions
-- backing the two Edge Functions named in payments.sql's comment
-- (create-payment-order, razorpay-webhook):
--
-- - start_payment_attempt: called by create-payment-order using the
--   customer's own JWT (not service_role) - it re-checks booking
--   ownership/status itself, same trust model as create_booking_hold.
-- - confirm_payment_captured / mark_payment_failed / mark_payment_refunded:
--   called by razorpay-webhook using service_role, since a webhook
--   request carries no customer JWT. Razorpay's webhook signature is
--   the trust boundary there (checked in the Edge Function before
--   these are ever called), not RLS.
--
-- State machine (see docs/data-model.md): held --[webhook: captured,
-- hold still live]--> confirmed. If the webhook's payment.captured
-- arrives after the hold already expired, the slot may have been
-- re-booked by someone else in the meantime - confirm_payment_captured
-- detects this and tells the caller to refund instead of confirming.

create or replace function public.start_payment_attempt(
  p_booking_id uuid,
  p_razorpay_order_id text,
  p_amount_paise integer
)
returns public.payments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_payment public.payments;
begin
  select * into v_booking from public.bookings where id = p_booking_id;

  if v_booking.id is null or v_booking.customer_id <> auth.uid() then
    raise exception 'Booking not found.';
  end if;

  if v_booking.status <> 'held' then
    raise exception 'This booking is no longer awaiting payment.';
  end if;

  if v_booking.hold_expires_at <= now() then
    raise exception 'This booking hold has expired. Please start a new booking.';
  end if;

  if p_amount_paise <> v_booking.advance_amount_paise then
    raise exception 'Payment amount does not match the amount due for this booking.';
  end if;

  insert into public.payments (booking_id, razorpay_order_id, amount_paise, status)
  values (p_booking_id, p_razorpay_order_id, p_amount_paise, 'created')
  returning * into v_payment;

  return v_payment;
end;
$$;

revoke all on function public.start_payment_attempt(uuid, text, integer) from public, anon;
grant execute on function public.start_payment_attempt(uuid, text, integer) to authenticated;

-- Returns 'confirmed' (booking moved held -> confirmed), 'needs_refund'
-- (payment captured but the hold is gone - caller must refund via the
-- Razorpay API and then call mark_payment_refunded), or
-- 'already_processed' (idempotent replay - no-op).
create or replace function public.confirm_payment_captured(
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_event_id text
)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_payment public.payments;
  v_booking public.bookings;
begin
  select * into v_payment from public.payments where razorpay_order_id = p_razorpay_order_id;

  if v_payment.id is null then
    raise exception 'No payment found for Razorpay order %.', p_razorpay_order_id;
  end if;

  if v_payment.status = 'captured' or v_payment.last_webhook_event_id = p_event_id then
    return 'already_processed';
  end if;

  -- Serializes against a concurrent create_booking_hold/expire_stale_holds
  -- touching the same booking, so the hold-expiry check below can't race
  -- with this booking being expired or re-held out from under us.
  perform pg_advisory_xact_lock(hashtextextended(v_payment.booking_id::text, 1));

  update public.payments
    set status = 'captured',
        razorpay_payment_id = p_razorpay_payment_id,
        last_webhook_event_id = p_event_id
    where id = v_payment.id;

  select * into v_booking from public.bookings where id = v_payment.booking_id;

  if v_booking.status = 'held' and v_booking.hold_expires_at > now() then
    update public.bookings set status = 'confirmed' where id = v_booking.id;
    return 'confirmed';
  end if;

  if v_booking.status = 'confirmed' then
    return 'already_processed';
  end if;

  return 'needs_refund';
end;
$$;

revoke all on function public.confirm_payment_captured(text, text, text) from public, anon;
grant execute on function public.confirm_payment_captured(text, text, text) to service_role;

create or replace function public.mark_payment_failed(
  p_razorpay_order_id text,
  p_event_id text
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.payments
    set status = 'failed',
        last_webhook_event_id = p_event_id
    where razorpay_order_id = p_razorpay_order_id
      and status <> 'captured';
$$;

revoke all on function public.mark_payment_failed(text, text) from public, anon;
grant execute on function public.mark_payment_failed(text, text) to service_role;

create or replace function public.mark_payment_refunded(
  p_razorpay_order_id text,
  p_razorpay_refund_id text,
  p_amount_paise integer,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.payments;
begin
  select * into v_payment from public.payments where razorpay_order_id = p_razorpay_order_id;

  if v_payment.id is null then
    raise exception 'No payment found for Razorpay order %.', p_razorpay_order_id;
  end if;

  insert into public.refunds (payment_id, booking_id, amount_paise, razorpay_refund_id, reason, status)
  values (v_payment.id, v_payment.booking_id, p_amount_paise, p_razorpay_refund_id, p_reason, 'processed');

  update public.payments set status = 'refunded' where id = v_payment.id;
end;
$$;

revoke all on function public.mark_payment_refunded(text, text, integer, text) from public, anon;
grant execute on function public.mark_payment_refunded(text, text, integer, text) to service_role;
