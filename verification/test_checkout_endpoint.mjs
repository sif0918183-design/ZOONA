import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Load the ESM handler from a temp package that declares "type": "module".
const root = mkdtempSync(join(tmpdir(), 'zoona-checkout-'));
mkdirSync(join(root, 'api'), { recursive: true });
mkdirSync(join(root, 'lib'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
copyFileSync('lib/checkout.js', join(root, 'lib', 'checkout.js'));
copyFileSync('lib/allowed-origins.js', join(root, 'lib', 'allowed-origins.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { handleCheckout } = await import(pathToFileURL(join(root, 'lib', 'checkout.js')).href);

const KHARTOUM = { name: 'الخرطوم', type: 'cod', price: 20 };
let products = [];
let coupons = [];
let insertedOrder = null;
let insertedOrderProducts = null;
let stockPatches = [];
let stockColumnMissing = false;
let sourceColumnMissing = false;
let stockSelectAttempts = 0;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

global.fetch = async (url, options = {}) => {
  const href = String(url);
  const method = (options.method || 'GET').toUpperCase();

  if (stockColumnMissing && href.includes('stock_qty')) {
    stockSelectAttempts += 1;
    return jsonResponse({ code: '42703', message: 'column products.stock_qty does not exist' }, 400);
  }
  if (href.includes('/rest/v1/products?id=in.(')) {
    return jsonResponse(products);
  }
  if (href.includes('/rest/v1/coupons?code=eq.')) {
    return jsonResponse(coupons);
  }
  if (href.endsWith('/rest/v1/orders') && method === 'POST') {
    const payload = JSON.parse(options.body)[0];
    if (sourceColumnMissing && 'source' in payload) {
      return jsonResponse({ message: 'column "source" of relation "orders" does not exist' }, 400);
    }
    insertedOrder = payload;
    return jsonResponse([insertedOrder], 201);
  }
  if (href.endsWith('/rest/v1/order_products') && method === 'POST') {
    insertedOrderProducts = JSON.parse(options.body);
    return jsonResponse({}, 201);
  }
  if (href.includes('/rest/v1/products?id=eq.') && method === 'PATCH') {
    stockPatches.push({ url: href, body: JSON.parse(options.body) });
    return jsonResponse({}, 204);
  }
  if (href.includes('/rest/v1/orders?order_id=eq.') && method === 'DELETE') {
    return jsonResponse({});
  }
  throw new Error(`Unexpected fetch: ${method} ${href}`);
};

function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
    end() { return this; }
  };
  return res;
}

async function call(body) {
  const req = {
    method: 'POST',
    headers: { origin: 'https://zoonasd.com' },
    query: {},
    body
  };
  const res = makeRes();
  await handleCheckout(req, res, { corsHandled: true });
  return res;
}

function baseBody(overrides = {}) {
  return {
    name: 'أحمد',
    phone: '0912345678',
    address: 'الخرطوم',
    items: [{ product_id: 1, quantity: 2 }],
    warehouse_selections: [{ warehouse: 'الخرطوم', city: 'الخرطوم', type: 'cod' }],
    ...overrides
  };
}

function reset() {
  insertedOrder = null;
  sourceColumnMissing = false;
  insertedOrderProducts = null;
  stockPatches = [];
  coupons = [];
  products = [{
    id: 1,
    name: 'منتج تجريبي',
    price: 100,
    is_out_of_stock: false,
    is_hidden: false,
    warehouse: 'الخرطوم',
    sold_count: 7,
    delivery_cities: [KHARTOUM]
  }];
}

// 1) Out-of-stock product is rejected.
reset();
products[0].is_out_of_stock = true;
let res = await call(baseBody());
assert.equal(res.statusCode, 409);
assert.equal(res.body.error, 'OUT_OF_STOCK');

// 2) A changed price returns a quote instead of creating an order.
reset();
products[0].price = 150;
res = await call(baseBody({ expected_total: 120, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 409);
assert.equal(res.body.error, 'PRICE_CHANGED');
assert.equal(res.body.quote.total_amount, 320);
assert.equal(res.body.quote.items[0].price, 150);
assert.equal(insertedOrder, null);

// 3) Successful order uses DB price, not the client price.
reset();
products[0].price = 150;
res = await call(baseBody({
  items: [{ product_id: 1, quantity: 2, price: 1 }],
  expected_total: 320,
  expected_items: [{ product_id: 1, price: 150 }]
}));
assert.equal(res.statusCode, 200);
assert.equal(res.body.success, true);
assert.match(res.body.order_id, /^ZOONA-[A-F0-9]{32}$/);
assert.equal(res.body.total_amount, 320);
assert.equal(res.body.items[0].price, 150);
assert.equal(insertedOrder.total_amount, 320);
assert.equal(insertedOrderProducts.length, 1);
assert.equal(insertedOrderProducts[0].price, 150);

// 4) Hidden products remain orderable.
reset();
products[0].is_hidden = true;
res = await call(baseBody({ expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(res.body.success, true);

// 5) Invalid coupon is rejected server-side.
reset();
res = await call(baseBody({ coupon_code: 'BAD', expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'INVALID_COUPON');

// 6) Valid coupon is applied server-side.
reset();
coupons = [{ code: 'SAVE10', discount_percent: 10 }];
res = await call(baseBody({
  coupon_code: 'save10',
  expected_total: 198,
  expected_items: [{ product_id: 1, price: 100 }]
}));
assert.equal(res.statusCode, 200);
assert.equal(res.body.discount_amount, 22);
assert.equal(res.body.total_amount, 198);
assert.equal(res.body.coupon.code, 'SAVE10');

// 7) Missing delivery city is rejected.
reset();
res = await call(baseBody({ warehouse_selections: [] }));
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'MISSING_DELIVERY_CITY');

// 8) Stock drops the moment the order is recorded, not on delivery.
reset();
products[0].stock_qty = 5;
res = await call(baseBody({ expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(stockPatches.length, 1);
assert.equal(stockPatches[0].body.stock_qty, 3);
assert.equal(stockPatches[0].body.is_out_of_stock, false);
assert.equal(stockPatches[0].body.sold_count, 9);

// 9) Ordering more than the tracked stock is rejected without writing stock.
reset();
products[0].stock_qty = 1;
res = await call(baseBody());
assert.equal(res.statusCode, 409);
assert.equal(res.body.error, 'INSUFFICIENT_STOCK');
assert.equal(res.body.available, 1);
assert.equal(stockPatches.length, 0);

// 10) Untracked stock is never written, but the sold counter still rises.
reset();
products[0].stock_qty = null;
res = await call(baseBody({ expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(stockPatches.length, 1);
assert.equal('stock_qty' in stockPatches[0].body, false);
assert.equal(stockPatches[0].body.sold_count, 9);

// 11) A tracked zero behaves like out of stock.
reset();
products[0].stock_qty = 0;
res = await call(baseBody());
assert.equal(res.statusCode, 409);
assert.equal(res.body.error, 'INSUFFICIENT_STOCK');

// 12) The last unit flips the product to out of stock.
reset();
products[0].stock_qty = 2;
res = await call(baseBody({ expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(stockPatches.length, 1);
assert.equal(stockPatches[0].body.stock_qty, 0);
assert.equal(stockPatches[0].body.is_out_of_stock, true);

// 13) A project without the stock column still accepts orders.
reset();
stockColumnMissing = true;
res = await call(baseBody({ expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(res.body.success, true);
assert.equal(stockPatches.length, 1);
assert.equal('stock_qty' in stockPatches[0].body, false);
assert.equal(stockPatches[0].body.sold_count, 9);
assert.equal(stockSelectAttempts, 1, 'the products query retried without stock_qty');

// 14) The assistant that prepared the basket is stored with the order.
reset();
res = await call(baseBody({ source: 'chatgpt', expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(insertedOrder.source, 'chatgpt');

// 15) Only the known assistants are accepted; anything else stays untagged.
reset();
res = await call(baseBody({ source: 'some-random-bot', expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal('source' in insertedOrder, false);

// 16) Without order_source_setup.sql the order is still saved, just untagged.
reset();
sourceColumnMissing = true;
res = await call(baseBody({ source: 'claude', expected_total: 220, expected_items: [{ product_id: 1, price: 100 }] }));
assert.equal(res.statusCode, 200);
assert.equal(res.body.success, true);
assert.equal('source' in insertedOrder, false, 'the retry drops the missing column');

console.log('checkout endpoint tests passed');
