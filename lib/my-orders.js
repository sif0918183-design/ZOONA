/**
 * Read-only order lookup for the storefront "طلباتي" window and the invoice
 * page. It reads the same `orders` / `order_products` rows that
 * `lib/checkout.js` writes, keyed by the `user_id` the browser generated at
 * checkout, so the status shown is always the one the admin set in Supabase.
 *
 * The caller must know both the user id and (for a single order) the order id;
 * neither is enumerable, so the pair works as a capability token.
 */

// Legacy ids (`user-abc`, lowercase) are still stored in some browsers, so only the
// characters are restricted — that keeps them safe inside a PostgREST filter.
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{6,80}$/;
const ORDER_ID_PATTERN = /^ZOONA-[A-Za-z0-9-]{4,80}$/i;
const MAX_ORDERS = 50;

const BASE_FIELDS = 'order_id,name,phone,city,city_type,shipping_cost,total_amount,address,payment_type,status,created_at,updated_at';
const EXTRA_FIELDS = 'original_total,coupon_code,discount_amount';

function normalizeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function normalizeOrder(row, productsByOrder) {
  const total = normalizeNumber(row.total_amount);
  const shipping = normalizeNumber(row.shipping_cost);
  return {
    order_id: row.order_id,
    name: row.name || '',
    phone: row.phone || '',
    city: row.city || '',
    city_type: row.city_type || '',
    address: row.address || '',
    payment_type: row.payment_type || '',
    status: row.status || 'new',
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    shipping_cost: shipping,
    total_amount: total,
    items_total: Math.max(0, total - shipping),
    original_total: row.original_total == null ? null : normalizeNumber(row.original_total),
    coupon_code: row.coupon_code || null,
    discount_amount: normalizeNumber(row.discount_amount),
    products: productsByOrder[row.order_id] || []
  };
}

async function fetchRows(url, headers) {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = new Error(`Supabase ${response.status}: ${text.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function selectOrders(base, filter, headers) {
  const url = `${base}?${filter}&select=${BASE_FIELDS},${EXTRA_FIELDS}&order=created_at.desc&limit=${MAX_ORDERS}`;
  try {
    return await fetchRows(url, headers);
  } catch (error) {
    // Older databases lack the discount columns; serve the basics instead of failing.
    if (error.status !== 400 && error.status !== 404) throw error;
    return fetchRows(`${base}?${filter}&select=${BASE_FIELDS}&order=created_at.desc&limit=${MAX_ORDERS}`, headers);
  }
}

async function selectProducts(supabaseUrl, orderIds, headers) {
  if (orderIds.length === 0) return {};
  const list = orderIds.map((id) => encodeURIComponent(id)).join(',');
  const url = `${supabaseUrl}/rest/v1/order_products?order_id=in.(${list})&select=order_id,product_name,quantity,price,warehouse&limit=500`;
  const rows = await fetchRows(url, headers).catch(() => []);
  const grouped = {};
  rows.forEach((row) => {
    const list = grouped[row.order_id] || (grouped[row.order_id] = []);
    list.push({
      product_name: row.product_name || '',
      quantity: normalizeNumber(row.quantity),
      price: normalizeNumber(row.price),
      warehouse: row.warehouse || ''
    });
  });
  return grouped;
}

export async function handleMyOrders(req, res, { action, supabaseUrl, supabaseKey, serviceKey }) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ error: 'Server configuration error' });
  }

  const url = new URL(req.url, 'http://localhost');
  const userId = String(url.searchParams.get('userId') || '').trim();
  const orderId = String(url.searchParams.get('orderId') || '').trim();

  if (action === 'order_invoice') {
    // The order id is an unguessable token (`ZOONA-<ms>-<6 base36>`), and the invoice
    // is often opened in the system browser where the app's user id does not exist,
    // so it is enough on its own. A supplied user id still has to match.
    if (!ORDER_ID_PATTERN.test(orderId)) {
      return res.status(400).json({ error: 'INVALID_ORDER_ID' });
    }
    if (userId && !USER_ID_PATTERN.test(userId)) {
      return res.status(400).json({ error: 'INVALID_USER_ID' });
    }
  } else if (!USER_ID_PATTERN.test(userId)) {
    return res.status(400).json({ error: 'INVALID_USER_ID' });
  }

  const key = serviceKey || supabaseKey;
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const base = `${supabaseUrl}/rest/v1/orders`;

  try {
    const filter = action === 'order_invoice'
      ? `order_id=eq.${encodeURIComponent(orderId)}${userId ? `&user_id=eq.${encodeURIComponent(userId)}` : ''}`
      : `user_id=eq.${encodeURIComponent(userId)}`;

    const rows = await selectOrders(base, filter, headers);
    const productsByOrder = await selectProducts(supabaseUrl, rows.map((row) => row.order_id), headers);
    const orders = rows.map((row) => normalizeOrder(row, productsByOrder));

    if (action === 'order_invoice') {
      if (orders.length === 0) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, order: orders[0] });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, orders });
  } catch (error) {
    console.error('[MyOrders] Lookup failed:', error.message);
    return res.status(502).json({ error: 'LOOKUP_FAILED' });
  }
}
