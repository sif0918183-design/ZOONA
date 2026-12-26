// Vercel API endpoint for saving FCM tokens
// Uses environment variables for JSONBIN credentials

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

  // 2. Set CORS headers for allowed origins only
  const allowedOriginsList = [
    'https://zoona-git-security-products-write-lockdown-sifians-projects.vercel.app',
    'https://zoona-git-security-customer-data-exposure-sifians-projects.vercel.app',
    'https://zoona-git-feature-promo-messages-system-sifians-projects.vercel.app',
    "https://zoona-git-jules-2721342884738575238-5a4705ea-sifians-projects.vercel.app",
    'https://zoona-git-remove-all-ads-17040014475127364802-sifians-projects.vercel.app',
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
    'https://zoona-git-feature-add-fitness-category-1f2a90-sifians-projects.vercel.app',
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
  
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  // 3. جلب متغيرات البيئة
  const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID_FCM || '69336a3dae596e708f8650a1';
  const JSONBIN_KEY = process.env.JSONBIN_API_KEY_FCM || process.env.JSONBIN_API_KEY;

  if (!JSONBIN_BIN_ID || !JSONBIN_KEY) {
    console.error('Missing JSONBIN credentials');
    return res.status(500).json({ success: false, error: 'Server configuration error' });
  }

  if (req.method === 'POST') {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ success: false, error: "No token provided" });
    }

    try {
      // 1️⃣ جلب البيانات الحالية من JSONBin
      const getRes = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}/latest`, {
        headers: { 'X-Master-Key': JSONBIN_KEY }
      });

      if (!getRes.ok) {
        const errorText = await getRes.text();
        throw new Error(`Failed to GET data from JSONBin. Status: ${getRes.status}. Response: ${errorText}`);
      }

      const json = await getRes.json();
      let tokens = json.tokens || []; 

      // 2️⃣ إضافة الـ token الجديد إذا لم يكن موجودًا
      if (!tokens.includes(token)) tokens.push(token);

      // 3️⃣ تحديث الـ Bin في JSONBin
      const putRes = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Master-Key': JSONBIN_KEY
        },
        body: JSON.stringify({ tokens })
      });
      
      if (!putRes.ok) {
        const errorText = await putRes.text();
        throw new Error(`Failed to PUT data to JSONBin. Status: ${putRes.status}. Response: ${errorText}`);
      }

      return res.status(200).json({ success: true, tokens });

    } catch (err) {
      console.error('JSONBin API Error:', err.message);
      return res.status(500).json({ success: false, error: "Server error during token update. Check Vercel logs for details." });
    }

  } else {
    res.status(405).end('Method Not Allowed');
  }
}
