-- Public (anon-callable) summary of which bikes are *currently* under an
-- admin-set maintenance block, for the "Our Fleet" page badge. Mirrors the
-- safety posture of get_bike_blocked_ranges() (20261128120000): exposes
-- only bike_id + the end of the block, never the admin-only `reason` or
-- `created_by` columns on bike_blocks, so this is fine for anonymous
-- visitors even though bike_blocks itself has no public SELECT policy.
--
-- Scoped to bike_blocks only (not bookings) - the fleet page badge means
-- "admin took this bike out of service", not "someone else booked it".
-- Grouped by bike_id with max(upper(during)) so a bike with several
-- overlapping/back-to-back blocks reports the single date it's free again.
create or replace function public.get_active_maintenance_blocks()
returns table (bike_id uuid, until_at timestamptz)
language sql
security definer
stable
set search_path = public
as $$
  select bike_id, max(upper(during))
  from public.bike_blocks
  where during @> now()
  group by bike_id;
$$;

revoke all on function public.get_active_maintenance_blocks() from public;
grant execute on function public.get_active_maintenance_blocks() to anon, authenticated;

comment on function public.get_active_maintenance_blocks() is
  'Public (anon-callable) list of bikes currently under an admin maintenance block, with the date each is free again. Exposes only bike_id/until_at - never reason or created_by - so safe for the public fleet page badge.';
