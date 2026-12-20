// Product URLs are /<slug>: the first three words of the name transliterated
// to Latin. Products sharing that slug get -<id> so no two pages collide.
// Shared by the sitemap, the AI feed and the catalog endpoint.

export const categorySlugs = {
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

const transliteration = {
  'أ': 'a', 'إ': 'i', 'آ': 'a', 'ا': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'j', 'ح': 'h', 'خ': 'kh',
  'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z',
  'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'q', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'و': 'w',
  'ي': 'y', 'ى': 'a', 'ة': 't', 'ؤ': 'u', 'ئ': 'i', 'ء': 'a'
};

export function transliterateArabic(text) {
  return String(text || '').split('').map((char) => transliteration[char] || char).join('');
}

export function slugify(text) {
  if (!text) return '';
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

export function slugCounts(products) {
  const counts = new Map();
  (products || []).forEach((product) => {
    const slug = slugify(product.name);
    if (slug) counts.set(slug, (counts.get(slug) || 0) + 1);
  });
  return counts;
}

export function productPath(product, counts) {
  const slug = slugify(product.name);
  if (!slug) return '';
  return counts.get(slug) > 1 ? `/${slug}-${product.id}` : `/${slug}`;
}

export function productUrl(product, counts, baseUrl = 'https://zoonasd.com') {
  const route = productPath(product, counts);
  return route ? `${baseUrl}${route}` : baseUrl + '/';
}
