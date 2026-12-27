/**
 * Server-authoritative checkout handler.
 * Exposed through /api/checkout (rewritten to /api/orders?action=checkout)
 * so Vercel counts only one serverless function for orders + checkout.
 *  - reads product prices/stock from Supabase (never trusts browser prices)
 *  - validates out-of-stock products
 *  - validates delivery city + shipping price
 *  - validates coupons server-side
 *  - writes orders + order_products
 */
import { randomBytes } from 'node:crypto';
import { isAllowedOrigin, setCorsHeaders } from './allowed-origins.js';

const MAX_ITEMS = 50;
const MAX_QTY_PER_ITEM = 99;

// Flip to false once a column is proven missing (discount_and_stock_setup.sql not applied yet).
let stockColumnSupported = null;
let soldColumnSupported = null;
// orders.source ships with order_source_setup.sql; until then orders are still written.
let sourceColumnSupported = null;

// Which assistant prepared the basket (signed cart link). Anything else is 'direct'.
const ORDER_SOURCES = ['chatgpt', 'claude', 'gemini', 'perplexity', 'copilot', 'whatsapp', 'agent'];

function normalizeOrderSource(value) {
  const source = String(value || '').trim().toLowerCase();
  return ORDER_SOURCES.includes(source) ? source : null;
}

function generateOrderId() {
  // 128 bits of cryptographic randomness; timestamps and Math.random are predictable.
  return `ZOONA-${randomBytes(16).toString('hex').toUpperCase()}`;
}

function toInt(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

function toMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeDeliveryCities(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  return Array.isArray(list) ? list : [];
}

function isOutOfStock(value) {
  return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
}

export async function handleCheckout(req, res, { corsHandled = false } = {}) {
  if (!corsHandled) {
    const origin = req.headers.origin || req.headers.referer || '';
    if (!isAllowedOrigin(origin)) {
      return res.status(403).json({ error: 'Access denied. Invalid origin.' });
    }

    setCorsHeaders(req, res);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbKey = SERVICE_KEY || SUPABASE_KEY;

  if (!SUPABASE_URL || !dbKey) {
    return res.status(500).json({ error: 'Server configuration error' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON body' }); }
  }
  body = body || {};

  const name = String(body.name || '').trim();
  const phone = String(body.phone || '').trim();
  const address = String(body.address || '').trim();
  const items = Array.isArray(body.items) ? body.items : [];
  const selections = Array.isArray(body.warehouse_selections) ? body.warehouse_selections : [];

  if (!name || !phone || !address) {
    return res.status(400).json({ error: 'MISSING_CUSTOMER_DATA', message: 'الاسم ورقم الهاتف والعنوان مطلوبة' });
  }
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'السلة فارغة' });
  }
  if (items.length > MAX_ITEMS) {
    return res.status(400).json({ error: 'TOO_MANY_ITEMS', message: 'عدد المنتجات كبير جداً' });
  }

  // Merge duplicate product ids and validate quantities.
  const quantities = new Map();
  for (const item of items) {
    const productId = toInt(item && (item.product_id ?? item.id));
    const quantity = toInt(item && item.quantity);
    if (!productId || productId <= 0) {
      return res.status(400).json({ error: 'INVALID_ITEM', message: 'معرّف منتج غير صالح' });
    }
    if (!quantity || quantity <= 0 || quantity > MAX_QTY_PER_ITEM) {
      return res.status(400).json({ error: 'INVALID_QUANTITY', message: 'كمية غير صالحة' });
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }

  const productIds = [...quantities.keys()];
  const optionalFields = [];
  if (stockColumnSupported !== false) optionalFields.push('stock_qty');
  if (soldColumnSupported !== false) optionalFields.push('sold_count');
  const baseUrl = `${SUPABASE_URL}/rest/v1/products?id=in.(${productIds.join(',')})`;
  const baseFields = 'id,name,price,old_price,discount,is_out_of_stock,warehouse,delivery_cities';

  let products;
  try {
    const dbHeaders = { apikey: dbKey, Authorization: `Bearer ${dbKey}` };
    let fields = [...optionalFields];
    let productsRes = await fetch(`${baseUrl}&select=${[baseFields, ...fields].join(',')}`, { headers: dbHeaders });
    while (!productsRes.ok && fields.length > 0) {
      const text = await productsRes.text().catch(() => '');
      const missing = fields.filter((field) => text.includes(field));
      if (missing.length === 0) break;
      missing.forEach((field) => {
        if (field === 'stock_qty') stockColumnSupported = false;
        if (field === 'sold_count') soldColumnSupported = false;
      });
      fields = fields.filter((field) => !missing.includes(field));
      console.warn(`[Checkout] Missing column(s) ${missing.join(', ')}; run discount_and_stock_setup.sql. Continuing without them.`);
      productsRes = await fetch(`${baseUrl}&select=${[baseFields, ...fields].join(',')}`, { headers: dbHeaders });
    }
    if (!productsRes.ok) {
      const text = await productsRes.text().catch(() => '');
      console.error('[Checkout] Products fetch failed:', productsRes.status, text);
      return res.status(500).json({ error: 'Failed to load products' });
    }
    products = await productsRes.json();
  } catch (e) {
    console.error('[Checkout] Products fetch error:', e.message);
    return res.status(500).json({ error: 'Failed to load products' });
  }

  const productMap = new Map((Array.isArray(products) ? products : []).map((p) => [Number(p.id), p]));

  const orderItems = [];
  const warehouseGroups = new Map();

  for (const [productId, quantity] of quantities) {
    const product = productMap.get(productId);
    if (!product) {
      return res.status(409).json({
        error: 'PRODUCT_NOT_FOUND',
        message: 'أحد المنتجات لم يعد متاحاً',
        product_id: productId
      });
    }
    if (isOutOfStock(product.is_out_of_stock)) {
      return res.status(409).json({
        error: 'OUT_OF_STOCK',
        message: `نفدت كمية المنتج: ${product.name}`,
        product_id: productId,
        product_name: product.name
      });
    }

    const trackedStock = product.stock_qty === null || product.stock_qty === undefined
      ? null
      : Math.max(0, Math.trunc(Number(product.stock_qty)));
    if (trackedStock !== null && quantity > trackedStock) {
      return res.status(409).json({
        error: 'INSUFFICIENT_STOCK',
        message: trackedStock === 0
          ? `نفدت كمية المنتج: ${product.name}`
          : `المتاح من ${product.name} هو ${trackedStock} فقط`,
        product_id: productId,
        product_name: product.name,
        available: trackedStock
      });
    }

    const price = toMoney(product.price);
    const warehouse = product.warehouse || 'الخرطوم';
    orderItems.push({
      product_id: productId,
      product_name: product.name,
      quantity,
      price,
      warehouse
    });

    if (!warehouseGroups.has(warehouse)) {
      warehouseGroups.set(warehouse, { items: [], cities: [] });
    }
    const group = warehouseGroups.get(warehouse);
    group.items.push({ productId, quantity, price });

    for (const city of normalizeDeliveryCities(product.delivery_cities)) {
      if (!city || !city.name) continue;
      const exists = group.cities.some((c) => c.name === city.name && c.type === city.type);
      if (!exists) {
        group.cities.push({ name: city.name, type: city.type, price: toMoney(city.price) });
      }
    }
  }

  let subtotal = 0;
  let shippingTotal = 0;
  const selectedCities = [];

  for (const [warehouseName, group] of warehouseGroups) {
    subtotal += group.items.reduce((sum, item) => sum + item.price * item.quantity, 0);

    const selection = selections.find((s) => s && s.warehouse === warehouseName);
    if (!selection || !selection.city) {
      return res.status(400).json({
        error: 'MISSING_DELIVERY_CITY',
        message: `يرجى اختيار مدينة التوصيل لمستودع ${warehouseName}`,
        warehouse: warehouseName
      });
    }

    const city =
      group.cities.find((c) => c.name === selection.city && c.type === selection.type) ||
      group.cities.find((c) => c.name === selection.city);

    if (!city) {
      return res.status(400).json({
        error: 'INVALID_DELIVERY_CITY',
        message: `مدينة التوصيل غير متاحة لمستودع ${warehouseName}`,
        warehouse: warehouseName
      });
    }

    shippingTotal += city.price;
    selectedCities.push({
      warehouse: warehouseName,
      city: city.name,
      type: city.type,
      shipping: city.price
    });
  }

  // Coupon validation is always server-side.
  let couponCode = body.coupon_code ? String(body.coupon_code).trim().toUpperCase() : null;
  let appliedCoupon = null;
  let discountAmount = 0;

  if (couponCode) {
    try {
      const couponUrl =
        `${SUPABASE_URL}/rest/v1/coupons?code=eq.${encodeURIComponent(couponCode)}` +
        `&is_active=eq.true&select=code,discount_percent`;
      const couponRes = await fetch(couponUrl, {
        headers: { apikey: dbKey, Authorization: `Bearer ${dbKey}` }
      });

      if (couponRes.ok) {
        const coupons = await couponRes.json();
        const coupon = Array.isArray(coupons) ? coupons[0] : null;
        const percent = coupon ? Number(coupon.discount_percent) : NaN;
        if (coupon && Number.isFinite(percent) && percent > 0 && percent <= 100) {
          appliedCoupon = { code: coupon.code, discount_percent: percent };
        }
      }
    } catch (e) {
      console.error('[Checkout] Coupon check error:', e.message);
    }

    if (!appliedCoupon) {
      return res.status(400).json({ error: 'INVALID_COUPON', message: 'كود الكوبون غير صالح أو غير مفعّل' });
    }
  }

  const originalTotal = subtotal + shippingTotal;
  if (appliedCoupon) {
    discountAmount = Math.round(originalTotal * (appliedCoupon.discount_percent / 100));
  }
  const totalAmount = Math.max(0, originalTotal - discountAmount);

  const allCod = selectedCities.every((c) => c.type === 'cod');
  const allPrepaid = selectedCities.every((c) => c.type === 'prepaid');
  const cityType = allCod ? 'cod' : (allPrepaid ? 'prepaid' : 'mixed');
  const paymentType = allCod ? 'دفع عند الاستلام' : (allPrepaid ? 'دفع مقدم' : 'مختلط');

  const quote = {
    items: orderItems,
    subtotal,
    shipping_cost: shippingTotal,
    discount_amount: discountAmount,
    original_total: originalTotal,
    total_amount: totalAmount,
    coupon: appliedCoupon,
    warehouse_selections: selectedCities,
    payment_type: paymentType,
    city_type: cityType
  };

  // If the browser sends its displayed prices/total, compare and ask it to confirm changes.
  if (!body.confirm_price_change) {
    const expectedTotal = body.expected_total !== undefined ? toMoney(body.expected_total) : null;
    const expectedItems = Array.isArray(body.expected_items) ? body.expected_items : null;

    let priceChanged = expectedTotal !== null && Math.abs(expectedTotal - totalAmount) > 0.5;

    if (!priceChanged && expectedItems) {
      for (const expected of expectedItems) {
        const productId = toInt(expected && (expected.product_id ?? expected.id));
        if (!productId) continue;
        const current = orderItems.find((item) => item.product_id === productId);
        if (!current) { priceChanged = true; break; }
        if (Math.abs(toMoney(expected.price) - current.price) > 0.5) { priceChanged = true; break; }
      }
    }

    if (priceChanged) {
      return res.status(409).json({
        error: 'PRICE_CHANGED',
        message: 'تم تحديث أسعار بعض المنتجات. يرجى مراجعة الإجمالي الجديد قبل التأكيد.',
        quote
      });
    }
  }

  const orderId = generateOrderId();
  const now = new Date().toISOString();
  const location = body.location && typeof body.location === 'object' ? body.location : {};

  // Referral attribution is validated server-side; never trust a browser-supplied affiliate ID.
  let affiliateId = 'direct';
  let affiliateRecord = null;
  const requestedAffiliateId = String(body.affiliate_id || '').trim();
  if (requestedAffiliateId && requestedAffiliateId.toLowerCase() !== 'direct' && SERVICE_KEY &&
      /^[a-z0-9_-]{1,64}$/i.test(requestedAffiliateId)) {
    try {
      const affiliateRes = await fetch(
        `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(requestedAffiliateId)}&select=affiliate_id,status,total_orders`,
        { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
      );
      if (affiliateRes.ok) {
        const affiliates = await affiliateRes.json();
        const found = Array.isArray(affiliates) ? affiliates[0] : null;
        if (found && found.status !== 'inactive') {
          affiliateRecord = found;
          affiliateId = found.affiliate_id;
        }
      }
    } catch (affiliateError) {
      console.error('[Checkout] Affiliate validation failed:', affiliateError.message);
    }
  }

  const orderPayload = {
    order_id: orderId,
    user_id: body.user_id || null,
    name,
    phone,
    phone2: body.phone2 || null,
    city: selectedCities.map((c) => c.city).join('، '),
    city_type: cityType,
    shipping_cost: shippingTotal,
    total_amount: totalAmount,
    original_total: originalTotal,
    coupon_code: appliedCoupon ? appliedCoupon.code : null,
    discount_amount: discountAmount,
    address,
    location_lat: location.lat || null,
    location_lng: location.lng || null,
    location_link: location.link || null,
    payment_type: paymentType,
    affiliate_id: affiliateId,
    status: 'new',
    created_at: now,
    updated_at: now
  };

  const orderSource = normalizeOrderSource(body.source);
  if (orderSource && sourceColumnSupported !== false) {
    orderPayload.source = orderSource;
  }

  const sbHeaders = {
    apikey: dbKey,
    Authorization: `Bearer ${dbKey}`,
    'Content-Type': 'application/json'
  };

  async function insertOrder(payload) {
    return fetch(`${SUPABASE_URL}/rest/v1/orders`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'return=representation' },
      body: JSON.stringify([payload])
    });
  }

  let orderRes = await insertOrder(orderPayload);
  if (!orderRes.ok) {
    const errorText = await orderRes.text().catch(() => '');
    let retried = false;

    // order_source_setup.sql may not have run: keep the order, lose only the tag.
    if (orderPayload.source && /source/.test(errorText)) {
      console.warn('[Checkout] orders.source is missing; run order_source_setup.sql. Saving the order without it.');
      sourceColumnSupported = false;
      const fallback = { ...orderPayload };
      delete fallback.source;
      orderRes = await insertOrder(fallback);
      retried = true;
    }

    // Older databases may not have the coupon columns yet.
    if (!orderRes.ok && /coupon_code|discount_amount|original_total|column/i.test(errorText)) {
      const fallback = { ...orderPayload };
      delete fallback.coupon_code;
      delete fallback.discount_amount;
      delete fallback.original_total;
      if (!orderRes.ok && retried) delete fallback.source;
      orderRes = await insertOrder(fallback);
      retried = true;
    }

    if (!orderRes.ok) {
      const finalText = await orderRes.text().catch(() => '');
      console.error('[Checkout] Order insert failed:', orderRes.status, finalText);
      return res.status(500).json({ error: 'Failed to create order' });
    }
  }

  const orderProducts = orderItems.map((item) => ({
    order_id: orderId,
    product_id: item.product_id,
    product_name: item.product_name,
    quantity: item.quantity,
    price: item.price,
    warehouse: item.warehouse,
    created_at: now
  }));

  try {
    const orderProductsRes = await fetch(`${SUPABASE_URL}/rest/v1/order_products`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'return=minimal' },
      body: JSON.stringify(orderProducts)
    });

    if (!orderProductsRes.ok) {
      const text = await orderProductsRes.text().catch(() => '');
      console.error('[Checkout] Order products insert failed:', orderProductsRes.status, text);
      // Roll back the order so we never leave an empty order behind.
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}`, {
        method: 'DELETE',
        headers: sbHeaders
      }).catch(() => {});
      return res.status(500).json({ error: 'Failed to create order items' });
    }
  } catch (e) {
    console.error('[Checkout] Order products insert error:', e.message);
    await fetch(`${SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
      headers: sbHeaders
    }).catch(() => {});
    return res.status(500).json({ error: 'Failed to create order items' });
  }

  // Commission records are created server-side from authoritative order items/prices.
  // The storefront page must never submit a commission amount or status.
  if (affiliateRecord && SERVICE_KEY) {
    try {
      let commissionSettings = { threshold: 100000, lowRate: 8, highRate: 6 };
      const settingsRes = await fetch(
        `${SUPABASE_URL}/rest/v1/admin_settings?key=in.(commission_threshold,commission_low_rate,commission_high_rate)&select=key,value`,
        { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
      );
      if (settingsRes.ok) {
        const settings = await settingsRes.json();
        for (const setting of Array.isArray(settings) ? settings : []) {
          const value = Number.parseInt(setting.value, 10);
          if (!Number.isFinite(value)) continue;
          if (setting.key === 'commission_threshold') commissionSettings.threshold = value;
          if (setting.key === 'commission_low_rate') commissionSettings.lowRate = value;
          if (setting.key === 'commission_high_rate') commissionSettings.highRate = value;
        }
      }

      let commission = 0;
      for (const item of orderItems) {
        const rate = item.price < commissionSettings.threshold ? commissionSettings.lowRate : commissionSettings.highRate;
        commission += Math.round(item.price * (rate / 100)) * item.quantity;
      }
      const commissionDetail = `Calculated by server (Threshold: ${commissionSettings.threshold}, Rates: ${commissionSettings.lowRate}%/${commissionSettings.highRate}%)`;
      const commissionRes = await fetch(`${SUPABASE_URL}/rest/v1/affiliate_orders`, {
        method: 'POST',
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify([{
          affiliate_id: affiliateId,
          order_id: orderId,
          commission,
          commission_rate: commissionDetail,
          status: 'pending',
          created_at: now,
          updated_at: now
        }])
      });
      if (commissionRes.ok) {
        await fetch(`${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(affiliateId)}`, {
          method: 'PATCH',
          headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ total_orders: (Number(affiliateRecord.total_orders) || 0) + 1, updated_at: now })
        });
      } else {
        console.error('[Checkout] Affiliate commission insert failed:', commissionRes.status, await commissionRes.text().catch(() => ''));
      }
    } catch (commissionError) {
      console.error('[Checkout] Affiliate commission processing failed:', commissionError.message);
    }
  }

  // Stock drops and the sold counter rises the moment the order is recorded.
  await Promise.allSettled(orderItems.map(async (item) => {
    const product = productMap.get(Number(item.product_id));
    if (!product) return;

    const payload = { updated_at: now };
    if (stockColumnSupported !== false && product.stock_qty !== null && product.stock_qty !== undefined) {
      const next = Math.max(0, Math.trunc(Number(product.stock_qty)) - item.quantity);
      payload.stock_qty = next;
      payload.is_out_of_stock = next === 0;
    }
    if (soldColumnSupported !== false) {
      payload.sold_count = Math.max(0, Math.trunc(Number(product.sold_count || 0))) + item.quantity;
    }
    if (Object.keys(payload).length === 1) return;

    try {
      let attemptPayload = { ...payload };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const patchRes = await fetch(
          `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(item.product_id)}`,
          {
            method: 'PATCH',
            headers: { ...sbHeaders, Prefer: 'return=minimal' },
            body: JSON.stringify(attemptPayload)
          }
        );
        if (patchRes.ok) return;

        const text = await patchRes.text().catch(() => '');
        const missing = ['stock_qty', 'sold_count'].filter((field) => field in attemptPayload && text.includes(field));
        if (missing.length === 0) {
          console.error('[Checkout] Product update failed:', item.product_id, patchRes.status, text);
          return;
        }
        missing.forEach((field) => {
          delete attemptPayload[field];
          if (field === 'stock_qty') {
            stockColumnSupported = false;
            delete attemptPayload.is_out_of_stock;
          }
          if (field === 'sold_count') soldColumnSupported = false;
        });
        if (Object.keys(attemptPayload).length === 1) return;
      }
    } catch (e) {
      console.error('[Checkout] Product update error:', item.product_id, e.message);
    }
  }));

  return res.status(200).json({
    success: true,
    order_id: orderId,
    ...quote
  });
}
