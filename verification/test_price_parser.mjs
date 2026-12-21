import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseAmount, extractPrice, parsePriceList, matchProduct } from '../lib/price-text.js';
import { matchPricesWithGroq } from '../lib/groq-prices.js';

// ── Arabic amount forms ────────────────────────────────────────────────────
assert.equal(parseAmount('1480 الف'), 1480000, '"1480 الف" is 1480000');
assert.equal(parseAmount('1480الف'), 1480000);
assert.equal(parseAmount('580 الف'), 580000);
assert.equal(parseAmount('125الف'), 125000);
assert.equal(parseAmount('2مليون و400الف'), 2400000, 'compound millions');
assert.equal(parseAmount('1.5 مليون'), 1500000);
assert.equal(parseAmount('٣٢٠ الف'), 320000, 'Arabic-Indic digits');
assert.equal(parseAmount(''), null);

// ── Price extraction inside a marketing line ──────────────────────────────
assert.equal(extractPrice('شاشة دانسات 32 بوصة بسعر 1480 الف'), 1480000);
assert.equal(extractPrice('🟢تابات اسكولر بسعر580الف عموله 30الف'), 580000, 'commission is ignored');
assert.equal(extractPrice('🟢بوربانك NST الاصلي سعه 50الف بسعر 210الف عموله 20الف'), 210000, 'capacity is not the price');
assert.equal(extractPrice('💢💢التابات💢💢'), null);

// ── Catalog used by the matching tests (real names from feed.json) ────────
const products = [
  { id: 115, name: 'شاشة دانسات 32 بوصة', price: 1875000 },
  { id: 21, name: 'ساعة Smart بشريحة SM401 🔥❤️', price: 245000 },
  { id: 10, name: 'ساعة الوزير الذهبية G9 Ultra Pro Smart', price: 95000 },
  { id: 8, name: 'ساعة سمارت وتش - T900 Ultra', price: 75000 },
  { id: 240, name: 'بوربانك شاومي Redmi 💟', price: 95000 },
  { id: 108, name: 'باور بانك NST الأصلي 50,000MA', price: 221000 },
  { id: 232, name: 'باور بانك NST الأصلي –80,000mAh', price: 349000 },
  { id: 242, name: 'تلفون ثابت ذكي 🔥', price: 489000 }
];

// A model code decides the match even when the wording is spelled differently.
const sm401 = matchProduct('ساعه جديده Sm401سمارت شريحه', products);
assert.ok(sm401, 'SM401 is recognised through the model code');
assert.equal(sm401.product.id, 21);

const g9 = matchProduct('ساعه G9', products);
assert.equal(g9.product.id, 10);

// Two NST power banks share the words, so the local parser refuses to guess.
assert.equal(matchProduct('بوربانك NST الاصلي سعه', products), null, 'ambiguous names stay unmatched');

const parsed = parsePriceList(
  [
    'شاشة دانسات 32 بوصة بسعر 1480 الف',
    'ساعه جديده Sm401سمارت شريحه بسعر 240الف عموله 30الف',
    'ساعه T900بسعر75الف',
    'بوربانك شاومي بسعر 95الف',
    '💢💢التابات💢💢'
  ].join('\n'),
  products
);

const byId = new Map(parsed.matches.map((match) => [match.id, match.price]));
assert.equal(byId.get(115), 1480000);
assert.equal(byId.get(21), 240000);
assert.equal(byId.get(8), 75000);
assert.equal(byId.get(240), 95000);
assert.equal(parsed.matches.length, 4);
assert.equal(parsed.unmatched.length, 1, 'the header line is reported, not guessed');

// ── Groq response handling ────────────────────────────────────────────────
function groqResponse(content) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
    text: async () => content
  };
}

const groqResult = await matchPricesWithGroq({
  text: 'شاشة دانسات 32 بوصة السعر 1480 الف',
  products,
  apiKey: 'test',
  fetchImpl: async () => groqResponse(JSON.stringify({
    matches: [{ id: 115, price: 1480000 }, { id: 999, price: 5 }, { id: 21, price: '240000' }],
    unmatched: []
  }))
});
assert.deepEqual(groqResult.matches.map((match) => match.id), [115, 21], 'unknown ids are dropped');
assert.equal(groqResult.matches[1].price, 240000, 'string prices are coerced to numbers');

// The model is configurable from the environment, and the request carries it.
let sentModel = null;
await matchPricesWithGroq({
  text: 'شاشة دانسات 32 بوصة السعر 1480 الف',
  products,
  apiKey: 'test',
  model: 'openai/gpt-oss-120b',
  fetchImpl: async (url, options) => {
    sentModel = JSON.parse(options.body).model;
    return groqResponse(JSON.stringify({ matches: [], unmatched: [] }));
  }
});
assert.equal(sentModel, 'openai/gpt-oss-120b', 'the caller can pick the Groq model');

let defaultModel = null;
await matchPricesWithGroq({
  text: 'شاشة دانسات 32 بوصة السعر 1480 الف',
  products,
  apiKey: 'test',
  fetchImpl: async (url, options) => {
    defaultModel = JSON.parse(options.body).model;
    return groqResponse(JSON.stringify({ matches: [], unmatched: [] }));
  }
});
assert.equal(defaultModel, process.env.GROQ_MODEL || 'llama-3.3-70b-versatile');

await assert.rejects(
  () => matchPricesWithGroq({ text: 'x', products, apiKey: 'test', fetchImpl: async () => ({ ok: false, status: 429, text: async () => 'rate limited' }) }),
  /GROQ_HTTP_429/
);

// ── Endpoint: Groq first, local fallback on outage ────────────────────────
const root = mkdtempSync(join(tmpdir(), 'zoona-price-parse-'));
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
process.env.GROQ_API_KEY = 'test-groq-key';

const { default: handler } = await import(pathToFileURL(join(root, 'api', 'admin-products.js')).href);

const ADMIN_PASSWORD = 'secret-password';
const ADMIN_HASH = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest('hex');

let groqMode = 'ok';
global.fetch = async (url) => {
  const href = String(url);
  if (href.includes('/rest/v1/admin_settings?key=eq.admin_password')) {
    return { ok: true, status: 200, json: async () => ([{ value: ADMIN_HASH }]), text: async () => '' };
  }
  if (href.startsWith('https://api.groq.com/')) {
    if (groqMode === 'down') {
      return { ok: false, status: 503, json: async () => ({}), text: async () => 'unavailable' };
    }
    return groqResponse(JSON.stringify({ matches: [{ id: 115, price: 1480000 }], unmatched: [] }));
  }
  throw new Error(`Unexpected fetch: ${href}`);
};

function makeRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
}

async function callParse(text) {
  const res = makeRes();
  await handler({
    method: 'POST',
    query: { action: 'parse-prices' },
    headers: { origin: 'https://zoonasd.com' },
    body: {
      adminPassword: ADMIN_PASSWORD,
      text,
      products: products.map((product) => ({ id: product.id, name: product.name, price: product.price }))
    }
  }, res);
  return res;
}

const groqCall = await callParse('شاشة دانسات 32 بوصة السعر 1480 الف\nساعه T900بسعر75الف');
assert.equal(groqCall.statusCode, 200);
assert.equal(groqCall.body.engine, 'groq');
assert.equal(groqCall.body.matches.find((match) => match.id === 115).price, 1480000);
assert.ok(groqCall.body.matches.some((match) => match.id === 8), 'local matches are merged in');

groqMode = 'down';
const fallbackCall = await callParse('شاشة دانسات 32 بوصة السعر 1480 الف\nساعه T900بسعر75الف');
assert.equal(fallbackCall.statusCode, 200);
assert.equal(fallbackCall.body.engine, 'local', 'a Groq outage falls back to the local parser');
assert.equal(fallbackCall.body.matches.find((match) => match.id === 115).price, 1480000);

const emptyCall = await callParse('   ');
assert.equal(emptyCall.statusCode, 400);

const badAuth = makeRes();
await handler({
  method: 'POST',
  query: { action: 'parse-prices' },
  headers: { origin: 'https://zoonasd.com' },
  body: { adminPassword: 'wrong', text: 'x', products: [{ id: 1, name: 'x', price: 1 }] }
}, badAuth);
assert.equal(badAuth.statusCode, 403, 'the endpoint stays behind the admin password');

console.log('price parser tests passed');
