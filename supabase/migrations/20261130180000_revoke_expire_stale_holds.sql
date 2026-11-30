-- expire_stale_holds() is only ever called from inside create_booking_hold
-- (SECURITY DEFINER, so it runs as the owner and keeps working). It still
-- carried Supabase's default EXECUTE grant to `authenticated`, letting any
-- signed-in customer run a sitewide UPDATE on bookings at will.
-- Rollback: grant execute on function public.expire_stale_holds() to authenticated;
revoke execute on function public.expire_stale_holds() from authenticated;
