-- Payment confirmation integrity (razorpay-webhook <-> database contract).
--
-- 1. One open Razorpay order per booking: a double-click or second tab used
--    to create a second order, and both could be captured.
-- 2. confirm_payment_captured now takes the captured amount/currency and
--    returns 'confirmed' | 'already_processed' | 'unknown_order' |
--    'needs_refund:<reason>' (already_paid, amount_mismatch, hold_expired).
--    An unknown order is reported instead of raised, so the webhook can
--    answer 200 rather than sending Razorpay into a retry loop.
-- 3. Every needs_refund records a refunds row in status 'initiated' BEFORE
--    Razorpay is called. A retry after a failed refund call sees the open
--    intent and asks for the refund again; record_refund_processed() closes
--    it. Previously the payment was marked captured first, so a retry
--    answered 'already_processed' and the refund was silently lost.
-- 4. Serialises on the same per-bike advisory lock as create_booking_hold,
--    and only ever moves a booking held -> confirmed.
-- 5. payment_events: an inbox of every signature-verified webhook event,
--    so unknown orders and replays are visible instead of dropped.
--
-- The old 3-argument confirm_payment_captured and mark_payment_refunded stay
-- until the redeployed webhook has replaced them (dropped in a follow-up).
--
-- Rollback: drop function public.confirm_payment_captured(text, text, text, integer, text);
--           drop function public.record_refund_processed(text, text);
--           drop index public.payments_one_open_order_per_booking;
--           drop table public.payment_events;
--           (then re-run 20261130150000's start_payment_attempt definition)

create unique index payments_one_open_order_per_booking
  on public.payments (booking_id)
  where status = 'created';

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
  select * into v_booking from public.bookings where id = p_booking_id for update;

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

  -- The booking row lock above serialises concurrent Pay clicks, so the
  -- second one finds the first one's order and reuses it.
  select * into v_payment from public.payments
    where booking_id = p_booking_id and status = 'created';
  if v_payment.id is not null then
    return v_payment;
  end if;

  insert into public.payments (booking_id, razorpay_order_id, amount_paise, status)
  values (p_booking_id, p_razorpay_order_id, p_amount_paise, 'created')
  returning * into v_payment;

  return v_payment;
end;
$$;

create or replace function public.confirm_payment_captured(
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_event_id text,
  p_amount_paise integer,
  p_currency text
)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_payment public.payments;
  v_booking public.bookings;
  v_refund public.refunds;
  v_reason text;
begin
  select * into v_payment from public.payments where razorpay_order_id = p_razorpay_order_id;
  if v_payment.id is null then
    return 'unknown_order';
  end if;

  select bike_id into v_booking.bike_id from public.bookings where id = v_payment.booking_id;
  perform pg_advisory_xact_lock(hashtextextended(v_booking.bike_id::text, 0));

  select * into v_payment from public.payments where id = v_payment.id for update;
  select * into v_booking from public.bookings where id = v_payment.booking_id for update;

  if v_payment.status in ('captured', 'refunded') then
    select * into v_refund from public.refunds
      where payment_id = v_payment.id and status = 'initiated'
      order by created_at desc limit 1;
    if v_refund.id is not null then
      return 'needs_refund:' || v_refund.reason;
    end if;
    return 'already_processed';
  end if;

  update public.payments
    set status = 'captured',
        razorpay_payment_id = p_razorpay_payment_id,
        last_webhook_event_id = p_event_id
    where id = v_payment.id;

  if p_amount_paise is distinct from v_payment.amount_paise
     or upper(p_currency) is distinct from upper(v_payment.currency) then
    v_reason := 'amount_mismatch';
  elsif v_booking.status = 'held' and v_booking.hold_expires_at > now() then
    update public.bookings set status = 'confirmed'
      where id = v_booking.id and status = 'held';
    return 'confirmed';
  elsif v_booking.status in ('confirmed', 'picked_up', 'returned', 'no_show') then
    v_reason := 'already_paid';
  else
    v_reason := 'hold_expired';
  end if;

  insert into public.refunds (payment_id, booking_id, amount_paise, reason, status)
  values (v_payment.id, v_payment.booking_id, p_amount_paise, v_reason, 'initiated');

  return 'needs_refund:' || v_reason;
end;
$$;

create or replace function public.record_refund_processed(
  p_razorpay_order_id text,
  p_razorpay_refund_id text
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

  update public.refunds
    set status = 'processed', razorpay_refund_id = p_razorpay_refund_id
    where payment_id = v_payment.id and status = 'initiated';

  update public.payments set status = 'refunded' where id = v_payment.id;
end;
$$;

revoke all on function public.confirm_payment_captured(text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.confirm_payment_captured(text, text, text, integer, text) to service_role;
revoke all on function public.record_refund_processed(text, text) from public, anon, authenticated;
grant execute on function public.record_refund_processed(text, text) to service_role;

create table public.payment_events (
  id bigint generated always as identity primary key,
  razorpay_event_id text not null unique,
  event_type text not null,
  razorpay_order_id text,
  razorpay_payment_id text,
  amount_paise integer,
  currency text,
  outcome text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

comment on table public.payment_events is
  'Inbox of signature-verified Razorpay webhook events, written only by razorpay-webhook (service_role). outcome is NULL until processing succeeds, so a retried event is reprocessed rather than skipped.';

alter table public.payment_events enable row level security;

create policy "payment_events_select_admin"
  on public.payment_events for select
  to authenticated
  using (public.is_admin());

grant select on public.payment_events to authenticated;
