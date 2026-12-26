-- ZOONA consolidated database security script for PR #89
-- Scope: products + audited affiliate tables only.
-- This is a MANUAL bundle (outside supabase/migrations) to make the DB changes
-- available as one reviewed SQL file. Do not execute it together with the two
-- individual PR #89 migrations; choose this bundle OR those migrations.
--
-- Compatibility:
--   * api/admin-products.js uses SUPABASE_SERVICE_ROLE_KEY for product writes.
--   * api/orders.js uses SUPABASE_SERVICE_ROLE_KEY for affiliate reads/writes.
--   * service_role retains table privileges and bypasses RLS.
--   * storefront browser roles retain SELECT on products only.
--
-- SAFETY:
--   * All required tables are checked before any change.
--   * One transaction: any error rolls back the complete script.
--   * No customer, product, affiliate, order, or commission rows are modified.
--   * No table is dropped or recreated.

BEGIN;

DO $preflight$
DECLARE
  target_table text;
  required_tables text[] := ARRAY[
    'products',
    'affiliate_users',
    'affiliate_orders',
    'affiliate_clicks',
    'affiliate_sessions',
    'affiliates',
    'affiliate_details',
    'affiliate_commissions_detail',
    'affiliate_tracking_links',
    'affiliate_events',
    'affiliate_tracking_clicks',
    'clicks'
  ];
BEGIN
  FOREACH target_table IN ARRAY required_tables LOOP
    IF to_regclass(format('public.%I', target_table)) IS NULL THEN
      RAISE EXCEPTION 'Required table public.% is missing; transaction aborted', target_table;
    END IF;
  END LOOP;
END
$preflight$;

-- PRODUCTS: keep public storefront reads; remove browser-side writes.
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

DO $product_policies$
DECLARE
  policy_row record;
BEGIN
  FOR policy_row IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'products'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.products', policy_row.policyname);
  END LOOP;
END
$product_policies$;

REVOKE ALL PRIVILEGES ON TABLE public.products FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.products TO anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.products TO service_role;

-- AFFILIATE TABLES: all access is routed through the authenticated server API.
DO $affiliate_tables$
DECLARE
  target_table text;
  policy_row record;
  affiliate_tables text[] := ARRAY[
    'affiliate_users',
    'affiliate_orders',
    'affiliate_clicks',
    'affiliate_sessions',
    'affiliates',
    'affiliate_details',
    'affiliate_commissions_detail',
    'affiliate_tracking_links',
    'affiliate_events',
    'affiliate_tracking_clicks',
    'clicks'
  ];
BEGIN
  FOREACH target_table IN ARRAY affiliate_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target_table);

    FOR policy_row IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = target_table
    LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', policy_row.policyname, target_table);
    END LOOP;

    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      target_table
    );
    EXECUTE format(
      'GRANT ALL PRIVILEGES ON TABLE public.%I TO service_role',
      target_table
    );
  END LOOP;
END
$affiliate_tables$;

COMMIT;

-- READ-ONLY VERIFICATION (run separately after an approved application):
-- SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
-- FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public'
--   AND c.relname IN (
--     'products', 'affiliate_users', 'affiliate_orders', 'affiliate_clicks',
--     'affiliate_sessions', 'affiliates', 'affiliate_details',
--     'affiliate_commissions_detail', 'affiliate_tracking_links',
--     'affiliate_events', 'affiliate_tracking_clicks', 'clicks'
--   )
-- ORDER BY c.relname;
--
-- SELECT tablename, policyname, roles, cmd
-- FROM pg_policies
-- WHERE schemaname = 'public'
--   AND tablename IN (
--     'products', 'affiliate_users', 'affiliate_orders', 'affiliate_clicks',
--     'affiliate_sessions', 'affiliates', 'affiliate_details',
--     'affiliate_commissions_detail', 'affiliate_tracking_links',
--     'affiliate_events', 'affiliate_tracking_clicks', 'clicks'
--   )
-- ORDER BY tablename, policyname;
--
-- SELECT grantee, table_name, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public'
--   AND table_name IN (
--     'products', 'affiliate_users', 'affiliate_orders', 'affiliate_clicks',
--     'affiliate_sessions', 'affiliates', 'affiliate_details',
--     'affiliate_commissions_detail', 'affiliate_tracking_links',
--     'affiliate_events', 'affiliate_tracking_clicks', 'clicks'
--   )
-- ORDER BY table_name, grantee, privilege_type;
