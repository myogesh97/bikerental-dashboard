-- Payment confirmation integrity: what razorpay-webhook's confirm/refund
-- path must do for duplicate, mismatched, late and unknown captures.
-- confirm_payment_captured returns one of:
--   'confirmed' | 'already_processed' | 'unknown_order' | 'needs_refund:<reason>'
-- and every needs_refund leaves a refunds row in status 'initiated' until
-- record_refund_processed() closes it, so a retry after a failed refund
-- call asks for the refund again instead of forgetting it.
-- Run via:
--   supabase db query --remote --yes -f supabase/tests/database/005_payment_confirmation.sql

begin;
create temporary table tap_output (seq serial, line text);
grant insert, select on tap_output to public;
grant usage, select on sequence tap_output_seq_seq to public;

insert into tap_output(line) select plan(17);

insert into auth.users (id, email, aud, role, instance_id) values
  ('a5555555-5555-5555-5555-555555555555', 'pay-customer@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into public.bikes (id, slug, name, brand, brand_label, category, price_paise, image_path)
values ('b5555555-5555-5555-5555-555555555555', 'test-pay-bike', 'Test Pay Bike', 'test', 'Test', 'sport', 100000, 'test.jpg');

create or replace function pg_temp.as_customer() returns void as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'a5555555-5555-5555-5555-555555555555', 'role', 'authenticated')::text, true);
  select set_config('role', 'authenticated', true);
$$ language sql;
create or replace function pg_temp.as_service() returns void as $$
  select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  select set_config('role', 'service_role', true);
$$ language sql;

-- Bookings created directly (as the migration owner) so each scenario is independent.
insert into public.bookings (id, customer_id, bike_id, start_at, end_at, amount_due_paise, advance_amount_paise, hold_expires_at, status) values
  ('c5555555-0000-0000-0000-000000000001', 'a5555555-5555-5555-5555-555555555555', 'b5555555-5555-5555-5555-555555555555', '2027-07-01 00:00+05:30', '2027-07-03 00:00+05:30', 200000, 200000, now() + interval '10 minutes', 'held'),
  ('c5555555-0000-0000-0000-000000000002', 'a5555555-5555-5555-5555-555555555555', 'b5555555-5555-5555-5555-555555555555', '2027-07-05 00:00+05:30', '2027-07-07 00:00+05:30', 200000, 200000, now() + interval '10 minutes', 'held'),
  ('c5555555-0000-0000-0000-000000000003', 'a5555555-5555-5555-5555-555555555555', 'b5555555-5555-5555-5555-555555555555', '2027-07-09 00:00+05:30', '2027-07-11 00:00+05:30', 200000, 200000, now() - interval '1 minute', 'expired');

insert into public.payments (booking_id, razorpay_order_id, amount_paise) values
  ('c5555555-0000-0000-0000-000000000001', 'order_T_DUP_A', 200000),
  ('c5555555-0000-0000-0000-000000000002', 'order_T_MISMATCH', 200000),
  ('c5555555-0000-0000-0000-000000000003', 'order_T_LATE', 200000);

-- ============ order reuse (one open order per booking) ============

select pg_temp.as_customer();
insert into tap_output(line) select is(
  (select razorpay_order_id from public.start_payment_attempt('c5555555-0000-0000-0000-000000000001', 'order_T_DUP_B', 200000)),
  'order_T_DUP_A',
  'a second Pay click returns the booking''s existing open order instead of opening another'
);
reset role;
insert into tap_output(line) select is(
  (select count(*)::int from public.payments where booking_id = 'c5555555-0000-0000-0000-000000000001'),
  1,
  'still exactly one payment row for that booking'
);

-- A second order can still slip in through Razorpay (e.g. an order created before this fix).
insert into public.payments (booking_id, razorpay_order_id, amount_paise, status)
values ('c5555555-0000-0000-0000-000000000001', 'order_T_DUP_B', 200000, 'failed');

select pg_temp.as_service();

-- ============ happy path + replay ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_DUP_A', 'pay_T_A', 'evt_T_1', 200000, 'INR'),
  'confirmed',
  'a matching capture on a live hold confirms the booking'
);
insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_DUP_A', 'pay_T_A', 'evt_T_1b', 200000, 'INR'),
  'already_processed',
  'replaying the same capture changes nothing'
);

-- ============ double payment on one booking ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_DUP_B', 'pay_T_B', 'evt_T_2', 200000, 'INR'),
  'needs_refund:already_paid',
  'a second captured payment on an already-confirmed booking is refunded, not swallowed'
);
insert into tap_output(line) select is(
  (select r.status from public.refunds r join public.payments p on p.id = r.payment_id where p.razorpay_order_id = 'order_T_DUP_B'),
  'initiated',
  'the refund intent is recorded before Razorpay is called'
);

-- ============ refund retry (a failed refund call must not be forgotten) ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_DUP_B', 'pay_T_B', 'evt_T_2_retry', 200000, 'INR'),
  'needs_refund:already_paid',
  'a webhook retry after a failed refund call asks for the refund again'
);
select public.record_refund_processed('order_T_DUP_B', 'rfnd_T_B');
insert into tap_output(line) select is(
  (select status from public.payments where razorpay_order_id = 'order_T_DUP_B'),
  'refunded',
  'payment is marked refunded once Razorpay confirms the refund'
);
insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_DUP_B', 'pay_T_B', 'evt_T_2_retry2', 200000, 'INR'),
  'already_processed',
  'after the refund is processed, further retries are a no-op'
);
insert into tap_output(line) select is(
  (select count(*)::int from public.refunds r join public.payments p on p.id = r.payment_id where p.razorpay_order_id = 'order_T_DUP_B'),
  1,
  'retries never create a second refund row'
);

-- ============ amount / currency mismatch ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_MISMATCH', 'pay_T_M', 'evt_T_3', 1, 'INR'),
  'needs_refund:amount_mismatch',
  'a capture for a different amount does not confirm the booking'
);
insert into tap_output(line) select is(
  (select status from public.bookings where id = 'c5555555-0000-0000-0000-000000000002'),
  'held',
  'the booking stays held after an amount mismatch'
);
insert into tap_output(line) select is(
  (select r.amount_paise from public.refunds r join public.payments p on p.id = r.payment_id where p.razorpay_order_id = 'order_T_MISMATCH'),
  1,
  'the refund is for the amount actually captured'
);

-- ============ late capture (hold already expired) ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_LATE', 'pay_T_L', 'evt_T_4', 200000, 'INR'),
  'needs_refund:hold_expired',
  'a capture after the hold expired is refunded'
);
insert into tap_output(line) select is(
  (select status from public.bookings where id = 'c5555555-0000-0000-0000-000000000003'),
  'expired',
  'the expired booking is not resurrected'
);

-- ============ unknown order ============

insert into tap_output(line) select is(
  public.confirm_payment_captured('order_T_NOPE', 'pay_T_N', 'evt_T_5', 100, 'INR'),
  'unknown_order',
  'an unknown order is reported, not raised (so the webhook can 200 instead of 500-looping)'
);

-- ============ customers still cannot reach any of this ============

select pg_temp.as_customer();
insert into tap_output(line) select throws_ok(
  $$ select public.record_refund_processed('order_T_DUP_B', 'rfnd_x') $$,
  '42501', null,
  'a customer cannot mark a refund as processed'
);

reset role;
insert into tap_output(line) select * from finish();

select line from tap_output order by seq;
rollback;
