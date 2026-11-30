-- Fixes SEC-01/SEC-02 from reports/production-audit-2026-11-30.md: any
-- logged-in customer could call confirm_payment_captured or
-- mark_payment_refunded directly and move their own booking to
-- 'confirmed'/insert a refund row with no real payment, because
-- Supabase's platform default ACL grants EXECUTE on new functions to
-- `authenticated` - and 20261130150000's `revoke all ... from public, anon`
-- never touched that grant. These three functions are only ever meant
-- to be called by razorpay-webhook using service_role (the webhook's
-- HMAC signature is the actual trust boundary, not RLS/grants), so
-- `authenticated` has no legitimate reason to reach them.
revoke all on function public.confirm_payment_captured(text, text, text) from authenticated;
revoke all on function public.mark_payment_failed(text, text) from authenticated;
revoke all on function public.mark_payment_refunded(text, text, integer, text) from authenticated;

-- Belt-and-suspenders for every *future* function in this schema: the
-- platform default that caused this (grant EXECUTE on new functions to
-- `authenticated`) still applies to anything created after this
-- migration, so flip the schema-level default too. Each new
-- SECURITY DEFINER function must now explicitly `grant execute ... to`
-- whichever role should call it, instead of relying on an implicit grant
-- nobody reviewed.
alter default privileges in schema public revoke execute on functions from authenticated;

comment on function public.confirm_payment_captured(text, text, text) is
  'Called only by razorpay-webhook via service_role after HMAC verification - never by a customer JWT. See SEC-01, reports/production-audit-2026-11-30.md.';
comment on function public.mark_payment_failed(text, text) is
  'Called only by razorpay-webhook via service_role after HMAC verification - never by a customer JWT. See SEC-02, reports/production-audit-2026-11-30.md.';
comment on function public.mark_payment_refunded(text, text, integer, text) is
  'Called only by razorpay-webhook via service_role after HMAC verification - never by a customer JWT. See SEC-02, reports/production-audit-2026-11-30.md.';
