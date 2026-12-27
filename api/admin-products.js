/**
 * Vercel API: /api/admin-products
 * يقوم بالعمليات على المنتجات (CRUD) في Supabase مع إخفاء المفاتيح عن المتصفح.
 */
import { collectImageRefs, deleteImageKitFile } from '../lib/imagekit.js';
import { parsePriceList } from '../lib/price-text.js';
import { matchPricesWithGroq } from '../lib/groq-prices.js';

const MAX_PRODUCT_IMAGES = 8;

function sanitizeImageUrl(value) {
  if (value === undefined || value === null) return null;
  const url = String(value).trim();
  if (!url) return null;
  if (url.startsWith('/')) return url.slice(0, 2000);
  if (/^https?:\/\//i.test(url)) return url.slice(0, 2000);
  return null;
}

function sanitizeFileId(value) {
  if (value === undefined || value === null) return null;
  const id = String(value).trim();
  return id ? id.slice(0, 200) : null;
}

function normalizeAdditionalImages(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];

  const result = [];
  const seen = new Set();
  for (const item of list) {
    const url = sanitizeImageUrl(typeof item === 'string' ? item : item && item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    result.push({
      url,
      fileId: sanitizeFileId(typeof item === 'object' && item ? item.fileId : null)
    });
    if (result.length >= MAX_PRODUCT_IMAGES) break;
  }
  return result;
}

function sanitizeImageFields(bodyData) {
  if (!bodyData || typeof bodyData !== 'object') return bodyData;

  if (bodyData.image !== undefined) {
    bodyData.image = sanitizeImageUrl(bodyData.image);
  }
  if (bodyData.image_file_id !== undefined) {
    bodyData.image_file_id = sanitizeFileId(bodyData.image_file_id);
  }
  if (bodyData.additional_images !== undefined) {
    bodyData.additional_images = normalizeAdditionalImages(bodyData.additional_images);
  }

  if (Array.isArray(bodyData.additional_images)) {
    const primary = bodyData.image ? sanitizeImageUrl(bodyData.image) : null;
    const maxExtras = primary ? MAX_PRODUCT_IMAGES - 1 : MAX_PRODUCT_IMAGES;
    bodyData.additional_images = bodyData.additional_images
      .filter((item) => item.url !== primary)
      .slice(0, maxExtras);
  }

  return bodyData;
}

const MIN_DISCOUNT_PERCENT = 1;
const MAX_DISCOUNT_PERCENT = 94;

function coerceStockQty(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.trunc(parsed));
}

function oldPriceForPercent(price, percent) {
  const base = Number(price);
  if (!Number.isFinite(base) || base <= 0) return null;
  return Math.ceil(base / (1 - percent / 100));
}

// The selling price never moves: a percentage only sets the struck-through price.
function applyDiscountRules(bodyData, knownPrice) {
  if (!bodyData || typeof bodyData !== 'object' || !('discount' in bodyData)) return;

  const raw = bodyData.discount;
  const percent = raw === null || raw === undefined || raw === '' ? null : Number(raw);

  if (percent === null || !Number.isFinite(percent) || percent <= 0) {
    bodyData.discount = null;
    if (!('old_price' in bodyData) || bodyData.old_price === null || bodyData.old_price === '') {
      bodyData.old_price = null;
    }
    return;
  }

  const clamped = Math.min(MAX_DISCOUNT_PERCENT, Math.max(MIN_DISCOUNT_PERCENT, Math.round(percent)));
  bodyData.discount = clamped;

  const price = Number(bodyData.price !== undefined && bodyData.price !== null ? bodyData.price : knownPrice);
  if (Number.isFinite(price) && price > 0) {
    bodyData.old_price = oldPriceForPercent(price, clamped);
  }
}

// Manual sales counter: a non-negative integer, or null to clear it.
function applySoldRules(bodyData) {
  if (!bodyData || typeof bodyData !== 'object' || !('sold_count' in bodyData)) return;
  bodyData.sold_count = coerceStockQty(bodyData.sold_count) === null
    ? 0
    : coerceStockQty(bodyData.sold_count);
}

// A tracked quantity decides availability; zero means sold out.
function applyStockRules(bodyData) {
  if (!bodyData || typeof bodyData !== 'object' || !('stock_qty' in bodyData)) return;
  const stock = coerceStockQty(bodyData.stock_qty);
  bodyData.stock_qty = stock;
  if (stock !== null) bodyData.is_out_of_stock = stock <= 0;
}

async function fetchProductImages(baseUrl, id, dbKey) {
  const baseFields = 'image,image_file_id,additional_images,price';
  const headers = { apikey: dbKey, Authorization: `Bearer ${dbKey}` };
  let fields = ['stock_qty', 'sold_count'];
  let response = await fetch(`${baseUrl}?id=eq.${encodeURIComponent(id)}&select=${[baseFields, ...fields].join(',')}`, { headers });
  while (!response.ok && fields.length > 0) {
    // Before discount_and_stock_setup.sql runs, read the product without those columns.
    const text = await response.text().catch(() => '');
    const missing = fields.filter((field) => text.includes(field));
    if (missing.length === 0) return null;
    fields = fields.filter((field) => !missing.includes(field));
    response = await fetch(`${baseUrl}?id=eq.${encodeURIComponent(id)}&select=${[baseFields, ...fields].join(',')}`, { headers });
  }
  if (!response.ok) return null;
  const rows = await response.json();
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

function removedImageRefs(oldProduct, newBody) {
  if (!oldProduct) return [];
  const oldRefs = collectImageRefs(oldProduct);
  if (!newBody || typeof newBody !== 'object') return [];

  const newRefs = collectImageRefs({
    image: newBody.image !== undefined ? newBody.image : oldProduct.image,
    image_file_id: newBody.image_file_id !== undefined ? newBody.image_file_id : oldProduct.image_file_id,
    additional_images: newBody.additional_images !== undefined ? newBody.additional_images : oldProduct.additional_images
  });

  const newUrls = new Set(newRefs.map((ref) => ref.url));
  const newIds = new Set(newRefs.map((ref) => ref.fileId).filter(Boolean));
  return oldRefs.filter((ref) => !newUrls.has(ref.url) && !(ref.fileId && newIds.has(ref.fileId)));
}

async function deleteImageRefs(refs) {
  if (!refs || refs.length === 0) return;
  await Promise.allSettled(refs.map((ref) => deleteImageKitFile(ref)));
}

export default async function handler(req, res) {
  // 1. التحقق من النطاق
  const origin = req.headers.origin || req.headers.referer || '';
  const allowedOrigins = [
    'https://zoona-git-security-products-write-lockdown-sifians-projects.vercel.app',
    'https://zoona-git-security-customer-data-exposure-sifians-projects.vercel.app',
    'https://zoona-git-feature-promo-messages-system-sifians-projects.vercel.app',
    "https://zoona-git-feature-discount-coupons-8518-ef7de1-sifians-projects.vercel.app",
    "https://zoona-git-jules-2721342884738575238-5a4705ea-sifians-projects.vercel.app",
    "https://zoona-git-jules-7250375803931180038-595003bf-sifians-projects.vercel.app",
    'https://zoona-git-remove-all-ads-17040014475127364802-sifians-projects.vercel.app',
    'https://zoona-git-jules-13000984564981705862-1b0a7b19-sifians-projects.vercel.app',
    'https://zoona-git-update-product-modal-ads-9928-3ee806-sifians-projects.vercel.app',
    'https://zoona-git-jules-imagekit-upload-integra-013f82-sifians-projects.vercel.app',
    'https://zoona-git-jules-5953511004896205445-8c60e538-sifians-projects.vercel.app',
    'https://zoona-git-feature-admin-bulk-updater-14-87744e-sifians-projects.vercel.app',
    'https://zoonasd.com',
    'https://www.zoonasd.com',
    'zoonasd.com',
    'https://zoona-git-secure-supabase-keys-77307646-147e2c-sifians-projects.vercel.app',
    'https://zoona-git-indicate-out-of-stock-markete-081854-sifians-projects.vercel.app',
    'https://zoona-git-fix-affiliate-registration-er-d6e282-sifians-projects.vercel.app',
    'https://zoona-git-unique-affiliate-id-generatio-561ea2-sifians-projects.vercel.app',
    'https://zoona-git-tier-commission-and-ui-improv-d14974-sifians-projects.vercel.app',
    'https://zoona-git-login-synchronization-and-secu-5e5d31-sifians-projects.vercel.app',
    'https://zoona-git-secure-tiered-commission-v2-d1be82-sifians-projects.vercel.app',
    'https://zoona-git-fix-admin-login-and-rls-v3-203597-sifians-projects.vercel.app',
    'https://zoona-git-add-marketer-guide-modal-3611-3e20ab-sifians-projects.vercel.app',
    'https://zoona-git-feature-add-fitness-category-1f2a90-sifians-projects.vercel.app',
    'https://zoona-git-feat-add-perfumes-category-11-43fd62-sifians-projects.vercel.app',
    'https://zoona-git-feat-turnstile-and-whatsapp-g-bd6ebc-sifians-projects.vercel.app',
    'https://zoona-git-update-bulk-price-matching-17-2d9de5-sifians-projects.vercel.app',
    'https://zoona-git-fix-home-ads-display-96408452-b26732-sifians-projects.vercel.app',
    'https://zoona-git-fix-bulk-warehouse-note-updat-add481-sifians-projects.vercel.app',
    'https://zoona-git-feat-add-product-hide-option-3ddb43-sifians-projects.vercel.app'
  ];
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));
  
  if (!isAllowed && origin) {
    return res.status(403).json({ error: 'Access denied. Invalid origin.' });
  }

  // 2. CORS Headers
  const currentOrigin = req.headers.origin;
  if (currentOrigin && allowedOrigins.some(allowed => currentOrigin === allowed || currentOrigin.startsWith(allowed + "/"))) {
    res.setHeader('Access-Control-Allow-Origin', currentOrigin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://zoonasd.com');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Date, X-Api-Version');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 3. جلب متغيرات البيئة
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // 4. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  if (isWriteOp) {
    // Product writes must never fall back to the browser anon key after the
    // database migration revokes direct browser-role DML privileges.
    if (!SERVICE_KEY) {
      console.error('[Admin-Products] SUPABASE_SERVICE_ROLE_KEY is required for product writes.');
      return res.status(503).json({ error: 'خدمة إدارة المنتجات غير مهيأة بأمان؛ يرجى التواصل مع الدعم' });
    }

    let adminPassword = req.query.adminPassword;

    // Try to get password from body if not in query
    if (!adminPassword && req.body) {
      try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        adminPassword = body.adminPassword;
      } catch (e) {}
    }

    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password required for this operation' });
    }

    // Hash provided password to compare with DB
    const crypto = await import('crypto');
    const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

    // Verify hashed password against DB using Service Role Key
    const key = SERVICE_KEY;
    const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
    const authResponse = await fetch(authUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!authResponse.ok) {
        console.error('[Admin-Products] Auth Fetch Failed:', authResponse.status);
        return res.status(500).json({ error: 'Internal Auth Error' });
    }

    const authData = await authResponse.json();

    if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
      console.error('[Admin-Products] Unauthorized access attempt.');
      return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
    }
  }

  try {
    const { id } = req.query;
    const baseUrl = `${SUPABASE_URL}/rest/v1/products`;

    const action = String((req.query && req.query.action) || '').trim();

    // 5. Parse a pasted price list. Groq reads free-form Arabic text; the
    // deterministic parser covers the `name👉price` format and any Groq outage.
    if (req.method === 'POST' && action === 'parse-prices') {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const text = String(payload.text || '').slice(0, 20000).trim();
      const products = (Array.isArray(payload.products) ? payload.products : [])
        .slice(0, 300)
        .map((product) => ({
          id: Number(product && product.id),
          name: String((product && product.name) || '').slice(0, 300),
          price: Number(product && product.price) || 0
        }))
        .filter((product) => Number.isFinite(product.id) && product.name);

      if (!text || products.length === 0) {
        return res.status(400).json({ error: 'EMPTY_INPUT' });
      }

      const local = parsePriceList(text, products);
      let matches = local.matches;
      let engine = 'local';
      let model = null;

      if (process.env.GROQ_API_KEY) {
        try {
          const groq = await matchPricesWithGroq({
            text,
            products,
            apiKey: process.env.GROQ_API_KEY
          });
          model = groq.model;
          if (groq.matches.length > 0) {
            const covered = new Set(groq.matches.map((match) => match.id));
            matches = [...groq.matches, ...local.matches.filter((match) => !covered.has(match.id))];
            engine = 'groq';
          } else {
            console.warn(`[Admin-Products] Groq (${groq.model}) returned no matches; using the local parser.`);
          }
        } catch (error) {
          console.error('[Admin-Products] Groq price parsing failed:', error.message);
        }
      }

      return res.status(200).json({
        engine,
        model,
        matches,
        unmatched: local.unmatched.slice(0, 200),
        total_products: products.length
      });
    }

    // 6. Bulk warehouse actions (one RPC call instead of hundreds of row updates)
    const bulkActions = ['bulk_discount', 'bulk_stock', 'bulk_clear_discount'];
    if (req.method === 'POST' && bulkActions.includes(action)) {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const warehouse = payload.warehouse ? String(payload.warehouse).trim() : null;
      const rpcKey = SERVICE_KEY;

      const callRpc = async (fn, args) => {
        const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
          method: 'POST',
          headers: { apikey: rpcKey, Authorization: `Bearer ${rpcKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(args)
        });
        const text = await rpcRes.text().catch(() => '');
        if (!rpcRes.ok) {
          console.error('[Admin-Products] RPC failed:', fn, rpcRes.status, text);
          if (/PGRST202|does not exist|Could not find the function/i.test(text)) {
            const missing = new Error('MIGRATION_REQUIRED');
            missing.code = 'MIGRATION_REQUIRED';
            throw missing;
          }
          throw new Error(`RPC ${fn} failed: ${rpcRes.status}`);
        }
        const updated = Number(text);
        return Number.isFinite(updated) ? updated : 0;
      };

      try {
        if (action === 'bulk_discount') {
          const percent = Number(payload.percent);
          if (!Number.isFinite(percent) || percent < MIN_DISCOUNT_PERCENT || percent > MAX_DISCOUNT_PERCENT) {
            return res.status(400).json({ error: `نسبة الخصم يجب أن تكون بين ${MIN_DISCOUNT_PERCENT} و ${MAX_DISCOUNT_PERCENT}` });
          }
          const updated = await callRpc('apply_warehouse_discount', { p_percent: percent, p_warehouse: warehouse });
          console.info('[Admin-Products] bulk discount:', percent, warehouse || 'all', '->', updated);
          return res.status(200).json({ success: true, updated, percent: Math.round(percent), warehouse });
        }

        if (action === 'bulk_clear_discount') {
          const updated = await callRpc('clear_warehouse_discount', { p_warehouse: warehouse });
          console.info('[Admin-Products] cleared discount:', warehouse || 'all', '->', updated);
          return res.status(200).json({ success: true, updated, warehouse });
        }

        const stock = coerceStockQty(payload.stock_qty);
        if (stock === null) {
          return res.status(400).json({ error: 'أدخل كمية صحيحة (0 أو أكثر)' });
        }
        const updated = await callRpc('apply_warehouse_stock', { p_qty: stock, p_warehouse: warehouse });
        console.info('[Admin-Products] bulk stock:', stock, warehouse || 'all', '->', updated);
        return res.status(200).json({ success: true, updated, stock_qty: stock, warehouse });
      } catch (bulkError) {
        if (bulkError.code === 'MIGRATION_REQUIRED') {
          return res.status(400).json({
            error: 'هذه الميزة تحتاج تنفيذ ملف discount_and_stock_setup.sql في محرر SQL في Supabase أولًا',
            code: 'MIGRATION_REQUIRED'
          });
        }
        return res.status(500).json({ error: 'تعذّر تنفيذ العملية', details: bulkError.message });
      }
    }

    const dbKey = isWriteOp ? SERVICE_KEY : (SERVICE_KEY || SUPABASE_KEY);
    let fetchUrl = '';
    let fetchOptions = {
      method: req.method,
      headers: {
        'apikey': dbKey,
        'Authorization': `Bearer ${dbKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.method === 'POST' ? 'return=representation' : 'return=minimal'
      }
    };

    let bodyData = null;
    let oldProduct = null;

    if (req.method === 'GET') {
      fetchUrl = id
        ? `${baseUrl}?id=eq.${encodeURIComponent(id)}&select=*`
        : `${baseUrl}?select=*&order=id.desc`;
    }
    else if (req.method === 'POST') {
      fetchUrl = baseUrl;
      bodyData = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (bodyData && typeof bodyData === 'object') {
        delete bodyData.adminPassword;
        delete bodyData.action;
        sanitizeImageFields(bodyData);
        applyStockRules(bodyData);
        applySoldRules(bodyData);
        applyDiscountRules(bodyData, null);
      }
      fetchOptions.body = JSON.stringify(bodyData);
    }
    else if (req.method === 'PATCH') {
      if (!id) return res.status(400).json({ error: 'Product ID is required' });
      fetchUrl = `${baseUrl}?id=eq.${encodeURIComponent(id)}`;
      oldProduct = await fetchProductImages(baseUrl, id, dbKey);
      bodyData = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (bodyData && typeof bodyData === 'object') {
        delete bodyData.adminPassword;
        delete bodyData.action;
        sanitizeImageFields(bodyData);
        applyStockRules(bodyData);
        applySoldRules(bodyData);
        applyDiscountRules(bodyData, oldProduct ? oldProduct.price : null);
      }
      fetchOptions.body = JSON.stringify({ ...bodyData, updated_at: new Date().toISOString() });
    }
    else if (req.method === 'DELETE') {
      if (!id) return res.status(400).json({ error: 'Product ID is required' });
      fetchUrl = `${baseUrl}?id=eq.${encodeURIComponent(id)}`;
      oldProduct = await fetchProductImages(baseUrl, id, dbKey);
    }

    let response = await fetch(fetchUrl, fetchOptions);
    if (!response.ok) {
      let errorText = await response.text();
      if (fetchOptions.body) {
        // The stock and sales columns arrive with discount_and_stock_setup.sql;
        // saving the rest of the product still works without them.
        const retryBody = JSON.parse(fetchOptions.body);
        const missing = ['stock_qty', 'sold_count'].filter(
          (field) => field in retryBody && errorText.includes(field)
        );
        if (missing.length > 0) {
          missing.forEach((field) => delete retryBody[field]);
          console.warn(`[Admin-Products] Missing column(s) ${missing.join(', ')}; saved without them. Run discount_and_stock_setup.sql.`);
          response = await fetch(fetchUrl, { ...fetchOptions, body: JSON.stringify(retryBody) });
          errorText = response.ok ? '' : await response.text();
        }
      }
      if (!response.ok) {
        console.error(`[Admin-Products] Supabase ${req.method} failed:`, response.status, errorText);
        throw new Error(`Supabase error: ${response.status} - ${errorText}`);
      }
    }

    // Delete images that are no longer attached to the product (best effort).
    const removed = req.method === 'DELETE'
      ? collectImageRefs(oldProduct || {})
      : removedImageRefs(oldProduct, bodyData);
    if (removed.length > 0) {
      await deleteImageRefs(removed);
    }

    if (response.status === 204) return res.status(204).end();

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      const result = await response.json();
      return res.status(200).json(req.method === 'DELETE' ? { success: true } : result);
    } else {
      const text = await response.text();
      return res.status(200).send(text);
    }
  } catch (error) {
    return res.status(500).json({ error: 'Failed to process request', details: error.message });
  }
}
