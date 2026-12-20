import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';

const PRODUCTS = [
  {
    id: 21,
    name: 'ساعة Smart بشريحة SM401 🔥❤️',
    category: 'إكسسوارات موبايلات',
    image: 'https://ik.imagekit.io/x/p21.jpg',
    additional_images: [{ url: 'https://ik.imagekit.io/x/p21b.jpg', fileId: 'f2' }],
    description: 'ساعة ذكية بشريحة اتصال وبطارية تدوم يومين',
    price: 245000,
    old_price: 260000,
    discount: 6,
    is_out_of_stock: false,
    is_hidden: false,
    stock_qty: 0,
    sold_count: 139,
    updated_at: '2026-12-01T10:00:00+00:00'
  },
  {
    id: 22,
    name: 'ساعة Smart بشريحة SM401 🔥❤️',
    category: 'إكسسوارات موبايلات',
    image: 'https://ik.imagekit.io/x/p22.jpg',
    additional_images: [],
    description: 'نسخة أخرى',
    price: 250000,
    is_out_of_stock: false,
    is_hidden: false,
    stock_qty: 7,
    sold_count: 12,
    updated_at: '2026-12-02T10:00:00+00:00'
  },
  {
    id: 23,
    name: 'منتج مخفي',
    category: 'تجميل',
    image: 'https://ik.imagekit.io/x/hidden.jpg',
    additional_images: [],
    description: 'لا يجب أن يظهر',
    price: 1000,
    is_out_of_stock: false,
    is_hidden: true,
    stock_qty: 3,
    sold_count: 0,
    updated_at: '2026-12-03T10:00:00+00:00'
  },
  {
    id: 24,
    name: 'سماعة A&B برو',
    category: 'إكسسوارات موبايلات / موبايلات',
    image: 'https://ik.imagekit.io/x/p24.jpg',
    additional_images: [],
    description: 'صوت نقي',
    price: 5000,
    is_out_of_stock: true,
    is_hidden: false,
    stock_qty: 0,
    sold_count: 3,
    updated_at: '2026-12-04T10:00:00+00:00'
  }
];

let lastProductsUrl = '';
global.fetch = async (url) => {
  const href = String(url);
  if (href.includes('/rest/v1/products')) {
    lastProductsUrl = href;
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
    json(data) { this.body = data; return this; }
  };
}

const { default: sitemapHandler } = await import(pathToFileURL(join(process.cwd(), 'api/sitemap.js')).href);
const { default: productsHandler } = await import(pathToFileURL(join(process.cwd(), 'api/products.js')).href);
const { default: ogHandler } = await import(pathToFileURL(join(process.cwd(), 'api/og.js')).href);

// ── 1. robots.txt welcomes AI crawlers and hides only private screens ──
const robots = readFileSync('robots.txt', 'utf8');
['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'PerplexityBot', 'Google-Extended',
  'Applebot-Extended', 'CCBot', 'meta-externalagent'].forEach((bot) => {
  assert.match(robots, new RegExp(`User-agent: ${bot}\\nAllow: /`), `${bot} must be allowed explicitly`);
});
assert.match(robots, /User-agent: \*\nAllow: \//, 'the default rule must allow crawling');
assert.match(robots, /Disallow: \/p\/admin-productsm\.html/);
assert.match(robots, /Disallow: \/p\/admin-controlm\.html/);
assert.match(robots, /Disallow: \/p\/e\.html/, 'checkout must stay out of the index');
assert.match(robots, /Sitemap: https:\/\/zoonasd\.com\/sitemap\.xml/);
assert.doesNotMatch(robots, /Disallow: \/\s*$/m, 'the catalog itself must never be blocked');

// ── 2. /llms.txt ──
const llmsRes = makeRes();
await sitemapHandler({ method: 'GET', query: { llms: '1' }, headers: {} }, llmsRes);
const llms = llmsRes.body;
assert.equal(llmsRes.statusCode, 200);
assert.match(llmsRes.headers['content-type'], /text\/plain; charset=utf-8/);
assert.match(llmsRes.headers['cache-control'], /s-maxage=3600/, 'llms.txt must be cached to protect Supabase');
assert.match(llms, /^# ZOONA/, 'starts with the store title');
assert.match(llms, /## Facts/);
assert.match(llms, /Currency: SDG/);
assert.match(llms, /cash on delivery/);
assert.match(llms, /Never promise a fixed delivery time/, 'agents must not promise a delivery window');
assert.doesNotMatch(llms, /24-30 hours/, 'the flat delivery promise is gone');
assert.match(llms, /## Machine-readable entry points/);
assert.match(llms, /https:\/\/zoonasd\.com\/feed\.json/);
assert.match(llms, /https:\/\/zoonasd\.com\/api\/prices/);
assert.match(llms, /there is no public order API/, 'agents must not be told they can create orders');
assert.match(llms, /## Categories/);
assert.match(llms, /إكسسوارات موبايلات \(3\)/, 'category counts come from the catalog');
assert.match(llms, /## Best-selling products \(3 products in the catalog\)/, 'hidden products are excluded');
assert.match(llms, /\[ساعة Smart بشريحة SM401 🔥❤️\]\(https:\/\/zoonasd\.com\/saat-smart-bshryht-21\)/, 'collision gets the id suffix');
assert.match(llms, /\[ساعة Smart بشريحة SM401 🔥❤️\]\(https:\/\/zoonasd\.com\/saat-smart-bshryht-22\)/);
assert.match(llms, /245,000 SDG/);
assert.match(llms, /تم بيع 139/);
assert.match(llms, /غير متوفر/, 'out-of-stock products are marked');
assert.doesNotMatch(llms, /منتج مخفي/);
assert.match(lastProductsUrl, /sold_count\.desc\.nullslast/, 'best sellers come from the sales counter');

// ── 3. /feed.json ──
const feedRes = makeRes();
await productsHandler({ method: 'GET', query: { feed: '1' }, headers: {} }, feedRes);
const feed = feedRes.body;
assert.equal(feedRes.statusCode, 200);
assert.match(feedRes.headers['cache-control'], /s-maxage=300/, 'feed is cached for five minutes');
assert.equal(feed.store.currency, 'SDG');
assert.equal(feed.store.country, 'SD');
assert.equal(feed.store.assistant_overview, 'https://zoonasd.com/llms.txt');
assert.equal(feed.count, 3, 'hidden products stay out of the feed');
assert.match(feed.generated_at, /^\d{4}-\d{2}-\d{2}T/);

assert.match(lastProductsUrl, /is_hidden/, 'the feed must select is_hidden to filter hidden rows');

const first = feed.products.find((p) => p.id === 21);
assert.equal(first.url, 'https://zoonasd.com/saat-smart-bshryht-21');
assert.equal(first.price, 245000);
assert.equal(first.currency, 'SDG');
assert.equal(first.availability, 'out_of_stock', 'stock_qty 0 means sold out even without the flag');
assert.equal(first.stock_qty, 0);
assert.equal(first.sold_count, 139);
assert.equal(first.discount_percent, 6);
assert.deepEqual(first.images, ['https://ik.imagekit.io/x/p21b.jpg']);
assert.match(first.description, /ساعة ذكية/);

const second = feed.products.find((p) => p.id === 22);
assert.equal(second.availability, 'in_stock');
assert.equal(second.old_price, null);

const flagged = feed.products.find((p) => p.id === 24);
assert.equal(flagged.availability, 'out_of_stock', 'is_out_of_stock alone marks a product unavailable');
assert.equal(feed.products.some((p) => p.id === 23), false, 'hidden products must not leak to agents');

// Agents often probe with HEAD before downloading the catalog.
const headRes = makeRes();
await productsHandler({ method: 'HEAD', query: { feed: '1' }, headers: {} }, headRes);
assert.equal(headRes.statusCode, 200, 'HEAD must not be rejected');

// ── 4. Home page structured data ──
const indexHtml = readFileSync('index.html', 'utf8');
const ldBlocks = [...indexHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const storeLd = ldBlocks.find((block) => JSON.stringify(block['@type']).includes('OnlineStore'));
assert.ok(storeLd, 'the store must describe itself as an OnlineStore');
assert.equal(storeLd.currenciesAccepted, 'SDG');
assert.match(storeLd.paymentAccepted, /الدفع عند الاستلام/);
assert.equal(storeLd.areaServed.name, 'Sudan');
assert.ok(storeLd.sameAs.includes('https://tracka.zoonasd.com'));
assert.ok(ldBlocks.some((block) => block['@type'] === 'WebSite' && block.potentialAction['@type'] === 'SearchAction'));

const faqLd = ldBlocks.find((block) => block['@type'] === 'FAQPage');
assert.ok(faqLd, 'FAQPage JSON-LD is the main answer-engine hook');
assert.equal(faqLd.inLanguage, 'ar');
assert.equal(faqLd.mainEntity.length, 8);
faqLd.mainEntity.forEach((entry) => {
  assert.equal(entry['@type'], 'Question');
  assert.ok(entry.name.length > 8);
  assert.ok(entry.acceptedAnswer.text.length > 30);
});

// The visible FAQ must mirror the schema, otherwise rich results are rejected.
const faqPage = indexHtml.slice(indexHtml.indexOf('id="inlinePage-faq"'), indexHtml.indexOf('id="inlinePage-privacy"'));
assert.ok(faqPage.length > 500, 'the FAQ page must exist in the document');
faqLd.mainEntity.forEach((entry) => {
  assert.ok(faqPage.includes(entry.name), `visible question missing: ${entry.name}`);
  assert.ok(faqPage.includes(entry.acceptedAnswer.text), `visible answer missing: ${entry.name}`);
});
assert.match(indexHtml, /<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1/);

// ── 5. Product JSON-LD tells agents the real stock and sales ──
const productRes = makeRes();
await ogHandler({ method: 'GET', query: { path: '/saat-smart-bshryht-21' }, headers: {} }, productRes);
const productHtml = productRes.body;
const productLd = JSON.parse([...productHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((raw) => raw.includes('"@type":"Product"')));
assert.equal(productLd.inLanguage, 'ar');
assert.equal(productLd.offers.availability, 'https://schema.org/OutOfStock', 'stock_qty 0 must be reported as sold out');
assert.equal(productLd.offers.priceSpecification.price, 245000);
const soldFact = productLd.additionalProperty.find((fact) => fact.name === 'عدد المبيعات');
assert.equal(soldFact.value, 139);
assert.ok(productLd.additionalProperty.some((fact) => fact.name === 'الدفع' && /الاستلام/.test(fact.value)));
assert.match(productHtml, /غير متوفر حاليًا/, 'the crawler block must state availability in words too');

const inStockRes = makeRes();
await ogHandler({ method: 'GET', query: { path: '/saat-smart-bshryht-22' }, headers: {} }, inStockRes);
assert.match(inStockRes.body, /"availability":"https:\/\/schema\.org\/InStock"/);
assert.match(inStockRes.body, /باقي 7/, 'the remaining stock is spelled out for assistants');
assert.match(inStockRes.body, /تم بيع 12/);

// ── 6. Deployment wiring ──
const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
const rewrite = (source) => vercel.rewrites.find((entry) => entry.source === source);
assert.equal(rewrite('/llms.txt').destination, '/api/sitemap?llms=1');
assert.equal(rewrite('/feed.json').destination, '/api/products?feed=1');
const headerFor = (source, key) => {
  const entry = vercel.headers.find((item) => item.source === source);
  const header = entry && entry.headers.find((item) => item.key.toLowerCase() === key.toLowerCase());
  return header && header.value;
};
assert.equal(headerFor('/p/e.html', 'X-Robots-Tag'), 'noindex, nofollow');
assert.equal(headerFor('/p/admin-productsm.html', 'X-Robots-Tag'), 'noindex, nofollow');
assert.equal(headerFor('/feed.json', 'Access-Control-Allow-Origin'), '*');

console.log('AI discovery tests passed');
