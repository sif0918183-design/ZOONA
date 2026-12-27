-- ZOONA: prevent direct browser-role writes to products
-- Scope: public.products only. No product rows are read, updated, or deleted.
-- Apply only after the matching application/API release is verified in Preview.
-- The admin API must use SUPABASE_SERVICE_ROLE_KEY for writes after admin auth.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.products') IS NULL THEN
    RAISE EXCEPTION 'Required table public.products does not exist; no changes applied';
  END IF;
END
$$;

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

-- Remove permissive write policies. Preserve SELECT policies so storefront
-- product browsing remains public.
DO $$
DECLARE
  policy_row RECORD;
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
$$;

-- RLS policies do not replace SQL privileges. Remove direct write privileges
-- from both browser roles and PUBLIC, while retaining public product reads.
REVOKE ALL ON TABLE public.products FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.products TO anon, authenticated;
GRANT ALL ON TABLE public.products TO service_role;

COMMIT;

-- READ-ONLY VERIFICATION
-- SELECT c.relname, c.relrowsecurity
-- FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public' AND c.relname = 'products';
--
-- SELECT policyname, roles, cmd, qual, with_check
-- FROM pg_policies
-- WHERE schemaname = 'public' AND tablename = 'products'
-- ORDER BY policyname;
--
-- SELECT grantee, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name = 'products'
-- ORDER BY grantee, privilege_type;
