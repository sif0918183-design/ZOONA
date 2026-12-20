import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.CART_SIGNING_SECRET = 'unit-test-secret';

const cartLib = await import(pathToFileURL(join(process.cwd(), 'lib/cart-link.js')).href);
const { default: ordersHandler } = await import(pathToFileURL(join(process.cwd(), 'api/orders.js')).href);

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
    end() { this.ended = true; return this; }
  };
}

async function call(query, { method = 'GET', origin } = {}) {
  const res = makeRes();
  const url = `/api/orders?action=cart-link${query}`;
  await ordersHandler({ method, url, headers: { host: 'zoonasd.com', ...(origin ? { origin } : {}) } }, res);
  return res;
}

// ── 1. A plain basket becomes a signed link ──
let res = await call('&items=257x1,300x2&src=chatgpt');
assert.equal(res.statusCode, 200);
assert.match(res.body.url, /^https:\/\/zoonasd\.com\/p\/e\.html\?c=/);
assert.deepEqual(res.body.items, [{ id: 257, quantity: 1 }, { id: 300, quantity: 2 }]);
assert.equal(res.body.source, 'chatgpt');
assert.equal(res.body.currency, 'SDG');
assert.ok(Date.parse(res.body.expires_at) > Date.now(), 'the link must expire in the future');
assert.equal(res.headers['cache-control'], 'no-store');
assert.equal(res.headers['access-control-allow-origin'], '*', 'assistants call from any origin');
assert.match(res.body.note, /الطلب لا يُنشأ/, 'the note must say the human confirms');

// ── 2. The token round-trips ──
const token = res.body.token;
res = await call(`&t=${encodeURIComponent(token)}`);
assert.equal(res.statusCode, 200);
assert.equal(res.body.valid, true);
assert.deepEqual(res.body.items, [{ id: 257, quantity: 1 }, { id: 300, quantity: 2 }]);
assert.equal(res.body.source, 'chatgpt');

// ── 3. Tampering is rejected ──
const [payload, signature] = token.split('.');
const forgedPayload = Buffer.from(JSON.stringify({ i: [[257, 99]], s: 'chatgpt', e: Date.now() + 60000 }))
  .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
res = await call(`&t=${encodeURIComponent(`${forgedPayload}.${signature}`)}`);
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'BAD_SIGNATURE');

res = await call(`&t=${encodeURIComponent(`${payload}.deadbeef`)}`);
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'BAD_SIGNATURE');

// ── 4. Expired and malformed tokens ──
const expired = cartLib.signCart({ items: [{ id: 5, quantity: 1 }], source: 'claude', now: Date.now() - 8 * 86400000 }).token;
res = await call(`&t=${encodeURIComponent(expired)}`);
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'EXPIRED');

res = await call('&t=not-a-token');
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'MALFORMED');

// ── 5. Unknown sources are dropped, quantities clamped ──
res = await call('&items=12x500,13x0&src=hacker');
assert.equal(res.statusCode, 200);
assert.equal(res.body.source, null, 'only known assistants are recorded');
assert.deepEqual(res.body.items, [{ id: 12, quantity: 99 }, { id: 13, quantity: 1 }]);

// ── 6. Bad input is refused, duplicates collapsed ──
res = await call('');
assert.equal(res.statusCode, 400);
assert.equal(res.body.error, 'EMPTY_CART');

res = await call('&items=abc,,-5,0');
assert.equal(res.statusCode, 400);

res = await call('&items=9x1,9x4');
assert.deepEqual(res.body.items, [{ id: 9, quantity: 1 }], 'one line per product');

res = await call('&items=1x1,2x1,3x1,4x1,5x1,6x1,7x1,8x1,9x1,10x1,11x1,12x1,13x1,14x1,15x1,16x1,17x1,18x1,19x1,20x1,21x1');
assert.equal(res.body.items.length, 20, 'at most 20 lines per link');

// ── 7. Method and CORS preflight ──
res = await call('&items=1x1', { method: 'POST' });
assert.equal(res.statusCode, 405);
res = await call('', { method: 'OPTIONS' });
assert.equal(res.statusCode, 200);
assert.equal(res.headers['access-control-allow-methods'], 'GET,OPTIONS');

// ── 8. A foreign origin is fine here (no data is exposed) ──
res = await call('&items=1x1&src=gemini', { origin: 'https://chat.openai.com' });
assert.equal(res.statusCode, 200);
assert.equal(res.body.source, 'gemini');

// ── 9. The library is the single source of truth ──
assert.deepEqual(cartLib.parseItems('257x2, 300, 12:3'), [
  { id: 257, quantity: 2 }, { id: 300, quantity: 1 }, { id: 12, quantity: 3 }
]);
assert.throws(() => cartLib.signCart({ items: [] }), /EMPTY_CART/);

console.log('cart link tests passed');
