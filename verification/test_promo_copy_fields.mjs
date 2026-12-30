import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const ADMIN_PASSWORD = 'test-password';
const ADMIN_HASH = createHash('sha256').update(ADMIN_PASSWORD).digest('hex');

// Load the Vercel handler from a temp package that declares "type": "module".
const root = mkdtempSync(join(tmpdir(), 'zoona-promo-'));
mkdirSync(join(root, 'api'), { recursive: true });
mkdirSync(join(root, 'lib'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
for (const file of ['checkout.js', 'cart-link.js', 'my-orders.js', 'allowed-origins.js', 'price-text.js']) {
  copyFileSync(`lib/${file}`, join(root, 'lib', file));
}
copyFileSync('api/orders.js', join(root, 'api', 'orders.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const { default: handler } = await import(pathToFileURL(join(root, 'api', 'orders.js')).href);

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
  return res;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

const PROMO = {
  public_id: 'promo-1',
  title: 'كوبون',
  body: 'نص',
  copy_label: 'كوبون الخصم',
  copy_code: 'D07'
};

// ── 1) The feed requests the copy columns and returns them. ─────────────────
let feedUrl = null;
global.fetch = async (url) => {
  feedUrl = String(url);
  return jsonResponse([PROMO]);
};
let res = makeRes();
await handler({ method: 'GET', url: '/api/orders?endpoint=promo_messages', headers: {}, query: { endpoint: 'promo_messages' } }, res);
assert.equal(res.statusCode, 200);
assert.match(feedUrl, /select=[^&]*copy_label[^&]*copy_code/);
assert.equal(res.body[0].copy_code, 'D07');

// ── 2) A database without the columns still serves the rest of the feed. ────
const attempts = [];
global.fetch = async (url) => {
  const target = String(url);
  attempts.push(target);
  if (target.includes('copy_label')) {
    return jsonResponse({ message: 'column promo_messages.copy_label does not exist' }, 400);
  }
  return jsonResponse([{ public_id: 'promo-1', title: 'كوبون', body: 'نص' }]);
};
res = makeRes();
await handler({ method: 'GET', url: '/api/orders?endpoint=promo_messages', headers: {}, query: { endpoint: 'promo_messages' } }, res);
assert.equal(attempts.length, 2, 'the request is retried once without the copy columns');
assert.doesNotMatch(attempts[1], /copy_label/);
assert.equal(res.statusCode, 200);
assert.equal(res.body.length, 1);

// ── 3) The admin write path keeps the copy fields. ─────────────────────────
let writeBody = null;
global.fetch = async (url, options = {}) => {
  const target = String(url);
  if (target.includes('/rest/v1/admin_settings')) return jsonResponse([{ value: ADMIN_HASH }]);
  if (target.includes('/rest/v1/promo_messages')) {
    if (options.method === 'PATCH' || options.method === 'POST') {
      writeBody = JSON.parse(options.body);
      return jsonResponse([{ ...PROMO, ...writeBody }]);
    }
    return jsonResponse([]);
  }
  return jsonResponse([]);
};
res = makeRes();
await handler({
  method: 'PATCH',
  url: `/api/orders?endpoint=${encodeURIComponent('promo_messages?id=eq.7')}&adminPassword=${ADMIN_PASSWORD}`,
  headers: {},
  query: { endpoint: 'promo_messages?id=eq.7', adminPassword: ADMIN_PASSWORD },
  body: { copy_label: 'كود الخصم', copy_code: 'D08' }
}, res);
assert.ok(writeBody, 'a write reached Supabase');
assert.equal(writeBody.copy_label, 'كود الخصم');
assert.equal(writeBody.copy_code, 'D08');

// ── 4) The SQL that creates the columns ships with the repo. ───────────────
const sql = readFileSync('promo_messages_setup.sql', 'utf8');
assert.match(sql, /ADD COLUMN IF NOT EXISTS copy_label TEXT/);
assert.match(sql, /ADD COLUMN IF NOT EXISTS copy_code\s+TEXT/);

console.log('promo copy field tests passed');
