const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

const categorySlugs = {
  'الكل': 'all',
  'موبايلات': 'mobiles',
  'أجهزة إلكترونية': 'electronics',
  'أجهزة كهربائية': 'electrical-appliances',
  'ألعاب أطفال': 'toys',
  'إكسسوارات موبايلات': 'accessories',
  'تجميل': 'cosmetics',
  'مستحضرات تجميل': 'cosmetics',
  'عطور': 'perfumes',
  'أزياء نسائية': 'women-fashion',
  'المنزل والمطبخ': 'home-kitchen',
  'مستلزمات الأطفال': 'kids-baby',
  'اللياقة والرياضة': 'sports-fitness',
  'الرياضة واللياقة': 'sports-fitness'
};

function transliterateArabic(text) {
  const mapping = {
    'أ': 'a', 'إ': 'i', 'آ': 'a', 'ا': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'j', 'ح': 'h', 'خ': 'kh',
    'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z',
    'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'q', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'و': 'w',
    'ي': 'y', 'ى': 'a', 'ة': 't', 'ؤ': 'u', 'ئ': 'i', 'ء': 'a'
  };
  return text.split('').map(char => mapping[char] || char).join('');
}

function slugify(text) {
  if (!text) return "";
  const trimmed = text.toString().trim();
  if (categorySlugs[trimmed]) return categorySlugs[trimmed];

  const words = trimmed.split(/\s+/).slice(0, 3).join(' ');
  return transliterateArabic(words.toLowerCase())
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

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

function slugCounts(products) {
  const counts = new Map();
  products.forEach((product) => {
    const slug = slugify(product.name);
    if (slug) counts.set(slug, (counts.get(slug) || 0) + 1);
  });
  return counts;
}

// Products sharing the first three words of their name need the id suffix,
// otherwise two products would compete for the same URL.
function productPath(product, counts) {
  const slug = slugify(product.name);
  if (!slug) return '';
  return counts.get(slug) > 1 ? `/${slug}-${product.id}` : `/${slug}`;
}

export default async function handler(req, res) {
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
