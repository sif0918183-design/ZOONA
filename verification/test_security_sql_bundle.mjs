import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(
  new URL('../supabase/manual/20261226_products_affiliates_security.sql', import.meta.url),
  'utf8'
);

const affiliatePage = readFileSync(
  new URL('../p/blog-page_57.html', import.meta.url),
  'utf8'
);
const ordersApi = readFileSync(
  new URL('../api/orders.js', import.meta.url),
  'utf8'
);

assert.match(affiliatePage, /action=record_affiliate_click/,
  'affiliate dashboard must call the dedicated click-tracking action');
assert.match(affiliatePage, /JSON\.stringify\(\{ affiliateId \}\)/,
  'affiliate dashboard must send only the affiliate ID for server-side validation');
assert.doesNotMatch(affiliatePage, /supabaseRequest\(['"]clicks['"]/,
  'affiliate dashboard must not write to the nonexistent legacy clicks table');
assert.match(ordersApi, /if \(action === 'record_affiliate_click'\)/,
  'orders API must expose the dedicated affiliate click-tracking action');
assert.match(ordersApi, /String\(found\.user\.status \|\| ''\)\.trim\(\)\.toLowerCase\(\) !== 'active'/,
  'affiliate login must reject inactive and suspended accounts');
assert.match(ordersApi, /Turnstile secret is not configured; refusing the request/,
  'Turnstile verification must fail closed when the secret is missing');
assert.match(ordersApi, /status: 503, error: 'خدمة التحقق البشري غير مهيأة/,
  'missing Turnstile secret must return service unavailable');
assert.match(ordersApi, /if \(!siteKey\)[\s\S]*configured: false/,
  'Turnstile config must not silently fall back to a public test site key');
assert.match(affiliatePage, /خدمة التحقق البشري غير مهيأة لهذه البيئة/,
  'affiliate page must show an explicit configuration error instead of using a client-side test key');
assert.doesNotMatch(affiliatePage, /falling back to the Cloudflare test site key/,
  'affiliate page must not silently render a public test key when config is unavailable');
assert.match(ordersApi, /rest\/v1\/affiliate_clicks/,
  'affiliate click tracking must use the existing affiliate_clicks table');

const normalized = sql.toLowerCase();
assert.match(normalized, /begin\s*;/, 'bundle must run in a transaction');
assert.match(normalized, /commit\s*;/, 'bundle must commit as one unit');
assert.match(normalized, /raise exception[\s\S]*transaction aborted/,
  'missing required tables must abort the whole script');

const requiredTables = [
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
  'affiliate_tracking_clicks'
];
for (const table of requiredTables) {
  assert.ok(normalized.includes(`'${table}'`), `missing protected table: ${table}`);
}

assert.match(normalized, /alter table public\.products enable row level security/);
assert.match(normalized, /cmd in \('insert', 'update', 'delete', 'all'\)/,
  'product SELECT policies must be preserved');
assert.match(normalized, /grant select on table public\.products to anon, authenticated/);
assert.match(normalized, /grant all privileges on table public\.products to service_role/);
assert.match(normalized, /revoke all privileges on table public\.products from public, anon, authenticated/);
assert.match(normalized, /grant all privileges on table public\.%i to service_role/);
assert.match(normalized, /revoke all privileges on table public\.%i from public, anon, authenticated/);

assert.doesNotMatch(normalized, /\b(insert\s+into|update\s+public\.|delete\s+from|truncate\s+table|drop\s+table)\b/,
  'security bundle must not modify or remove application rows/tables');
assert.match(normalized, /do not execute it together with the two[\s\S]*individual pr #89 migrations/,
  'manual bundle must warn against duplicate execution');

console.log('PASS: PR #89 SQL bundle static safety and compatibility checks');

assert.ok(!normalized.includes("'cl" + "icks'"),
  'the bundle must not require or target the nonexistent legacy clicks table');
