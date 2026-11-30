-- This Supabase project's platform default grants ALL privileges (incl.
-- DELETE and TRUNCATE) on every new public table to anon and authenticated.
-- 20261127101100_grants.sql only ever *added* narrow grants - it was written
-- against the previous project, which had no such default - so since the
-- move to this project (2026-11-28) RLS has been the only layer stopping
-- anonymous writes, and pgTAP 001 has been failing on exactly that.
-- This resets every public table to the narrow set 20261127101100 intended,
-- and stops future tables/sequences inheriting the broad default.
-- service_role keeps ALL (20261127101200), untouched here.
--
-- Rollback: grant all on all tables in schema public to anon, authenticated;
--           alter default privileges in schema public grant all on tables to anon, authenticated;
--           alter default privileges in schema public grant all on sequences to anon, authenticated;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

grant select on public.bikes to anon, authenticated;
grant insert, update on public.bikes to authenticated;
grant select on public.bike_images to anon, authenticated;
grant insert, update, delete on public.bike_images to authenticated;
grant select, insert, update, delete on public.bike_blocks to authenticated;
grant select, update on public.profiles to authenticated;
grant select, update on public.bookings to authenticated;
grant select on public.payments to authenticated;
grant select on public.refunds to authenticated;
grant select, update on public.business_config to authenticated;
grant select on public.audit_log to authenticated;
