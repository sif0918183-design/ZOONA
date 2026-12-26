-- Affiliate access lockdown (schema/security only; no row changes).
-- Run only after the matching API deployment has been validated in Preview.
-- The server uses SUPABASE_SERVICE_ROLE_KEY for authenticated affiliate operations;
-- service_role bypasses RLS. Browser roles receive no direct table privileges.

DO $$
DECLARE
  target_table text;
  policy_row record;
  target_tables text[] := ARRAY[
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
  FOREACH target_table IN ARRAY target_tables LOOP
    IF to_regclass(format('public.%I', target_table)) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target_table);

    -- Remove permissive legacy policies regardless of their historical names.
    FOR policy_row IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = target_table
    LOOP
      EXECUTE format(
        'DROP POLICY IF EXISTS %I ON public.%I',
        policy_row.policyname,
        target_table
      );
    END LOOP;

    -- Revoke both explicit grants and grants inherited through PUBLIC.
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      target_table
    );
  END LOOP;
END
$$;

-- Deliberately create no browser-facing policies here. All affiliate reads/writes
-- must pass through /api/orders, which validates the signed HttpOnly session
-- and scopes every affiliate query to its authenticated affiliate_id.
