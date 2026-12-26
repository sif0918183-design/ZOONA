# ZOONA security remediation — staged plan

> Preview trigger: this documentation-only commit is intended to retrigger the Vercel Preview check after the repository visibility change. It does not alter application behavior or database state.

## Verified production findings (read-only audit)

- `public.products`: RLS is enabled, but live policies include unrestricted INSERT, UPDATE, and DELETE for `public`; anon and authenticated also currently have direct DML grants.
- Affiliate tables have permissive live policies granting broad access, including `affiliate_users`, `affiliate_orders`, `affiliate_clicks`, `affiliate_sessions`, `affiliate_details`, `affiliate_commissions_detail`, `affiliate_tracking_links`, `affiliate_events`, and `affiliates`.
- `public.affiliate_tracking_clicks`: RLS is disabled and browser roles have broad table grants.
- Existing `api/orders.js` contains public generic POST/PATCH paths for affiliate tables. The marketer UI also reads affiliate account and commission information through the Supabase proxy. Blindly revoking affiliate access before replacing these flows would break registration, login/dashboard, click tracking, and commission operations.
- Affiliate password handling in `api/orders.js` currently compares plaintext passwords and registration constructs a response object containing the password. This requires a coordinated password migration and API/UI change; this plan deliberately does not pretend an RLS-only patch fixes it.

## Staged implementation

### Stage 1 — products (migration included)

File: `supabase/migrations/202612260001_products_write_lockdown.sql`

- Preserve public SELECT for storefront browsing.
- Remove public write policies and revoke direct INSERT/UPDATE/DELETE from PUBLIC, anon, and authenticated.
- Preserve service_role access for the server-side admin API.
- No product rows are changed.

Precondition before applying: verify `api/admin-products.js` uses the service-role key for every authorized write path, and verify that the required Vercel Preview environment variable is present. If not, stop rather than fall back to anon.

### Stage 2 — affiliate system (not included in this migration)

Before restricting affiliate table grants/policies:
1. Replace plaintext password storage with a safe password hash and a controlled migration for existing accounts. Never return password/hash fields from any API response.
2. Replace generic table proxy access with narrowly scoped server actions. Establish an authenticated marketer session/capability that is verified server-side and binds every read/write to the authenticated affiliate ID.
3. Move commission creation/status/payment changes to admin-only server actions. Client-supplied commission values/status must never be authoritative.
4. Preserve legitimate click ingestion through a rate-limited server endpoint that accepts only the minimum event fields and derives affiliate ownership server-side.
5. Add explicit RLS-deny-by-default policies and revoke direct browser-role privileges. Keep service_role only on the server.
6. Test registration, login, password change, dashboard, clicks, orders, commission snapshots, and admin payout workflows in Preview.

### Stage 3 — tracking table

Secure `affiliate_tracking_clicks` only after identifying all writers/readers and moving them behind the verified server endpoint. Enabling RLS without replacement policies would block current access; therefore no automatic enablement is included here.

## Safety boundary

This branch contains a products-only migration and this plan. No Supabase SQL has been executed. No production rows, credentials, commission values, or application workflows have been changed. Do not apply the affiliate hardening until Stage 2 is implemented and tested.
