import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'zoona-my-orders-'));
mkdirSync(join(root, 'api'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
cpSync('lib', join(root, 'lib'), { recursive: true });
cpSync('api/orders.js', join(root, 'api', 'orders.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { default: handler } = await import(pathToFileURL(join(root, 'api', 'orders.js')).href);

const USER_ID = 'USER-MK9X2Q-ABCDEF123';
const ORDER_ROWS = [
  {
    order_id: 'ZOONA-1700000000001-ABCDE',
    user_id: USER_ID,
    name: 'سارة أحمد',
    phone: '0912345678',
    city: 'الخرطوم، امدرمان',
    city_type: 'cod',
    shipping_cost: 4000,
    total_amount: 637000,
    address: 'شارع 15، بيت 12',
    payment_type: 'cod',
    status: 'shipped',
    created_at: '2026-12-20T09:15:00.000Z',
    updated_at: '2026-12-20T12:00:00.000Z'
  },
  {
    order_id: 'ZOONA-1700000000002-FGHIJ',
    user_id: USER_ID,
    name: 'سارة أحمد',
    phone: '0912345678',
    city: 'الخرطوم',
    city_type: 'cod',
    shipping_cost: 2000,
    total_amount: 122000,
    address: 'شارع 15، بيت 12',
    payment_type: 'cod',
    status: 'new',
    created_at: '2026-12-21T08:00:00.000Z',
    updated_at: '2026-12-21T08:00:00.000Z'
  }
];

const PRODUCT_ROWS = [
  { order_id: 'ZOONA-1700000000001-ABCDE', product_name: 'شاشة دانسات 32 بوصة', quantity: 1, price: 385000, warehouse: 'الخرطوم' },
  { order_id: 'ZOONA-1700000000001-ABCDE', product_name: 'ساعة Smart بشريحة SM401', quantity: 1, price: 248000, warehouse: 'الخرطوم' },
  { order_id: 'ZOONA-1700000000002-FGHIJ', product_name: 'باور بانك NST 20,000MA', quantity: 1, price: 120000, warehouse: 'الخرطوم' }
];

let requestedUrls = [];
let failHistoryLookup = false;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'application/json' : null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    clone() { return this; }
  };
}

import { createHash } from 'node:crypto';
let proxyRequests = [];
const ADMIN_PASSWORD = 'test-admin-password';
const ADMIN_PASSWORD_HASH = createHash('sha256').update(ADMIN_PASSWORD).digest('hex');

global.fetch = async (url, options = {}) => {
  const href = String(url);
  requestedUrls.push(href);
  proxyRequests.push({ url: href, options });

  if (href.includes('/rest/v1/admin_settings?')) return jsonResponse([{ value: ADMIN_PASSWORD_HASH }]);
  if (href.includes('/rest/v1/orders?')) {
    if (failHistoryLookup && href.includes('user_id=eq.')) return jsonResponse({ message: 'temporary database error' }, 503);
    if (href.includes('order_id=eq.ZOONA-9999-MISSING')) return jsonResponse([]);
    if (href.includes('user_id=eq.USER-OTHER-123456')) return jsonResponse([]);
    if (href.includes('order_id=eq.')) return jsonResponse([ORDER_ROWS[0]]);
    return jsonResponse(ORDER_ROWS);
  }
  if (href.includes('/rest/v1/order_products?')) {
    const ids = decodeURIComponent(href.split('order_id=in.(')[1].split(')')[0]).split(',');
    return jsonResponse(PRODUCT_ROWS.filter((row) => ids.includes(row.order_id)));
  }
  throw new Error(`Unexpected fetch: ${href}`);
};

function makeRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
}

async function call(query) {
  const res = makeRes();
  await handler({
    method: 'GET',
    url: `/api/orders?${query}`,
    headers: { host: 'localhost', origin: 'https://zoonasd.com' }
  }, res);
  return res;
}

// ── Order history for the "طلباتي" window ────────────────────────────────
const list = await call(`action=my_orders&userId=${USER_ID}`);
assert.equal(list.statusCode, 200);
assert.equal(list.headers['Cache-Control'], 'no-store', 'statuses must never be cached');
assert.equal(list.body.orders.length, 2);

const [first, second] = list.body.orders;
assert.equal(first.order_id, 'ZOONA-1700000000001-ABCDE');
assert.equal(first.status, 'shipped', 'the admin status is returned as stored');
assert.equal(first.items_total, 633000, 'products total excludes the shipping cost');
assert.equal(first.products.length, 2);
assert.equal(first.products[0].product_name, 'شاشة دانسات 32 بوصة');
assert.equal(second.order_id, 'ZOONA-1700000000002-FGHIJ', 'the newly created order is present in the caller history');
assert.equal(second.status, 'new');
const historyRequest = proxyRequests.find((entry) => entry.url.includes('user_id=eq.' + USER_ID));
assert.ok(historyRequest, 'the lookup uses the same user_id sent by checkout');
assert.equal(historyRequest.options.headers.apikey, 'test-service-key', 'order history reads use the configured server-only service role key');

// ── Guard rails ──────────────────────────────────────────────────────────
const missingUser = await call('action=my_orders');
assert.equal(missingUser.statusCode, 400);
assert.equal(missingUser.body.error, 'INVALID_USER_ID');

const otherUser = await call('action=my_orders&userId=USER-OTHER-123456');
assert.equal(otherUser.statusCode, 200);
assert.deepEqual(otherUser.body.orders, [], 'another user id sees nothing');

// A temporary database/API failure must remain an error, not look like an empty history.
failHistoryLookup = true;
const failedHistory = await call(`action=my_orders&userId=${USER_ID}`);
failHistoryLookup = false;
assert.equal(failedHistory.statusCode, 502);
assert.equal(failedHistory.body.error, 'LOOKUP_FAILED');

// ── Single order for the invoice page ────────────────────────────────────
const invoice = await call(`action=order_invoice&orderId=ZOONA-1700000000001-ABCDE&userId=${USER_ID}`);
assert.equal(invoice.statusCode, 200);
assert.equal(invoice.headers['Cache-Control'], 'no-store');
assert.equal(invoice.body.order.order_id, 'ZOONA-1700000000001-ABCDE');
assert.equal(invoice.body.order.total_amount, 637000);
assert.equal(invoice.body.order.shipping_cost, 4000);

// A reference number alone must never disclose an invoice.
const invoiceWithoutUid = await call('action=order_invoice&orderId=ZOONA-1700000000001-ABCDE');
assert.equal(invoiceWithoutUid.statusCode, 401);
assert.equal(invoiceWithoutUid.body.error, 'ORDER_ACCESS_REQUIRED');

// A stale legacy id from an older storefront still works.
const legacyUser = await call('action=my_orders&userId=user-legacy123');
assert.equal(legacyUser.statusCode, 200);

// Filter injection is rejected before it reaches Supabase.
const injection = await call('action=my_orders&userId=USER-X)%20or%20(user_id.neq.');
assert.equal(injection.statusCode, 400);
assert.equal(injection.body.error, 'INVALID_USER_ID');

const notFound = await call(`action=order_invoice&orderId=ZOONA-9999-MISSING&userId=${USER_ID}`);
assert.equal(notFound.statusCode, 404);
assert.equal(notFound.body.error, 'ORDER_NOT_FOUND');

const badOrderId = await call(`action=order_invoice&orderId=DROP%20TABLE&userId=${USER_ID}`);
assert.equal(badOrderId.statusCode, 400);
assert.equal(badOrderId.body.error, 'INVALID_ORDER_ID');

const badMethod = makeRes();
await handler({ method: 'POST', url: `/api/orders?action=my_orders&userId=${USER_ID}`, headers: { host: 'localhost' }, body: {} }, badMethod);
assert.equal(badMethod.statusCode, 405, 'order history is read-only');

// Generic proxy reads of customer/order tables require administrator verification.
const directOrdersRead = await call('endpoint=orders%3Fselect%3D*');
assert.equal(directOrdersRead.statusCode, 401);
assert.equal(directOrdersRead.body.error, 'Admin password required for this operation');

const directOrderProductsRead = await call('endpoint=order_products%3Fselect%3D*');
assert.equal(directOrderProductsRead.statusCode, 401);
assert.equal(directOrderProductsRead.body.error, 'Admin password required for this operation');

// Admin reads of protected order tables are verified and forwarded with service_role.
const adminOrdersRead = await call(`endpoint=orders%3Fselect%3D*&adminPassword=${encodeURIComponent(ADMIN_PASSWORD)}`);
assert.equal(adminOrdersRead.statusCode, 200);
const forwardedAdminRead = proxyRequests.find((entry) => entry.url.includes('/rest/v1/orders?select=*') && entry.options.headers?.apikey === 'test-service-key');
assert.ok(forwardedAdminRead, 'verified admin reads must use the server-only service role key');

console.log('my orders endpoint tests passed');
