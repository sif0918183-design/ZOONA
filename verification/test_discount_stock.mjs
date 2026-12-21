import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'zoona-discount-stock-'));
mkdirSync(join(root, 'api'), { recursive: true });
mkdirSync(join(root, 'lib'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
copyFileSync('api/admin-products.js', join(root, 'api', 'admin-products.js'));
copyFileSync('lib/imagekit.js', join(root, 'lib', 'imagekit.js'));
copyFileSync('lib/price-text.js', join(root, 'lib', 'price-text.js'));
copyFileSync('lib/groq-prices.js', join(root, 'lib', 'groq-prices.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { default: handler } = await import(pathToFileURL(join(root, 'api', 'admin-products.js')).href);

const ADMIN_PASSWORD = 'secret-password';
const ADMIN_HASH = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest('hex');

let postedBody = null;
let patchedBody = null;
let patchBodies = [];
let stockColumnMissing = false;
let rpcCalls = [];
let rpcStatus = 200;
let rpcBody = '7';
let existingProduct = { price: 800, stock_qty: 2, image: null, image_file_id: null, additional_images: [] };

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { get: () => 'application/json' }
  };
}

global.fetch = async (url, options = {}) => {
  const href = String(url);
  const method = (options.method || 'GET').toUpperCase();

  if (href.includes('/rest/v1/admin_settings?key=eq.admin_password')) {
    return jsonResponse([{ value: ADMIN_HASH }]);
  }
  if (href.includes('/rest/v1/rpc/')) {
    rpcCalls.push({ fn: href.split('/rest/v1/rpc/')[1], body: JSON.parse(options.body) });
    return {
      ok: rpcStatus >= 200 && rpcStatus < 300,
      status: rpcStatus,
      text: async () => rpcBody,
      json: async () => rpcBody
    };
  }
  if (href.includes('/rest/v1/products?id=eq.1&select=') && method === 'GET') {
    if (stockColumnMissing && href.includes('stock_qty')) {
      return jsonResponse({ code: '42703', message: 'column products.stock_qty does not exist' }, 400);
    }
    return jsonResponse([existingProduct]);
  }
  if (href.endsWith('/rest/v1/products') && method === 'POST') {
    postedBody = JSON.parse(options.body);
    return jsonResponse([{ id: 9, ...postedBody }], 201);
  }
  if (href.endsWith('/rest/v1/products?id=eq.1') && method === 'PATCH') {
    const patchBody = JSON.parse(options.body);
    patchBodies.push(patchBody);
    if (stockColumnMissing && 'stock_qty' in patchBody) {
      return jsonResponse({ code: '42703', message: 'column products.stock_qty does not exist' }, 400);
    }
    patchedBody = patchBody;
    return { ok: true, status: 204, json: async () => ({}), text: async () => '', headers: { get: () => null } };
  }
  throw new Error(`Unexpected fetch: ${method} ${href}`);
};

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
    end() { return this; }
  };
}

async function call({ method, id, body, action }) {
  const query = { adminPassword: ADMIN_PASSWORD };
  if (id) query.id = String(id);
  if (action) query.action = action;
  const req = { method, headers: { origin: 'https://zoonasd.com' }, query, body };
  const res = makeRes();
  await handler(req, res);
  return res;
}

function reset() {
  postedBody = null;
  patchedBody = null;
  patchBodies = [];
  rpcCalls = [];
  rpcStatus = 200;
  rpcBody = '7';
}

// ── Individual product saves ──

// 1) A percentage sets the struck-through price and leaves the selling price alone.
reset();
let res = await call({
  method: 'POST',
  body: { adminPassword: ADMIN_PASSWORD, name: 'ساعة Smart', price: 1000, discount: 20, stock_qty: 5 }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.price, 1000);
assert.equal(postedBody.discount, 20);
assert.equal(postedBody.old_price, 1250);
assert.equal(postedBody.stock_qty, 5);
assert.equal(postedBody.is_out_of_stock, false);

// 2) Zero stock means sold out.
reset();
res = await call({
  method: 'POST',
  body: { adminPassword: ADMIN_PASSWORD, name: 'منتج', price: 500, discount: 10, stock_qty: 0 }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.is_out_of_stock, true);
assert.equal(postedBody.old_price, 556);

// 3) Clearing the percentage clears the struck-through price.
reset();
res = await call({
  method: 'POST',
  body: { adminPassword: ADMIN_PASSWORD, name: 'منتج', price: 500, discount: 0 }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.discount, null);
assert.equal(postedBody.old_price, null);

// 4) A PATCH carrying only a percentage reuses the stored price.
reset();
res = await call({ method: 'PATCH', id: 1, body: { adminPassword: ADMIN_PASSWORD, discount: 25 } });
assert.equal(res.statusCode, 204);
assert.equal(patchedBody.discount, 25);
assert.equal(patchedBody.old_price, 1067);

// 5) Percentages are clamped to the supported range.
reset();
res = await call({
  method: 'POST',
  body: { adminPassword: ADMIN_PASSWORD, name: 'منتج', price: 1000, discount: 99 }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.discount, 94);

// 6) An empty quantity means "not tracked" and keeps availability untouched.
reset();
res = await call({
  method: 'PATCH',
  id: 1,
  body: { adminPassword: ADMIN_PASSWORD, stock_qty: '', is_out_of_stock: false }
});
assert.equal(res.statusCode, 204);
assert.equal(patchedBody.stock_qty, null);
assert.equal(patchedBody.is_out_of_stock, false);

// ── Bulk warehouse actions ──

// 6b) The manual sales counter is a non-negative integer.
reset();
res = await call({ method: 'PATCH', id: 1, body: { adminPassword: ADMIN_PASSWORD, sold_count: '11' } });
assert.equal(res.statusCode, 204);
assert.equal(patchedBody.sold_count, 11);

reset();
res = await call({ method: 'PATCH', id: 1, body: { adminPassword: ADMIN_PASSWORD, sold_count: -4 } });
assert.equal(res.statusCode, 204);
assert.equal(patchedBody.sold_count, 0);

reset();
res = await call({ method: 'PATCH', id: 1, body: { adminPassword: ADMIN_PASSWORD, sold_count: '' } });
assert.equal(res.statusCode, 204);
assert.equal(patchedBody.sold_count, 0);

// 6c) A new product carries the typed counter through the create request.
reset();
res = await call({
  method: 'POST',
  body: { adminPassword: ADMIN_PASSWORD, name: 'منتج جديد', price: 500, discount: 20, stock_qty: 4, sold_count: 9 }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.sold_count, 9);
assert.equal(postedBody.old_price, 625);

// 7) Bulk discount goes through a single RPC call.
reset();
res = await call({ method: 'POST', action: 'bulk_discount', body: { percent: 20, warehouse: 'الخرطوم' } });
assert.equal(res.statusCode, 200);
assert.equal(res.body.success, true);
assert.equal(res.body.updated, 7);
assert.equal(res.body.percent, 20);
assert.equal(rpcCalls.length, 1);
assert.equal(rpcCalls[0].fn, 'apply_warehouse_discount');
assert.deepEqual(rpcCalls[0].body, { p_percent: 20, p_warehouse: 'الخرطوم' });

// 8) "All warehouses" passes a null warehouse.
reset();
res = await call({ method: 'POST', action: 'bulk_discount', body: { percent: 15 } });
assert.equal(res.statusCode, 200);
assert.deepEqual(rpcCalls[0].body, { p_percent: 15, p_warehouse: null });

// 9) Bulk stock goes through a single RPC call.
reset();
res = await call({ method: 'POST', action: 'bulk_stock', body: { stock_qty: 12, warehouse: 'بورتسودان' } });
assert.equal(res.statusCode, 200);
assert.equal(res.body.stock_qty, 12);
assert.equal(rpcCalls[0].fn, 'apply_warehouse_stock');
assert.deepEqual(rpcCalls[0].body, { p_qty: 12, p_warehouse: 'بورتسودان' });

// 10) Clearing a discount is its own RPC call.
reset();
res = await call({ method: 'POST', action: 'bulk_clear_discount', body: { warehouse: 'عطبرة' } });
assert.equal(res.statusCode, 200);
assert.equal(rpcCalls[0].fn, 'clear_warehouse_discount');
assert.deepEqual(rpcCalls[0].body, { p_warehouse: 'عطبرة' });

// 11) Out-of-range percentages are rejected before touching the database.
reset();
res = await call({ method: 'POST', action: 'bulk_discount', body: { percent: 95 } });
assert.equal(res.statusCode, 400);
assert.equal(rpcCalls.length, 0);

// 12) A missing migration produces a clear message instead of a silent failure.
reset();
rpcStatus = 404;
rpcBody = JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public.apply_warehouse_discount' });
res = await call({ method: 'POST', action: 'bulk_discount', body: { percent: 20 } });
assert.equal(res.statusCode, 400);
assert.equal(res.body.code, 'MIGRATION_REQUIRED');
assert.match(res.body.error, /discount_and_stock_setup\.sql/);

// 13) Bulk actions still require the admin password.
reset();
const unauthReq = {
  method: 'POST',
  headers: { origin: 'https://zoonasd.com' },
  query: { action: 'bulk_discount' },
  body: { percent: 20 }
};
const unauthRes = makeRes();
await handler(unauthReq, unauthRes);
assert.equal(unauthRes.statusCode, 401);
assert.equal(rpcCalls.length, 0);

// 14) Before the migration runs, the rest of the product still saves.
reset();
stockColumnMissing = true;
res = await call({ method: 'PATCH', id: 1, body: { adminPassword: ADMIN_PASSWORD, discount: 10, stock_qty: 5 } });
assert.equal(res.statusCode, 204);
assert.equal(patchBodies.length, 2);
assert.equal('stock_qty' in patchBodies[0], true);
assert.equal('stock_qty' in patchBodies[1], false);
assert.equal(patchedBody.discount, 10);
assert.equal(patchedBody.old_price, 889);

console.log('discount and stock tests passed');
