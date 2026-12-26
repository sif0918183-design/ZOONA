-- ZOONA customer-data exposure hardening
-- Review and execute manually in Supabase SQL Editor only after confirming
-- SUPABASE_SERVICE_ROLE_KEY is configured in the Vercel project.
-- This file is intentionally NOT executed by GitHub Actions or deployment.

BEGIN;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_products ENABLE ROW LEVEL SECURITY;

-- Remove every existing policy, including broad authenticated/admin policies.
-- Server-side Vercel routes use service_role after checking administrator access.
DO $
DECLARE
  policy_row RECORD;
BEGIN
  FOR policy_row IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('orders', 'order_products')
  LOOP
    EXECUTE format(
      'DROP POLICY %I ON %I.%I',
      policy_row.policyname,
      policy_row.schemaname,
      policy_row.tablename
    );
  END LOOP;
END
$$;

-- No direct Data API access for browser roles. Server-side operations continue
-- through the Vercel API using SUPABASE_SERVICE_ROLE_KEY after authorization.
REVOKE ALL ON TABLE public.orders, public.order_products FROM anon, authenticated;
GRANT ALL ON TABLE public.orders, public.order_products TO service_role;

COMMIT;

-- Verification (read-only):
-- SELECT tablename, policyname, roles, cmd, qual, with_check
-- FROM pg_policies
-- WHERE schemaname = 'public'
--   AND tablename IN ('orders', 'order_products')
-- ORDER BY tablename, policyname;
