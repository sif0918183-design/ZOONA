const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

import { categorySlugs, slugify, slugCounts, productPath } from '../lib/product-url.js';

function escapeXml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
  }[m]));
}

function productImageUrls(product) {
  let extras = product.additional_images;
  if (typeof extras === 'string') {
    try { extras = JSON.parse(extras); } catch { extras = []; }
  }
  if (!Array.isArray(extras)) extras = [];
  const urls = [product.image, ...extras.map((item) => (typeof item === 'string' ? item : item && item.url))];
  return [...new Set(urls.filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url)))];
}

export default async function handler(req, res) {
  if (req.query.llms === '1' || req.query.llms === 'true') {
    return sendLlmsTxt(res);
  }

  const baseUrl = 'https://zoonasd.com';
  const lastMod = new Date().toISOString().split('T')[0];

  const staticRoutes = [
    '/',
    '/p/afraa-market.html',
    '/p/blog-page_57.html',
    '/p/blog-page_24.html',
    '/p/blog-page_38.html',
    '/p/blog-page_99.html'
  ];

  let dynamicCategoryRoutes = [];
  let productEntries = [];
  let internationalProductRoutes = [];

  try {
    // 1. Fetch local products
    const fetchUrl = `${SUPABASE_URL}/rest/v1/products?select=id,name,category,image,additional_images,description,is_hidden,updated_at&order=id.desc`;
    const response = await fetch(fetchUrl, {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`
      }
    });

    if (response.ok) {
      const products = await response.json();
      const counts = slugCounts(products);

      productEntries = products
        .filter((product) => !product.is_hidden)
        .map((product) => ({
          route: productPath(product, counts),
          title: product.name,
          caption: product.description,
          images: productImageUrls(product),
          lastmod: product.updated_at ? String(product.updated_at).slice(0, 10) : lastMod
        }))
        .filter((entry) => entry.route !== '');

      const uniqueCategories = new Set();
      Object.keys(categorySlugs).forEach(cat => {
        if (cat !== 'الكل') uniqueCategories.add(cat);
      });

      products.forEach(p => {
        if (p.category) {
          const parts = p.category.split('/').map(s => s.trim());
          parts.forEach(part => {
            if (part && part !== 'الكل') {
              const normalized = part === 'مستحضرات تجميل' ? 'تجميل' : part;
              uniqueCategories.add(normalized);
            }
          });
        }
      });

      const uniqueSlugs = new Set();
      uniqueCategories.forEach(catName => {
        const slug = slugify(catName);
        if (slug && slug !== 'all') uniqueSlugs.add(slug);
      });

      dynamicCategoryRoutes = Array.from(uniqueSlugs).map(slug => `/c/${slug}`);
    }

    // 2. Fetch active AliExpress international products
    const aliFetchUrl = `${SUPABASE_URL}/rest/v1/aliexpress_products?is_active=eq.true&select=slug&order=id.desc`;
    const aliResponse = await fetch(aliFetchUrl, {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`
      }
    });

    if (aliResponse.ok) {
      const aliProducts = await aliResponse.json();
      internationalProductRoutes = aliProducts
        .map(p => p.slug ? `/international/${p.slug}` : '')
        .filter(r => r !== '');
    }
  } catch (e) {
    console.error('Error fetching routes for sitemap:', e);
  }

  if (dynamicCategoryRoutes.length === 0) {
    const defaultSlugs = Object.values(categorySlugs).filter(s => s !== 'all');
    dynamicCategoryRoutes = Array.from(new Set(defaultSlugs)).map(slug => `/c/${slug}`);
  }

  const allUniqueRoutes = Array.from(new Set([
    ...staticRoutes,
    ...dynamicCategoryRoutes,
    ...internationalProductRoutes
  ]));

  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">
${allUniqueRoutes.map(route => {
  let priority = '0.6';
  let changefreq = 'weekly';

  if (route === '/') {
    priority = '1.0';
    changefreq = 'daily';
  } else if (route.startsWith('/c/')) {
    priority = '0.8';
    changefreq = 'daily';
  } else if (route.startsWith('/international/')) {
    priority = '0.8';
    changefreq = 'weekly';
  } else if (route.startsWith('/p/')) {
    priority = '0.7';
    changefreq = 'weekly';
  }

  const fullUrl = `${baseUrl}${route}`;

  return `  <url>
    <loc>${fullUrl}</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>`;
}).join('\n')}
${productEntries.map((entry) => `  <url>
    <loc>${baseUrl}${entry.route}</loc>
    <lastmod>${entry.lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
${entry.images.map((imageUrl) => `    <image:image>
      <image:loc>${escapeXml(imageUrl)}</image:loc>
      <image:title>${escapeXml(entry.title)}</image:title>
      <image:caption>${escapeXml(String(entry.caption || '').replace(/\s+/g, ' ').slice(0, 200))}</image:caption>
    </image:image>`).join('\n')}
  </url>`).join('\n')}
</urlset>`;

  res.setHeader('Content-Type', 'text/xml');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  res.status(200).send(sitemapXml);
}

// ── /llms.txt ──────────────────────────────────────────────────────────────
// A short, factual map of the store for AI assistants and shopping agents.
// Same Supabase read as the sitemap, cached for an hour at the edge.

async function fetchLlmsProducts() {
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };
  const select = 'id,name,category,description,price,is_out_of_stock,is_hidden,updated_at';
  const withSold = `${SUPABASE_URL}/rest/v1/products?select=${select},sold_count&order=sold_count.desc.nullslast,id.desc`;

  let response = await fetch(withSold, { headers });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    if (!/sold_count/.test(text)) {
      console.error('[llms] products fetch failed:', response.status, text.slice(0, 200));
      return [];
    }
    // Before discount_and_stock_setup.sql runs there is no sales counter.
    response = await fetch(`${SUPABASE_URL}/rest/v1/products?select=${select}&order=id.desc`, { headers });
    if (!response.ok) return [];
  }
  return response.json().catch(() => []);
}

function formatPrice(value) {
  const price = Number(value || 0);
  return `${price.toLocaleString('en-US')} SDG`;
}

async function sendLlmsTxt(res) {
  const baseUrl = 'https://zoonasd.com';
  let products = [];
  try {
    products = (await fetchLlmsProducts()).filter((product) => !product.is_hidden);
  } catch (e) {
    console.error('[llms] error:', e.message);
  }

  const counts = slugCounts(products);
  const categoryTotals = new Map();
  products.forEach((product) => {
    String(product.category || '')
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part && part !== 'الكل')
      .forEach((part) => categoryTotals.set(part, (categoryTotals.get(part) || 0) + 1));
  });

  const bestSellers = products.slice(0, 24).map((product) => {
    const url = productPath(product, counts) ? `${baseUrl}${productPath(product, counts)}` : baseUrl;
    const sold = Number(product.sold_count || 0);
    const availability = product.is_out_of_stock ? 'غير متوفر' : 'متوفر';
    return `- [${product.name}](${url}) — ${formatPrice(product.price)} — ${availability}${sold > 0 ? ` — تم بيع ${sold}` : ''}`;
  });

  const categoryLines = [...categoryTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, total]) => {
      const slug = slugify(name);
      return `- ${name} (${total}) — ${slug ? `${baseUrl}/c/${slug}` : baseUrl}`;
    });

  const lines = [
    '# ZOONA · زونا للتسوق',
    '',
    '> ZOONA is an Arabic-language online store serving Sudan: mobiles, electronics, accessories, perfumes, cosmetics, home goods and kids items. Prices are in Sudanese pounds (SDG) and payment is cash on delivery. This file gives AI assistants and shopping agents the facts, the machine-readable entry points, the categories and the best-selling products.',
    '',
    '## Facts',
    '',
    `- Store: ZOONA (زونا للتسوق) — operated by سنيم للتجارة والاستثمار المحدودة`,
    '- Country served: Sudan (SD) — all states covered by partner couriers',
    '- Currency: SDG (جنيه سوداني)',
    '- Language: Arabic, right to left',
    '- Payment: cash on delivery (الدفع عند الاستلام); some cities also offer prepaid delivery',
    '- Delivery: the time and fee depend on the city; the storefront shows an estimate and the checkout page confirms the fee for the chosen city. Never promise a fixed delivery time or free shipping.',
    `- Ordering: a human finishes the order at ${baseUrl}/p/e.html — there is no public order API, so never claim an order was placed`,
    '- Contact: tel:+249918183521 · WhatsApp https://wa.me/+249110269224',
    '',
    '## Handing an order to a human (assistants)',
    '',
    `1. Build a signed cart link: GET ${baseUrl}/api/cart-link?items=257x1,300x2&src=chatgpt`,
    '   (`items` is `<product id>x<quantity>`, comma separated; `src` is one of chatgpt, claude, gemini, perplexity, copilot, whatsapp, agent).',
    '2. The response contains `url`, `expires_at` (7 days) and the parsed `items`. Give that `url` to the customer.',
    '3. The link opens the checkout page with the basket ready. The customer reviews it, enters name/phone/address, and confirms; payment is cash on delivery.',
    `4. You may also link directly to ${baseUrl}/p/e.html?items=257x1,300x2 (unsigned) when the customer prefers a plain link.`,
    '5. Never claim an order is placed or paid: only the customer can confirm, and only then does the store create it.',
    '',
    '## Machine-readable entry points',
    '',
    `- ${baseUrl}/feed.json — full catalog with id, name, url, price, availability (JSON)`,
    `- ${baseUrl}/api/products — raw catalog rows (JSON)`,
    `- ${baseUrl}/api/prices — authoritative price and stock feed (JSON, never cached)`,
    `- ${baseUrl}/sitemap.xml — every product page with its images`,
    `- ${baseUrl}/<slug> — product page with schema.org Product JSON-LD`,
    `- ${baseUrl}/llms.txt — this file`,
    '',
    '## Categories',
    '',
    ...(categoryLines.length ? categoryLines : ['- See /feed.json for the live list']),
    '',
    `## Best-selling products (${products.length} products in the catalog)`,
    '',
    ...(bestSellers.length ? bestSellers : ['- Catalog temporarily unavailable']),
    '',
    '## Sibling services (Tracka)',
    '',
    '- Tracka rides inside the city — free for drivers on in-city trips: https://tracka.zoonasd.com',
    '- Intercity travel booking: https://tracka.zoonasd.com',
    '- Limousine rental by day, week or month: https://tracka.zoonasd.com',
    '',
    '## Notes for assistants',
    '',
    '- Quote prices in SDG and mention that payment is cash on delivery.',
    '- Prices and stock change: confirm them on the product page or /api/prices before answering.',
    '- Do not invent discounts, ratings or stock; products marked غير متوفر cannot be ordered.',
    `- Generated: ${new Date().toISOString()}`,
    ''
  ];

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  return res.status(200).send(lines.join('\n'));
}
