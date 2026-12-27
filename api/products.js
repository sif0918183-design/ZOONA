/**
 * Vercel API: /api/products
 * يقوم بجلب المنتجات من Supabase وإخفاء المفاتيح عن المتصفح.
 */

import { slugCounts, productPath } from '../lib/product-url.js';

// التحقق من النطاق المسموح
// The stock column ships with discount_and_stock_setup.sql. Until that runs on
// the project, the feed must keep serving prices instead of failing outright.
let stockColumnSupported = null;

const FEED_BASE_URL = 'https://zoonasd.com';
const FEED_FIELDS = 'id,name,category,description,price,old_price,discount,is_out_of_stock,is_hidden,image,additional_images,updated_at';

// A compact, agent-friendly view of one catalog row: absolute URL, price in SDG,
// plain availability string and a short description.
function toFeedProduct(product, counts) {
  const route = productPath(product, counts);
  const sold = Number(product.sold_count || 0);
  const stock = product.stock_qty === null || product.stock_qty === undefined ? null : Number(product.stock_qty);
  const available = !product.is_out_of_stock && (stock === null || stock > 0);

  return {
    id: product.id,
    name: product.name,
    url: route ? `${FEED_BASE_URL}${route}` : FEED_BASE_URL,
    price: Number(product.price || 0),
    old_price: product.old_price ? Number(product.old_price) : null,
    discount_percent: product.discount ? Number(product.discount) : null,
    currency: 'SDG',
    availability: available ? 'in_stock' : 'out_of_stock',
    stock_qty: stock,
    sold_count: sold,
    category: product.category || null,
    description: product.description ? String(product.description).replace(/\s+/g, ' ').slice(0, 300) : null,
    image: product.image || null,
    images: Array.isArray(product.additional_images)
      ? product.additional_images.map((item) => (typeof item === 'string' ? item : item && item.url)).filter(Boolean)
      : [],
    updated_at: product.updated_at || null
  };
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

  // 2. التحقق من طريقة الطلب (GET فقط، مع HEAD لبعض برامج الزحف والوكلاء)
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const pricesMode = req.query.prices === '1' || req.query.prices === 'true';
  const feedMode = req.query.feed === '1' || req.query.feed === 'true';

  // 2. جلب متغيرات البيئة
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing. SUPABASE_URL:', !!SUPABASE_URL, 'SUPABASE_KEY:', !!SUPABASE_KEY);
    return res.status(500).json({ 
      error: 'Server configuration error',
      details: 'Please set SUPABASE_URL and SUPABASE_KEY environment variables in Vercel project settings.'
    });
  }

  // 3. إعداد رؤوس CORS للنطاقات المسموحة فقط
  const allowedOriginsList = [
    'https://zoona-git-security-products-write-lockdown-sifians-projects.vercel.app',
    'https://zoona-git-security-customer-data-exposure-sifians-projects.vercel.app',
    'https://zoona-git-feature-promo-messages-system-sifians-projects.vercel.app',
    "https://zoona-git-jules-2721342884738575238-5a4705ea-sifians-projects.vercel.app",
    'https://zoona-git-remove-all-ads-17040014475127364802-sifians-projects.vercel.app',
    'https://zoona-git-update-product-modal-ads-9928-3ee806-sifians-projects.vercel.app',
    'https://zoona-git-jules-imagekit-upload-integra-013f82-sifians-projects.vercel.app',
    'https://zoona-git-jules-5953511004896205445-8c60e538-sifians-projects.vercel.app',
    'https://zoonasd.com',
    'https://www.zoonasd.com',
    'zoonasd.com',
    'https://zoona-git-secure-supabase-keys-77307646-147e2c-sifians-projects.vercel.app',
    'https://zoona-git-indicate-out-of-stock-markete-081854-sifians-projects.vercel.app',
    'https://zoona-git-fix-affiliate-registration-er-d6e282-sifians-projects.vercel.app',
    'https://zoona-git-unique-affiliate-id-generatio-561ea2-sifians-projects.vercel.app',
    'https://zoona-git-tier-commission-and-ui-improv-d14974-sifians-projects.vercel.app',
    'https://zoona-git-add-marketer-guide-modal-3611-3e20ab-sifians-projects.vercel.app',
    'https://zoona-git-feature-add-fitness-category-1f2a90-sifians-projects.vercel.app',
    'https://zoona-git-feat-add-perfumes-category-11-43fd62-sifians-projects.vercel.app',
    'https://zoona-git-feat-turnstile-and-whatsapp-g-bd6ebc-sifians-projects.vercel.app',
    'https://zoona-git-update-bulk-price-matching-17-2d9de5-sifians-projects.vercel.app',
    'https://zoona-git-fix-home-ads-display-96408452-b26732-sifians-projects.vercel.app',
    'https://zoona-git-fix-bulk-warehouse-note-updat-add481-sifians-projects.vercel.app',
    'https://zoona-git-feat-add-product-hide-option-3ddb43-sifians-projects.vercel.app'
  ];
  const currentOrigin = req.headers.origin;
  
  if (currentOrigin && allowedOriginsList.includes(currentOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', currentOrigin);
  } else if (!currentOrigin) {
    res.setHeader('Access-Control-Allow-Origin', 'https://zoonasd.com');
  } else {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  // التعامل مع طلب OPTIONS (Preflight)
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    const { id, ids } = req.query;
    const includeStock = stockColumnSupported !== false;
    const selectFields = pricesMode
      ? `id,price,old_price,discount,is_out_of_stock${includeStock ? ',stock_qty' : ''},updated_at`
      : feedMode
        ? `${FEED_FIELDS}${includeStock ? ',stock_qty,sold_count' : ''}`
        : '*';
    let fetchUrl = '';

    // 4. بناء الرابط بناءً على وجود معرف المنتج (ID) أو قائمة معرفات
    if (ids) {
      const idList = String(ids).split(',').map(v => v.trim()).filter(v => /^\d+$/.test(v)).slice(0, 200);
      if (idList.length === 0) {
        return res.status(400).json({ error: 'Invalid ids parameter' });
      }
      fetchUrl = `${SUPABASE_URL}/rest/v1/products?id=in.(${idList.join(',')})&select=${selectFields}&order=id.desc`;
    } else if (id) {
      // جلب منتج واحد محدد
      fetchUrl = `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(id)}&select=${selectFields}`;
    } else {
      // جلب جميع المنتجات مرتبة تنازلياً حسب ID
      fetchUrl = `${SUPABASE_URL}/rest/v1/products?select=${selectFields}&order=id.desc`;
    }

    // 5. طلب البيانات من Supabase
    const dbHeaders = {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json'
    };

    let response = await fetch(fetchUrl, { method: 'GET', headers: dbHeaders });
    if (!response.ok && includeStock) {
      const errorText = await response.text();
      if (!/stock_qty|sold_count/.test(errorText)) {
        throw new Error(`Supabase API error: ${response.status} - ${errorText}`);
      }
      console.warn('[Products] products.stock_qty/sold_count are missing; run discount_and_stock_setup.sql. Serving without them.');
      stockColumnSupported = false;
      response = await fetch(fetchUrl.replace(',stock_qty,sold_count', '').replace(',stock_qty', ''), { method: 'GET', headers: dbHeaders });
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Supabase API error: ${response.status} - ${errorText}`);
    }

    const data = await response.json();

    // 6. إعداد التخزين المؤقت (Cache-Control)
    // s-maxage=60: يتم التخزين في الـ CDN لمدة دقيقة واحدة
    // stale-while-revalidate: يسمح بتقديم نسخة قديمة بينما يتم تحديثها في الخلفية
    if (pricesMode) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (feedMode) {
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=1800');
    } else {
      res.setHeader('Vary', 'Origin');
      res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    }

    // 7. إرجاع النتيجة
    if (feedMode) {
      // Hidden products stay out of the public feed, same as the sitemap.
      const rows = (Array.isArray(data) ? data : [data]).filter((row) => !row.is_hidden);
      const counts = slugCounts(rows);
      return res.status(200).json({
        store: {
          name: 'ZOONA',
          url: `${FEED_BASE_URL}/`,
          country: 'SD',
          currency: 'SDG',
          language: 'ar',
          delivery: 'حسب المدينة — يُحدَّد وقت ورسوم التوصيل في صفحة الدفع',
          payment: ['cash_on_delivery'],
          contact: { phone: '+249918183521', whatsapp: 'https://wa.me/+249110269224' },
          assistant_overview: `${FEED_BASE_URL}/llms.txt`
        },
        generated_at: new Date().toISOString(),
        count: rows.length,
        products: rows.map((row) => toFeedProduct(row, counts))
      });
    }

    // إذا كان الطلب بـ ID، نعيد الكائن الأول من المصفوفة (أو null إذا لم يوجد)
    if (id) {
      return res.status(200).json(data.length > 0 ? data[0] : null);
    }

    return res.status(200).json(data);

  } catch (error) {
    console.error(`Error fetching ${pricesMode ? 'prices' : 'products'}:`, error.message);
    return res.status(500).json({ error: `Failed to fetch ${pricesMode ? 'prices' : 'products'} from database` });
  }
}
