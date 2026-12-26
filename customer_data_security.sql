-- ZOONA: Customer order and invoice data protection
-- File: customer_data_security.sql
-- Target: Supabase PostgreSQL (public schema)
--
-- PURPOSE
--   Prevent direct browser/API access to customer orders and order line items.
--   The Vercel server-side API must perform authorized operations using the
--   service_role key, which must never be exposed to the browser.
--
-- DATA SAFETY
--   This migration does NOT DELETE, UPDATE, TRUNCATE, or recreate any rows.
--   It removes existing RLS policies on the two protected tables and replaces
--   their access model with server-side-only access for service_role.
--
-- PRE-FLIGHT
--   1. Confirm the Vercel server-side SUPABASE_SERVICE_ROLE_KEY exists in both
--      required environments before applying this migration.
--   2. Review the current policies and test the application on Preview.
--   3. Run only against the intended Supabase project.
--
-- IMPORTANT SCOPE LIMIT
--   Affiliate tables (affiliate_users, affiliate_orders, affiliate_clicks)
--   are NOT changed here. Their client-side workflows require a separate
--   server-side redesign and verification before safe RLS policies can be
--   applied. Do not treat this file as closing those remaining risks.

BEGIN;

-- Fail safely if the expected tables are missing.
DO $$
BEGIN
  IF to_regclass('public.orders') IS NULL THEN
    RAISE EXCEPTION 'Required table public.orders does not exist; no changes applied';
  END IF;

  IF to_regclass('public.order_products') IS NULL THEN
    RAISE EXCEPTION 'Required table public.order_products does not exist; no changes applied';
  END IF;
END
$$;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_products ENABLE ROW LEVEL SECURITY;

-- Remove all existing policies on these tables. PostgreSQL combines
-- permissive policies with OR, so leaving an old broad policy could preserve
-- public access even after adding a restrictive policy.
DO $$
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

-- Remove direct table privileges from browser roles.
REVOKE ALL ON TABLE public.orders, public.order_products
  FROM PUBLIC, anon, authenticated;

-- Preserve server-side application access through service_role.
GRANT ALL ON TABLE public.orders, public.order_products TO service_role;

COMMIT;

-- POST-APPLY VERIFICATION (read-only)
-- 1) Confirm RLS is enabled:
-- SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
-- FROM pg_class c
-- JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public'
--   AND c.relname IN ('orders', 'order_products')
-- ORDER BY c.relname;
--
-- 2) Confirm no policies remain on these two tables:
-- SELECT tablename, policyname, roles, cmd, qual, with_check
-- FROM pg_policies
-- WHERE schemaname = 'public'
--   AND tablename IN ('orders', 'order_products')
-- ORDER BY tablename, policyname;
--
-- 3) Review effective table privileges:
-- SELECT grantee, table_name, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public'
--   AND table_name IN ('orders', 'order_products')
-- ORDER BY table_name, grantee, privilege_type;
