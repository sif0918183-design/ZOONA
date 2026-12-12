/**
 * Vercel API: /api/prices
 * Lightweight, always-fresh price feed used by the storefront and checkout.
 * Never cached by the browser or the CDN.
 */
import { isAllowedOrigin, setCorsHeaders } from '../lib/allowed-origins.js';

function sendJson(res, status, data) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  return res.status(status).json(data);
}

export default async function handler(req, res) {
  const origin = req.headers.origin || req.headers.referer || '';
  if (!isAllowedOrigin(origin)) {
    return res.status(403).json({ error: 'Access denied. Invalid origin.' });
  }

  setCorsHeaders(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return sendJson(res, 500, { error: 'Server configuration error' });
  }

  const rawIds = String(req.query.ids || '').trim();
  let idFilter = '';
  if (rawIds) {
    const ids = rawIds
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id))
      .slice(0, 200);
    if (ids.length === 0) {
      return sendJson(res, 400, { error: 'Invalid ids parameter' });
    }
    idFilter = `&id=in.(${ids.join(',')})`;
  }

  try {
    const fetchUrl =
      `${SUPABASE_URL}/rest/v1/products?select=id,price,old_price,discount,is_out_of_stock,updated_at` +
      `${idFilter}&order=id.desc`;

    const response = await fetch(fetchUrl, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.error('[Prices] Supabase error:', response.status, errorText);
      return sendJson(res, 500, { error: 'Failed to fetch prices' });
    }

    const data = await response.json();
    return sendJson(res, 200, Array.isArray(data) ? data : []);
  } catch (error) {
    console.error('[Prices] Error:', error.message);
    return sendJson(res, 500, { error: 'Failed to fetch prices' });
  }
}
