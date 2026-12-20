// Signed cart links let an AI assistant hand a ready basket to a human:
//   GET /api/cart-link?items=257x1,300x2&src=chatgpt  ->  { url, expires_at }
//   GET /api/cart-link?t=<token>                     ->  { items, src }
// The token carries the items, so the checkout page never trusts the URL
// alone and nobody can swap product ids or quantities after the fact.
// No database access happens here.

import crypto from 'node:crypto';

export const AI_SOURCES = ['chatgpt', 'claude', 'gemini', 'perplexity', 'copilot', 'whatsapp', 'agent'];
export const MAX_LINES = 20;
export const MAX_QUANTITY = 99;
export const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 7;

function signingSecret() {
  return process.env.CART_SIGNING_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_KEY ||
    'zoona-dev-cart-secret';
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value) {
  return Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function sign(payload) {
  return base64url(crypto.createHmac('sha256', signingSecret()).update(payload).digest());
}

export function normalizeSource(source) {
  const value = String(source || '').trim().toLowerCase();
  return AI_SOURCES.includes(value) ? value : null;
}

// Accepts "257x1,300x2" or "257:1,300:2"; quantities default to 1.
export function parseItems(raw) {
  const items = [];
  const seen = new Set();
  for (const chunk of String(raw || '').split(',')) {
    const match = chunk.trim().match(/^(\d+)(?:\s*[x*:]\s*(\d+))?$/);
    if (!match) continue;
    const id = Number(match[1]);
    const quantity = Math.min(MAX_QUANTITY, Math.max(1, Number(match[2] || 1)));
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, quantity });
    if (items.length >= MAX_LINES) break;
  }
  return items;
}

export function signCart({ items, source, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() }) {
  const cleanItems = (items || []).filter((item) => item && Number.isInteger(item.id) && item.id > 0)
    .slice(0, MAX_LINES)
    .map((item) => [item.id, Math.min(MAX_QUANTITY, Math.max(1, Number(item.quantity) || 1))]);
  if (cleanItems.length === 0) throw new Error('EMPTY_CART');

  const payload = base64url(JSON.stringify({
    i: cleanItems,
    s: normalizeSource(source),
    e: now + ttlSeconds * 1000
  }));
  return {
    token: `${payload}.${sign(payload)}`,
    expires_at: new Date(now + ttlSeconds * 1000).toISOString(),
    items: cleanItems.map(([id, quantity]) => ({ id, quantity })),
    source: normalizeSource(source)
  };
}

export function verifyCart(token, now = Date.now()) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) return { valid: false, error: 'MALFORMED' };

  const expected = sign(payload);
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
    return { valid: false, error: 'BAD_SIGNATURE' };
  }

  let data;
  try {
    data = JSON.parse(fromBase64url(payload).toString('utf8'));
  } catch {
    return { valid: false, error: 'MALFORMED' };
  }

  if (!data || !Array.isArray(data.i) || data.i.length === 0) return { valid: false, error: 'EMPTY_CART' };
  if (!Number.isFinite(data.e) || data.e < now) return { valid: false, error: 'EXPIRED' };

  const items = data.i
    .filter((pair) => Array.isArray(pair) && Number.isInteger(pair[0]) && pair[0] > 0)
    .slice(0, MAX_LINES)
    .map(([id, quantity]) => ({ id, quantity: Math.min(MAX_QUANTITY, Math.max(1, Number(quantity) || 1)) }));
  if (items.length === 0) return { valid: false, error: 'EMPTY_CART' };

  return { valid: true, items, source: normalizeSource(data.s), expires_at: new Date(data.e).toISOString() };
}

export function cartLinkUrl(token, baseUrl = 'https://zoonasd.com') {
  return `${baseUrl}/p/e.html?c=${encodeURIComponent(token)}`;
}
