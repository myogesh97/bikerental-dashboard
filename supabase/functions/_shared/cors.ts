// Edge Functions run on a different origin than the site (*.supabase.co),
// so every response - including the OPTIONS preflight - needs these.
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
