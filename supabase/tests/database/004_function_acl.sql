-- Locks down who may EXECUTE every function in schema public.
-- Supabase's platform default grants EXECUTE on new functions to anon AND
-- authenticated, and that default has already let customer-callable
-- payment functions ship twice. This suite fails if:
--   * any function's anon/authenticated EXECUTE differs from the table below, or
--   * a new function exists that nobody added to the table (forces a review).
-- Run via:
--   supabase db query --remote --yes -f supabase/tests/database/004_function_acl.sql

begin;
create temporary table tap_output (seq serial, line text);
grant insert, select on tap_output to public;
grant usage, select on sequence tap_output_seq_seq to public;

insert into tap_output(line) select plan(6);

-- Trigger functions show anon/authenticated = true via the PUBLIC grant, but
-- Postgres refuses to call a trigger function outside a trigger, so that grant
-- is inert; it is left alone because handle_new_user runs on auth signup.
create temporary table expected_acl (proname text primary key, anon boolean, authenticated boolean);
insert into expected_acl values
  ('admin_create_bike_block',       false, true),
  ('cancel_booking_hold',           false, true),
  ('confirm_payment_captured',      false, false),
  ('create_booking_hold',           false, true),
  ('expire_stale_holds',            false, false),
  ('generate_booking_reference',    true,  true),
  ('get_active_maintenance_blocks', true,  true),
  ('get_bike_blocked_ranges',       true,  true),
  ('handle_new_user',               true,  true),
  ('is_admin',                      true,  true),
  ('mark_payment_failed',           false, false),
  ('mark_payment_refunded',         false, false),
  ('prevent_role_self_update',      true,  true),
  ('record_refund_processed',       false, false),
  ('set_updated_at',                true,  true),
  ('start_payment_attempt',         false, true),
  ('write_audit_log',               true,  true);

insert into tap_output(line) select is_empty(
  $$ select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname not in (select proname from expected_acl) $$,
  'every public function is listed in the expected ACL table (new functions need an explicit review)'
);

insert into tap_output(line) select is_empty(
  $$ select p.proname || ' anon=' || has_function_privilege('anon', p.oid, 'execute')
                     || ' authenticated=' || has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       join expected_acl e on e.proname = p.proname
      where n.nspname = 'public'
        and (has_function_privilege('anon', p.oid, 'execute') <> e.anon
          or has_function_privilege('authenticated', p.oid, 'execute') <> e.authenticated) $$,
  'anon/authenticated EXECUTE on every public function matches the expected table'
);

insert into tap_output(line) select is_empty(
  $$ select 1 from pg_default_acl
      where defaclrole = 'postgres'::regrole
        and defaclnamespace = 'public'::regnamespace
        and defaclobjtype = 'f'
        and (defaclacl::text like '%anon=%' or defaclacl::text like '%authenticated=%') $$,
  'new functions created by migrations get no implicit anon/authenticated EXECUTE'
);

-- Behavioural regressions: a signed-in customer must be refused before the function body runs.
insert into auth.users (id, email, aud, role, instance_id)
values ('a4444444-4444-4444-4444-444444444444', 'acl-customer@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

select set_config('request.jwt.claims', json_build_object('sub', 'a4444444-4444-4444-4444-444444444444', 'role', 'authenticated')::text, true);
select set_config('role', 'authenticated', true);

insert into tap_output(line) select throws_ok(
  $$ select public.confirm_payment_captured('order_x', 'pay_x', 'evt_x') $$,
  '42501', null,
  'a customer cannot mark their own booking as paid'
);
insert into tap_output(line) select throws_ok(
  $$ select public.mark_payment_refunded('order_x', 'rfnd_x', 1, 'x') $$,
  '42501', null,
  'a customer cannot record a refund'
);
insert into tap_output(line) select throws_ok(
  $$ select public.expire_stale_holds() $$,
  '42501', null,
  'a customer cannot run the sitewide hold-expiry update'
);

reset role;
insert into tap_output(line) select * from finish();

select line from tap_output order by seq;
rollback;
