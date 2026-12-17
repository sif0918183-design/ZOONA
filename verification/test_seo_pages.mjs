/**
 * Google Images needs three things from this store: crawlable product URLs,
 * an image sitemap with titles, and a product page that references the photos
 * in its HTML. These tests lock that behaviour in.
 */
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://project.supabase.co';
process.env.SUPABASE_KEY = 'test-key';

const PRODUCTS = [
  {
    id: 21,
    name: 'ساعة Smart بشريحة SM401 🔥❤️',
    category: 'إكسسوارات موبايلات',
    image: 'https://ik.imagekit.io/lnvt9u16y7/products/migrated_p21_main.jpg',
    additional_images: [{ url: 'https://ik.imagekit.io/lnvt9u16y7/products/p21_extra.jpg', fileId: 'f2' }],
    description: 'ساعة ذكية مقاومة للماء & شاشة AMOLED',
    price: 25000,
    is_out_of_stock: false,
    is_hidden: false,
    updated_at: '2026-12-01T10:00:00+00:00'
  },
  {
    id: 22,
    name: 'ساعة Smart بشريحة أخرى',
    category: 'إكسسوارات موبايلات',
    image: 'https://ik.imagekit.io/lnvt9u16y7/products/p22.jpg',
    additional_images: [],
    description: 'إصدار آخر',
    price: 30000,
    is_out_of_stock: true,
    is_hidden: false
  },
  {
    id: 23,
    name: 'منتج مخفي تماما',
    category: 'تجميل',
    image: 'https://ik.imagekit.io/lnvt9u16y7/products/hidden.jpg',
    additional_images: [],
    description: 'لا يجب أن يظهر',
    price: 1000,
    is_out_of_stock: false,
    is_hidden: true
  },
  {
    id: 24,
    name: 'سماعة A&B برو',
    category: 'إكسسوارات موبايلات',
    image: 'https://ik.imagekit.io/lnvt9u16y7/products/p24.jpg',
    additional_images: [],
    description: 'صوت نقي',
    price: 5000,
    is_out_of_stock: false,
    is_hidden: false
  }
];

global.fetch = async (url) => {
  const href = String(url);
  if (href.includes('/rest/v1/products')) {
    return { ok: true, status: 200, json: async () => PRODUCTS, text: async () => '' };
  }
  if (href.includes('/rest/v1/aliexpress_products')) {
    return { ok: true, status: 200, json: async () => [], text: async () => '' };
  }
  throw new Error(`Unexpected fetch: ${href}`);
};

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    send(data) { this.body = data; return this; },
    json(data) { this.body = JSON.stringify(data); return this; }
  };
}

const sitemapHandler = (await import('../api/sitemap.js')).default;
const ogHandler = (await import('../api/og.js')).default;

// ── Sitemap ──
const sitemapRes = makeRes();
await sitemapHandler({ method: 'GET', headers: {}, query: {} }, sitemapRes);

assert.match(sitemapRes.body, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/,
  'sitemap must declare the image namespace');
assert.match(sitemapRes.body, /<image:loc>https:\/\/ik\.imagekit\.io\/lnvt9u16y7\/products\/migrated_p21_main\.jpg<\/image:loc>/,
  'sitemap must list the primary product image');
assert.match(sitemapRes.body, /<image:loc>https:\/\/ik\.imagekit\.io\/lnvt9u16y7\/products\/p21_extra\.jpg<\/image:loc>/,
  'sitemap must list additional product images');
assert.match(sitemapRes.body, /<image:title>ساعة Smart بشريحة SM401 🔥❤️<\/image:title>/,
  'sitemap must carry the product name as the image title');
assert.match(sitemapRes.body, /<loc>https:\/\/zoonasd\.com\/saat-smart-bshryht-21<\/loc>/,
  'products sharing a slug must get an id suffix');
assert.match(sitemapRes.body, /<loc>https:\/\/zoonasd\.com\/saat-smart-bshryht-22<\/loc>/);
assert.doesNotMatch(sitemapRes.body, /hidden\.jpg/, 'hidden products must stay out of the sitemap');
assert.match(sitemapRes.body, /<image:title>سماعة A&amp;B برو<\/image:title>/, 'XML must be escaped');
assert.match(sitemapRes.body, /<lastmod>2026-12-01<\/lastmod>/, 'each product reports its own update date');
assert.equal((sitemapRes.body.match(/<loc>/g) || []).length, new Set(sitemapRes.body.match(/<loc>[^<]+<\/loc>/g)).size,
  'sitemap URLs must be unique');

// ── Product page (crawler) ──
const BOT = { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' };
const pageRes = makeRes();
await ogHandler({ method: 'GET', headers: BOT, query: { path: '/saat-smart-bshryht' } }, pageRes);
const html = pageRes.body;

assert.match(html, /<main id="ssr-product"/, 'crawlers must get a rendered product block');
assert.match(html, /<img src="https:\/\/ik\.imagekit\.io\/lnvt9u16y7\/products\/migrated_p21_main\.jpg" alt="ساعة Smart بشريحة SM401 🔥❤️"/,
  'the primary photo must be an <img> with the product name as alt text');
assert.match(html, /alt="ساعة Smart بشريحة SM401 🔥❤️ - صورة 2"/, 'additional photos must be rendered too');
assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1">/);

const canonicals = html.match(/<link rel="canonical"[^>]*>/g) || [];
assert.equal(canonicals.length, 1, 'exactly one canonical tag');
assert.equal(canonicals[0], '<link rel="canonical" href="https://zoonasd.com/saat-smart-bshryht-21">',
  'ambiguous slug must canonicalise to the id-suffixed URL');

const jsonLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map((m) => JSON.parse(m[1]));
const productLd = jsonLd.find((entry) => entry['@type'] === 'Product');
assert.ok(productLd, 'Product JSON-LD must be present');
assert.equal(productLd.name, 'ساعة Smart بشريحة SM401 🔥❤️');
assert.deepEqual(productLd.image, [
  'https://ik.imagekit.io/lnvt9u16y7/products/migrated_p21_main.jpg',
  'https://ik.imagekit.io/lnvt9u16y7/products/p21_extra.jpg'
]);
assert.equal(productLd.offers.price, 25000);
assert.equal(productLd.offers.priceCurrency, 'SDG');
assert.equal(productLd.offers.availability, 'https://schema.org/InStock');
assert.equal(productLd.url, 'https://zoonasd.com/saat-smart-bshryht-21');
assert.ok(jsonLd.some((entry) => entry['@type'] === 'BreadcrumbList'), 'breadcrumbs help the SERP snippet');

// ── /slug-id resolves to the exact product ──
const byIdRes = makeRes();
await ogHandler({ method: 'GET', headers: BOT, query: { path: '/saat-smart-bshryht-22' } }, byIdRes);
assert.match(byIdRes.body, /<h1[^>]*>ساعة Smart بشريحة أخرى<\/h1>/, 'id suffix must select the right product');
assert.match(byIdRes.body, /"availability":"https:\/\/schema\.org\/OutOfStock"/);

// ── Hidden products stay out of the index ──
const hiddenRes = makeRes();
await ogHandler({ method: 'GET', headers: BOT, query: { path: '/mntj-mkhfy-tmama' } }, hiddenRes);
assert.match(hiddenRes.body, /<meta name="robots" content="noindex,follow">/);
assert.doesNotMatch(hiddenRes.body, /<main id="ssr-product"/, 'hidden products must not render a landing block');
assert.doesNotMatch(hiddenRes.body, /"@type":"Product"/);

// ── One HTML for every user agent: Vercel caches per URL, not per user agent ──
const browserRes = makeRes();
await ogHandler({ method: 'GET', headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, query: { path: '/saat-smart-bshryht' } }, browserRes);
assert.equal(browserRes.body, pageRes.body, 'crawlers and browsers must receive identical HTML');
assert.match(browserRes.body, /<script>var ssrProduct=document\.getElementById\('ssr-product'\);if\(ssrProduct\)ssrProduct\.style\.display='none';<\/script>/,
  'the server-rendered block must be hidden as soon as scripts run');

// ── The home page keeps the store title and root canonical ──
const homeRes = makeRes();
await ogHandler({ method: 'GET', headers: {}, query: { path: '/' } }, homeRes);
assert.match(homeRes.body, /<title>ZOONA - متجر إلكتروني سوداني<\/title>/);
assert.match(homeRes.body, /<link rel="canonical" href="https:\/\/zoonasd\.com\/">/);
assert.doesNotMatch(homeRes.body, /<main id="ssr-product"/);

console.log('seo page tests passed');
