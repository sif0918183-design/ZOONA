import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'zoona-products-'));
mkdirSync(join(root, 'api'), { recursive: true });
mkdirSync(join(root, 'lib'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
copyFileSync('api/products.js', join(root, 'api', 'products.js'));
copyFileSync('lib/allowed-origins.js', join(root, 'lib', 'allowed-origins.js'));
copyFileSync('lib/product-url.js', join(root, 'lib', 'product-url.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';

const { default: productsHandler } = await import(pathToFileURL(join(root, 'api', 'products.js')).href);

const products = [
  { id: 1, name: 'A', price: 150, old_price: 180, discount: 17, is_out_of_stock: false, updated_at: '2026-01-01T00:00:00Z' },
  { id: 2, name: 'B', price: 200, old_price: null, discount: null, is_out_of_stock: true, updated_at: '2026-01-02T00:00:00Z' }
];

let lastFetchUrl = '';
let stockColumnMissing = false;
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

global.fetch = async (url) => {
  lastFetchUrl = String(url);
  if (stockColumnMissing && lastFetchUrl.includes('stock_qty')) {
    return jsonResponse({ code: '42703', message: 'column products.stock_qty does not exist' }, 400);
  }
  if (lastFetchUrl.includes('select=id,price,old_price,discount,is_out_of_stock,stock_qty,updated_at')) {
    return jsonResponse(products.map(({ id, price, old_price, discount, is_out_of_stock, stock_qty, updated_at }) => ({
      id, price, old_price, discount, is_out_of_stock, stock_qty, updated_at
    })));
  }
  return jsonResponse(products);
};

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    end() { return this; }
  };
}

async function call(handler, { method = 'GET', query = {} } = {}) {
  const req = { method, headers: {}, query };
  const res = makeRes();
  await handler(req, res);
  return res;
}

let res = await call(productsHandler, { query: { ids: '1,2' } });
assert.equal(res.statusCode, 200);
assert.equal(res.body.length, 2);
assert.match(lastFetchUrl, /id=in\.\(1,2\)/);

res = await call(productsHandler, { query: { id: '1' } });
assert.equal(res.statusCode, 200);
assert.equal(res.body.id, 1);
assert.match(lastFetchUrl, /id=eq\.1/);

res = await call(productsHandler, { query: { prices: '1' } });
assert.equal(res.statusCode, 200);
assert.match(res.headers['cache-control'], /no-store/);
assert.equal(res.body.length, 2);
assert.deepEqual(Object.keys(res.body[0]).sort(), ['discount', 'id', 'is_out_of_stock', 'old_price', 'price', 'stock_qty', 'updated_at'].sort());

res = await call(productsHandler, { query: { prices: '1', ids: '1' } });
assert.equal(res.statusCode, 200);
assert.match(lastFetchUrl, /id=in\.\(1\)/);

res = await call(productsHandler, { query: { prices: '1', ids: 'abc' } });
assert.equal(res.statusCode, 400);

// A project that has not run discount_and_stock_setup.sql still gets prices.
stockColumnMissing = true;
res = await call(productsHandler, { query: { prices: '1' } });
assert.equal(res.statusCode, 200);
assert.equal(res.body.length, 2);
assert.equal('stock_qty' in res.body[0], false);
assert.doesNotMatch(lastFetchUrl, /stock_qty/);

console.log('products/prices endpoint tests passed');
