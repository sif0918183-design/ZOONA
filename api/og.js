import fs from 'fs';
import path from 'path';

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
    .replace(/\s+/g, '-')           // Replace spaces with -
    .replace(/[^a-z0-9-]+/g, '')    // Remove non-Latin alphanumeric except -
    .replace(/\-\-+/g, '-')         // Replace multiple - with single -
    .replace(/^-+/, '')             // Trim - from start
    .replace(/-+$/, '');            // Trim - from end
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function slugCounts(products) {
  const counts = new Map();
  products.forEach((product) => {
    const slug = slugify(product.name);
    if (slug) counts.set(slug, (counts.get(slug) || 0) + 1);
  });
  return counts;
}

function productImagesOf(product) {
  const extras = Array.isArray(product.additional_images)
    ? product.additional_images.map((item) => (typeof item === 'string' ? item : item && item.url))
    : [];
  return [...new Set([product.image, ...extras].filter((url) => typeof url === 'string' && url))];
}

// Resolves /slug and /slug-<id> (the suffix is used when two products share a slug).
function resolveProduct(products, slug) {
  const exact = products.filter((product) => slugify(product.name) === slug);
  if (exact.length === 1) return exact[0];

  const suffix = slug.match(/^(.*)-(\d+)$/);
  if (suffix) {
    const byId = products.find((product) => String(product.id) === suffix[2]);
    if (byId && slugify(byId.name) === suffix[1]) return byId;
  }
  return exact[0] || null;
}

function stockOf(product) {
  const raw = product.stock_qty;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function isAvailable(product) {
  const stock = stockOf(product);
  return !product.is_out_of_stock && (stock === null || stock > 0);
}

function renderProductBlock(product, images, canonicalSlug) {
  const price = Number(product.price || 0).toLocaleString('en-US');
  const gallery = images.slice(0, 4).map((src, index) => `<img src="${escapeHtml(src)}" alt="${escapeHtml(product.name)}${index > 0 ? ` - صورة ${index + 1}` : ''}" width="600" height="600" loading="eager" decoding="async" style="width:100%;max-width:320px;height:auto;border-radius:14px;border:1px solid #eee;object-fit:cover;">`).join('');
  const summary = String(product.description || '').replace(/\s+/g, ' ').slice(0, 400);

  return `<main id="ssr-product" dir="rtl" style="max-width:720px;margin:0 auto;padding:20px 16px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1a1a1a;">
  <h1 style="font-size:22px;line-height:1.5;margin:0 0 12px;">${escapeHtml(product.name)}</h1>
  <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">${gallery}</div>
  <p style="font-size:20px;font-weight:700;color:#D32F2F;margin:0 0 8px;">${escapeHtml(price)} ج.س</p>
  <p style="font-size:14px;margin:0 0 12px;color:#555;">${isAvailable(product) ? `متوفر${stockOf(product) !== null ? ` — باقي ${stockOf(product)}` : ''}${Number(product.sold_count || 0) > 0 ? ` — تم بيع ${Number(product.sold_count)}` : ''} — دفع عند الاستلام وتوصيل لكل الولايات` : 'غير متوفر حاليًا'}</p>
  <p style="font-size:15px;line-height:1.8;margin:0 0 18px;">${escapeHtml(summary)}</p>
  <a href="/${escapeHtml(canonicalSlug)}" style="display:inline-block;background:#D32F2F;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700;">اطلب الآن من متجر زونا</a>
</main>
<script>var ssrProduct=document.getElementById('ssr-product');if(ssrProduct)ssrProduct.style.display='none';</script>`;
}

let productsCache = null;
let cacheTime = 0;
let indexHtmlCache = null;

function getIndexHtml() {
  if (!indexHtmlCache) {
    try {
      const indexPath = path.join(process.cwd(), 'index.html');
      indexHtmlCache = fs.readFileSync(indexPath, 'utf8');
    } catch (e) {
      console.error('Error reading index.html:', e);
      return '';
    }
  }
  return indexHtmlCache;
}

async function getProducts() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_KEY;
  if (!url || !key) return [];

  if (productsCache && (Date.now() - cacheTime < 60000)) {
    return productsCache;
  }
  try {
    const baseSelect = 'id,name,category,image,additional_images,description,price,is_out_of_stock,is_hidden';
    const headers = { 'apikey': key, 'Authorization': `Bearer ${key}` };
    let res = await fetch(`${url}/rest/v1/products?select=${baseSelect},stock_qty,sold_count&order=id.desc`, { headers });

    // discount_and_stock_setup.sql may not have run yet; the pages must still render.
    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      if (!/stock_qty|sold_count/.test(errorText)) {
        console.error('Error fetching products for OG:', res.status, errorText.slice(0, 200));
        return productsCache || [];
      }
      res = await fetch(`${url}/rest/v1/products?select=${baseSelect}&order=id.desc`, { headers });
    }

    if (res.ok) {
      productsCache = await res.json();
      cacheTime = Date.now();
      return productsCache;
    }
  } catch (e) {
    console.error('Error fetching products for OG:', e);
  }
  return productsCache || [];
}

export default async function handler(req, res) {
  const reqPathQuery = req.query.path || '/';
  const fullPath = decodeURIComponent(reqPathQuery);
  const htmlBase = getIndexHtml();

  let html = htmlBase;
  const parts = fullPath.split('/').filter(p => p.length > 0);
  let title = "ZOONA - متجر إلكتروني سوداني";
  let description = "متجر ZOONA الإلكتروني - أفضل العروض والمنتجات الأصلية في السودان. توصيل سريع لجميع الولايات ودفع عند الاستلام.";
  let image = "https://zoonasd.com/assets/splash-logo.png";
  let url = `https://zoonasd.com${fullPath}`;
  let jsonLd = null;
  let breadcrumbLd = null;
  let bodyBlock = '';
  let robots = '';

  const products = await getProducts();

  if (parts.length === 2 && parts[0] === 'c') {
    const slug = parts[1];
    let catName = Object.keys(categorySlugs).find(k => categorySlugs[k] === slug);
    if (!catName) {
      const categories = [...new Set(products.map(p => p.category))];
      catName = categories.find(c => slugify(c) === slug);
    }
    if (catName) {
      title = `${catName} | متجر زونا السودان`;
      description = `تسوق أحدث منتجات ${catName} في متجر زونا السودان. جودة عالية، أفضل الأسعار وتوصيل سريع لكل السودان.`;
    }
  } else if (parts.length === 1) {
    const product = resolveProduct(products, parts[0]);
    if (product) {
      const slug = slugify(product.name);
      const counts = slugCounts(products);
      const canonicalSlug = counts.get(slug) > 1 ? `${slug}-${product.id}` : slug;
      url = `https://zoonasd.com/${canonicalSlug}`;
      title = `${product.name} | متجر زونا السودان`;
      description = product.description ? product.description.substring(0, 160).replace(/\n/g, ' ') : description;

      const productImages = productImagesOf(product);
      image = productImages[0] || image;
      robots = product.is_hidden ? 'noindex,follow' : 'index,follow,max-image-preview:large,max-snippet:-1';

      if (!product.is_hidden) {
        jsonLd = {
          "@context": "https://schema.org/",
          "@type": "Product",
          "name": product.name,
          "url": url,
          "image": productImages,
          "description": product.description,
          "sku": `ZOONA-${product.id}`,
          "category": product.category || undefined,
          "brand": { "@type": "Brand", "name": "ZOONA" },
          "inLanguage": "ar",
          "offers": {
            "@type": "Offer",
            "url": url,
            "priceCurrency": "SDG",
            "price": Number(product.price || 0),
            "itemCondition": "https://schema.org/NewCondition",
            "availability": isAvailable(product) ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
            "seller": { "@type": "Organization", "name": "ZOONA" }
          }
        };
        if (product.discount || product.old_price) {
          jsonLd.offers.priceSpecification = {
            "@type": "UnitPriceSpecification",
            "price": Number(product.price || 0),
            "priceCurrency": "SDG",
            "referenceQuantity": { "@type": "QuantitativeValue", "value": 1, "unitCode": "C62" }
          };
        }
        const sold = Number(product.sold_count || 0);
        const stock = stockOf(product);
        const facts = [];
        if (sold > 0) facts.push({ "@type": "PropertyValue", "name": "عدد المبيعات", "value": sold });
        if (stock !== null) facts.push({ "@type": "PropertyValue", "name": "المخزون المتاح", "value": stock });
        facts.push({ "@type": "PropertyValue", "name": "الدفع", "value": "الدفع عند الاستلام" });
        jsonLd.additionalProperty = facts;
        breadcrumbLd = {
          "@context": "https://schema.org",
          "@type": "BreadcrumbList",
          "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "الرئيسية", "item": "https://zoonasd.com/" },
            { "@type": "ListItem", "position": 2, "name": product.name, "item": url }
          ]
        };
        bodyBlock = renderProductBlock(product, productImages, canonicalSlug);
      }
    }
  }

  // Upgrade image quality for Pexels (increase width from 400 to 1200)
  if (image && image.includes('pexels.com')) {
    image = image.replace(/w=400/g, 'w=1200');
  }

  // Product photos have unknown aspect ratios, so only the logo declares dimensions.
  const isLogo = Boolean(image && image.includes('splash-logo.png'));

  const esc = (str) => str.replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));

  const replacements = {
    'og:type': jsonLd ? 'product' : 'website',
    'og:title': title,
    'og:description': description,
    'og:image': image,
    'og:url': url,
    'twitter:title': title,
    'twitter:description': description,
    'twitter:image': image,
    'twitter:url': url
  };

  if (isLogo) {
    replacements['og:image:width'] = '512';
    replacements['og:image:height'] = '512';
    replacements['twitter:image:width'] = '512';
    replacements['twitter:image:height'] = '512';
  }

  for (const [prop, val] of Object.entries(replacements)) {
    const regex = new RegExp(`<meta property="${prop}" content="[^"]*">`, 'g');
    html = html.replace(regex, `<meta property="${prop}" content="${esc(val)}">`);
  }

  if (!isLogo) {
    html = html.replace(/\s*<meta property="(?:og|twitter):image:(?:width|height)" content="[^"]*">/g, '');
  }

  html = html.replace(/<title>[^<]*<\/title>/g, `<title>${esc(title)}</title>`);
  html = html.replace(/<meta name="description" content="[^"]*">/g, `<meta name="description" content="${esc(description)}">`);

  // Replace the shell's canonical instead of adding a second one.
  const canonicalTag = `<link rel="canonical" href="${esc(url)}">`;
  if (/<link rel="canonical"/.test(html)) {
    html = html.replace(/<link rel="canonical"[^>]*>/, canonicalTag);
  } else {
    html = html.replace('</head>', `${canonicalTag}\n</head>`);
  }

  // Inject JSON-LD
  for (const data of [jsonLd, breadcrumbLd]) {
    if (!data) continue;
    const jsonLdString = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    html = html.replace('</head>', `<script type="application/ld+json">${jsonLdString}</script>\n</head>`);
  }

  if (robots) {
    html = html.replace('</head>', `<meta name="robots" content="${robots}">\n<meta property="og:image:alt" content="${esc(title)}">\n</head>`);
  }

  if (bodyBlock) {
    html = html.replace(/<body([^>]*)>/, (match, attrs) => `<body${attrs}>${bodyBlock}`);
  }

  res.setHeader('Content-Type', 'text/html');
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  res.status(200).send(html);
}
