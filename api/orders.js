/**
 * Vercel API: /api/orders
 * Acts as a secure proxy for Supabase to hide keys and restrict access.
 * Also hosts the server-authoritative checkout handler (action=checkout).
 */
import { handleCheckout } from '../lib/checkout.js';
import { signCart, verifyCart, parseItems, cartLinkUrl } from '../lib/cart-link.js';
import { handleMyOrders } from '../lib/my-orders.js';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const LOGIN_MAX_ATTEMPTS = 6;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginAttempts = new Map();

function turnstileSecret() {
  return process.env.TURNSTILE_SECRET_KEY || process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY || '';
}

async function verifyTurnstileToken(token, req) {
  const secret = turnstileSecret();
  if (!secret) {
    console.warn('[Orders-Proxy] TURNSTILE_SECRET_KEY is not set in environment.');
    return { ok: true };
  }
  if (!token) return { ok: false, status: 400, error: 'يرجى إكمال التحقق البشري' };

  try {
    const formData = new URLSearchParams();
    formData.append('secret', secret);
    formData.append('response', String(token));
    const remoteIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
    if (remoteIp) formData.append('remoteip', String(remoteIp).split(',')[0].trim());

    const turnstileRes = await fetch(TURNSTILE_VERIFY_URL, { method: 'POST', body: formData });
    const data = await turnstileRes.json();
    if (!data.success) {
      console.error('[Orders-Proxy] Turnstile verification failed:', data['error-codes']);
      return { ok: false, status: 400, error: 'فشل التحقق البشري، يرجى إعادة المحاولة' };
    }
    return { ok: true };
  } catch (err) {
    console.error('[Orders-Proxy] Turnstile fetch error:', err);
    return { ok: false, status: 500, error: 'خطأ في التحقق من التحدي البشري' };
  }
}

function loginAttemptKey(req, id) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  return `${ip}|${String(id).toLowerCase()}`;
}

function lockRemainingMinutes(attemptKey) {
  const entry = loginAttempts.get(attemptKey);
  if (!entry || !entry.lockedUntil) return 0;
  const left = entry.lockedUntil - Date.now();
  return left > 0 ? Math.ceil(left / 60000) : 0;
}

function recordLoginFailure(attemptKey) {
  const now = Date.now();
  const entry = loginAttempts.get(attemptKey) || { count: 0, firstAt: now, lockedUntil: 0 };
  if (now - entry.firstAt > LOGIN_LOCK_MS) {
    entry.count = 0;
    entry.firstAt = now;
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) entry.lockedUntil = now + LOGIN_LOCK_MS;
  loginAttempts.set(attemptKey, entry);

  if (loginAttempts.size > 5000) {
    for (const [mapKey, value] of loginAttempts) {
      if (!value.lockedUntil || value.lockedUntil < now) loginAttempts.delete(mapKey);
    }
  }
  return Math.max(0, LOGIN_MAX_ATTEMPTS - entry.count);
}

function clearLoginFailures(attemptKey) {
  loginAttempts.delete(attemptKey);
}

async function hashAffiliatePassword(password) {
  const crypto = await import('crypto');
  const salt = crypto.randomBytes(16);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64, (error, key) => error ? reject(error) : resolve(key));
  });
  return 'scrypt

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  if (action === 'logout_affiliate') {
    clearAffiliateSessionCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ success: true });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!(await passwordMatches(found.user.password, currentPassword))) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const passwordHash = await hashAffiliatePassword(newPassword);
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: passwordHash, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    if (!String(found.user.password || '').startsWith('scrypt
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: await hashAffiliatePassword(password),
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    const { password: _password, ...safeAffiliate } = newAffiliate;
    setAffiliateSessionCookie(res, await createAffiliateSession(affiliateId));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: safeAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const affiliateSession = await readAffiliateSession(req);
  const affiliateTables = new Set([
    'affiliate_users', 'orders', 'affiliate_orders', 'affiliate_clicks',
    'clicks', 'affiliate_sessions', 'affiliates', 'affiliate_details',
    'affiliate_commissions_detail', 'affiliate_tracking_links',
    'affiliate_events', 'affiliate_tracking_clicks'
  ]);
  const isAffiliateTable = affiliateTables.has(baseTable);
  const isAffiliateSessionRead = !!affiliateSession && ['GET', 'HEAD'].includes(req.method) && isAffiliateTable;
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'affiliate_orders', 'affiliate_clicks',
    'affiliate_sessions', 'affiliates', 'affiliate_details', 'affiliate_commissions_detail',
    'affiliate_tracking_links', 'affiliate_events', 'affiliate_tracking_clicks',
    'customers', 'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable) && !isAffiliateSessionRead;

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['clicks'];
  const publicPatchTables = [];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isAffiliateTable && !isAffiliateSessionRead && !(req.method === 'POST' && baseTable === 'clicks' && affiliateSession)) {
    if (!(req.method === 'POST' && baseTable === 'clicks' && affiliateSession)) {
      return res.status(401).json({ error: 'يلزم تسجيل دخول المسوق' });
    }
  }

  if (isAffiliateSessionRead) {
    if (!SERVICE_KEY) return res.status(503).json({ error: 'خدمة المسوقين غير مهيأة بأمان' });
    const params = new URLSearchParams(endpoint.split('?')[1] || '');
    if (params.get('affiliate_id') !== 'eq.' + affiliateSession.affiliateId) {
      return res.status(403).json({ error: 'لا يمكنك الوصول إلى بيانات مسوق آخر' });
    }
  }

  if (req.method === 'POST' && baseTable === 'clicks' && affiliateSession) {
    if (!SERVICE_KEY) return res.status(503).json({ error: 'خدمة المسوقين غير مهيأة بأمان' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.affiliate_id && String(body.affiliate_id) !== affiliateSession.affiliateId) {
      return res.status(403).json({ error: 'معرّف المسوق غير مطابق للجلسة' });
    }
    req.body = { ...body, affiliate_id: affiliateSession.affiliateId };
  }

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = (adminAuthorized || affiliateSession) && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminAuthorized && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      if (baseTable === 'clicks' && req.method === 'POST' && affiliateSession && SERVICE_KEY) {
        try {
          const userUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(affiliateSession.affiliateId)}&select=total_clicks`;
          const userRes = await fetch(userUrl, { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } });
          if (userRes.ok) {
            const users = await userRes.json();
            const current = Number(users && users[0] && users[0].total_clicks) || 0;
            await fetch(`${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(affiliateSession.affiliateId)}`, {
              method: 'PATCH',
              headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
              body: JSON.stringify({ total_clicks: current + 1, updated_at: new Date().toISOString() })
            });
          }
        } catch (counterError) {
          console.error('[Affiliate-Click] counter update failed:', counterError.message);
        }
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
 + salt.toString('hex') + '

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
 + derived.toString('hex');
}

async function passwordMatches(stored, provided) {
  const value = String(stored == null ? '' : stored);
  const candidate = String(provided == null ? '' : provided);
  if (value.startsWith('scrypt

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
)) {
    const parts = value.split('

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
);
    if (parts.length !== 3 || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) return false;
    const crypto = await import('crypto');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = await new Promise((resolve, reject) => {
      crypto.scrypt(candidate, Buffer.from(parts[1], 'hex'), expected.length, (error, key) => error ? reject(error) : resolve(key));
    });
    return crypto.timingSafeEqual(expected, actual);
  }
  // One-time compatibility path: legacy plaintext hashes are upgraded after a successful login.
  return value === candidate || value.trim() === candidate.trim();
}

function affiliateSessionSecret() {
  return process.env.AFFILIATE_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}

async function createAffiliateSession(affiliateId) {
  const crypto = await import('crypto');
  const secret = affiliateSessionSecret();
  if (!secret) throw new Error('Affiliate session signing secret is not configured');
  const payload = Buffer.from(JSON.stringify({ sub: affiliateId, exp: Date.now() + 90 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

async function readAffiliateSession(req) {
  const cookie = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('zoona_affiliate_session='));
  if (!cookie) return null;
  const token = cookie.slice('zoona_affiliate_session='.length);
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const secret = affiliateSessionSecret();
  if (!secret) return null;
  try {
    const crypto = await import('crypto');
    const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest();
    const actual = Buffer.from(parts[1], 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return { affiliateId: String(payload.sub) };
  } catch (_) { return null; }
}

function setAffiliateSessionCookie(res, token) {
  res.setHeader('Set-Cookie', 'zoona_affiliate_session=' + token + '; Path=/api/orders; HttpOnly; Secure; SameSite=Lax; Max-Age=7776000');
}

function clearAffiliateSessionCookie(res) {
  res.setHeader('Set-Cookie', 'zoona_affiliate_session=; Path=/api/orders; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
}

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
)) {
      const upgradedHash = await hashAffiliatePassword(currentPassword);
      const upgradeRes = await fetch(`${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`, {
        method: 'PATCH',
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ password: upgradedHash, updated_at: new Date().toISOString() })
      });
      if (!upgradeRes.ok) {
        console.error('[Affiliate-Auth] legacy password upgrade failed:', upgradeRes.status);
        return res.status(500).json({ error: 'تعذّر تأمين كلمة المرور، حاول لاحقًا' });
      }
    }
    const { password: _password, ...safeUser } = found.user;
    setAffiliateSessionCookie(res, await createAffiliateSession(found.user.affiliate_id));
    res.setHeader('Cache-Control', 'no-store');
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
 + salt.toString('hex') + '

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
 + derived.toString('hex');
}

async function passwordMatches(stored, provided) {
  const value = String(stored == null ? '' : stored);
  const candidate = String(provided == null ? '' : provided);
  if (value.startsWith('scrypt

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
)) {
    const parts = value.split('

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
);
    if (parts.length !== 3 || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) return false;
    const crypto = await import('crypto');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = await new Promise((resolve, reject) => {
      crypto.scrypt(candidate, Buffer.from(parts[1], 'hex'), expected.length, (error, key) => error ? reject(error) : resolve(key));
    });
    return crypto.timingSafeEqual(expected, actual);
  }
  // One-time compatibility path: legacy plaintext hashes are upgraded after a successful login.
  return value === candidate || value.trim() === candidate.trim();
}

function affiliateSessionSecret() {
  return process.env.AFFILIATE_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}

async function createAffiliateSession(affiliateId) {
  const crypto = await import('crypto');
  const secret = affiliateSessionSecret();
  if (!secret) throw new Error('Affiliate session signing secret is not configured');
  const payload = Buffer.from(JSON.stringify({ sub: affiliateId, exp: Date.now() + 90 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

async function readAffiliateSession(req) {
  const cookie = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('zoona_affiliate_session='));
  if (!cookie) return null;
  const token = cookie.slice('zoona_affiliate_session='.length);
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const secret = affiliateSessionSecret();
  if (!secret) return null;
  try {
    const crypto = await import('crypto');
    const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest();
    const actual = Buffer.from(parts[1], 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return { affiliateId: String(payload.sub) };
  } catch (_) { return null; }
}

function setAffiliateSessionCookie(res, token) {
  res.setHeader('Set-Cookie', 'zoona_affiliate_session=' + token + '; Path=/api/orders; HttpOnly; Secure; SameSite=Lax; Max-Age=7776000');
}

function clearAffiliateSessionCookie(res) {
  res.setHeader('Set-Cookie', 'zoona_affiliate_session=; Path=/api/orders; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
}

async function findAffiliateByLoginId(supabaseUrl, key, id) {
  const lookup = async (filter) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/affiliate_users?affiliate_id=${filter}&select=*`, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });
    if (!response.ok) {
      console.error('[Affiliate-Auth] lookup failed:', response.status, await response.text().catch(() => ''));
      return null;
    }
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  };

  // Mobile keyboards capitalise the first letter and spreadsheet imports leave stray
  // spaces, so compare trimmed identifiers case-insensitively.
  const wanted = id.toLowerCase();
  const pick = (rows) => rows.find((row) => String(row.affiliate_id == null ? '' : row.affiliate_id).trim().toLowerCase() === wanted);

  let rows = await lookup(`ilike.${encodeURIComponent(id)}`);
  if (rows === null) return null;

  let user = pick(rows);
  if (!user) {
    rows = await lookup(`ilike.*${encodeURIComponent(id)}*`);
    if (rows === null) return null;
    user = pick(rows);
  }
  return { rows, user };
}


// Public, read-only helper for AI assistants: it either signs a basket or
// verifies a signed one. It touches no tables, so it is open to any origin.
function handleCartLink(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', ['GET', 'HEAD']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = url.searchParams.get('t');
  if (token) {
    const result = verifyCart(token);
    if (!result.valid) return res.status(400).json({ valid: false, error: result.error });
    return res.status(200).json(result);
  }

  const items = parseItems(url.searchParams.get('items'));
  if (items.length === 0) {
    return res.status(400).json({ error: 'EMPTY_CART', message: 'مرر items=id x الكمية، مثال: items=257x1,300x2' });
  }

  const signed = signCart({ items, source: url.searchParams.get('src') });
  return res.status(200).json({
    url: cartLinkUrl(signed.token),
    token: signed.token,
    items: signed.items,
    source: signed.source,
    expires_at: signed.expires_at,
    currency: 'SDG',
    note: 'يفتح هذا الرابط سلة جاهزة في صفحة الدفع. الطلب لا يُنشأ إلا بعد أن يؤكده العميل بنفسه ويدفع عند الاستلام.'
  });
}

export default async function handler(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  if (requestUrl.searchParams.get('action') === 'cart-link') {
    return handleCartLink(req, res, requestUrl);
  }

  // 1. Origin Restriction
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

  // Check if origin starts with any allowed origin
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.startsWith(allowed + "/"));

  // The read-only order lookups are scoped by a capability token (user id / order id)
  // and are opened from the system browser, in-app WebViews and share links, where the
  // referer is often absent or foreign. They must not fail the origin check.
  const isOrderLookup = /[?&]action=(?:my_orders|order_invoice)(?:&|$)/.test(req.url || '');

  if (!isAllowed && origin && !isOrderLookup) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Prefer, apikey');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 4. Extract target endpoint and auth info
  const fullUrl = new URL(req.url, `http://${req.headers.host}`);
  const endpoint = fullUrl.searchParams.get('endpoint');
  const action = fullUrl.searchParams.get('action');
  const adminPassword = fullUrl.searchParams.get('adminPassword');

  if (action === 'checkout') {
    return handleCheckout(req, res, { corsHandled: true });
  }

  // 3. Supabase Credentials from Environment Variables
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Storefront order history and invoices: read-only, scoped to the caller's user id.
  if (action === 'my_orders' || action === 'order_invoice') {
    return handleMyOrders(req, res, {
      action,
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_KEY,
      serviceKey: SERVICE_KEY
    });
  }

  // Turnstile site key for the marketer page (the secret never leaves the server)
  if (action === 'get_turnstile_config') {
    const siteKey = process.env.TURNSTILE_SITE_KEY ||
                    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
                    process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
                    '';
    const testKey = !siteKey;
    if (testKey) {
      console.error('[Orders-Proxy] TURNSTILE_SITE_KEY is not set; the marketer page falls back to the Cloudflare test key.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      siteKey: testKey ? '1x00000000000000000000AA' : siteKey,
      testKey
    });
  }

  // Specialized Actions: Affiliate Login and Password Change
  if (action === 'login_affiliate' || action === 'change_affiliate_password') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const isPasswordChange = action === 'change_affiliate_password';
    const id = String(body.affiliateId == null ? '' : body.affiliateId).trim();
    const currentPassword = String((isPasswordChange ? body.currentPassword : body.password) == null ? '' : (isPasswordChange ? body.currentPassword : body.password));
    const newPassword = String(body.newPassword == null ? '' : body.newPassword).trim();

    if (!id || !currentPassword) {
      return res.status(400).json({
        error: isPasswordChange ? 'أدخل كلمة المرور الحالية' : 'أدخل معرّف المسوق وكلمة المرور'
      });
    }
    if (isPasswordChange) {
      if (!newPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الجديدة' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
      if (newPassword === currentPassword) return res.status(400).json({ error: 'كلمة المرور الجديدة مطابقة للحالية' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      console.error('[Affiliate-Auth] missing SUPABASE_URL or API key');
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }
    if (!SERVICE_KEY) {
      console.warn('[Affiliate-Auth] SUPABASE_SERVICE_ROLE_KEY is not set; falling back to the public key, which RLS may block.');
    }

    // Both actions share one counter so the limit cannot be doubled by switching actions.
    const attemptKey = loginAttemptKey(req, id);
    const lockedFor = lockRemainingMinutes(attemptKey);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح (${LOGIN_MAX_ATTEMPTS}). حاول بعد ${lockedFor} دقيقة`,
        retryAfterMinutes: lockedFor
      });
    }

    if (!isPasswordChange) {
      const human = await verifyTurnstileToken(body.turnstileToken, req);
      if (!human.ok) return res.status(human.status).json({ error: human.error });
    }

    const found = await findAffiliateByLoginId(SUPABASE_URL, key, id);
    if (!found) {
      return res.status(500).json({ error: 'تعذّر التحقق من الحساب، حاول لاحقًا' });
    }

    if (!found.user) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] no account for id:', id, '| rows returned:', found.rows.length);
      return res.status(404).json({ error: 'معرّف المسوق غير موجود، تحقق من المعرّف', remainingAttempts: remaining });
    }

    if (!passwordMatches(found.user.password, currentPassword)) {
      const remaining = recordLoginFailure(attemptKey);
      console.warn('[Affiliate-Auth] wrong password for id:', id);
      return res.status(401).json({
        error: isPasswordChange ? 'كلمة المرور الحالية غير صحيحة' : 'كلمة المرور غير صحيحة',
        remainingAttempts: remaining
      });
    }

    if (isPasswordChange) {
      const patchUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?affiliate_id=eq.${encodeURIComponent(found.user.affiliate_id)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ password: newPassword, updated_at: new Date().toISOString() })
      });
      if (!patchRes.ok) {
        console.error('[Affiliate-Auth] password update failed:', patchRes.status, await patchRes.text().catch(() => ''));
        return res.status(500).json({ error: 'تعذّر تحديث كلمة المرور، حاول لاحقًا' });
      }
      clearLoginFailures(attemptKey);
      console.info('[Affiliate-Auth] password changed for:', found.user.affiliate_id);
      return res.status(200).json({ success: true, message: 'تم تغيير كلمة المرور بنجاح' });
    }

    clearLoginFailures(attemptKey);
    const { password: _password, ...safeUser } = found.user;
    console.info('[Affiliate-Auth] ok:', found.user.affiliate_id);
    return res.status(200).json({ success: true, affiliate: safeUser });
  }

  // Specialized Action: Register Affiliate with Turnstile Human Verification
  if (action === 'register_affiliate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const name = String(body.name == null ? '' : body.name).trim();
    const email = String(body.email == null ? '' : body.email).trim();
    const phone = String(body.phone == null ? '' : body.phone).trim();
    const password = String(body.password == null ? '' : body.password).trim();

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    // 1. Cloudflare Turnstile Verification
    const human = await verifyTurnstileToken(body.turnstileToken, req);
    if (!human.ok) {
      return res.status(human.status).json({ error: human.error });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    if (!SUPABASE_URL || !key) {
      return res.status(500).json({ error: 'Server configuration error' });
    }

    // 2. Check duplicate email or phone
    const checkUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=email,phone&or=(email.eq.${encodeURIComponent(email)},phone.eq.${encodeURIComponent(phone)})`;
    const checkRes = await fetch(checkUrl, {
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
    });

    if (!checkRes.ok) {
      const errText = await checkRes.text();
      console.error('[Orders-Proxy] Register check failed:', checkRes.status, errText);
      return res.status(500).json({ error: 'خطأ في فحص بيانات المسوق' });
    }

    const existingUsers = await checkRes.json();
    if (existingUsers && existingUsers.length > 0) {
      const existing = existingUsers[0];
      if (existing.email === email) {
        return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });
      }
      if (existing.phone === phone) {
        return res.status(400).json({ error: 'رقم الهاتف مسجل بالفعل' });
      }
    }

    // 3. Generate unique affiliate_id (sanitized first name + random 4-digit number)
    const firstName = name.trim().split(' ')[0];
    const sanitizedName = firstName.toLowerCase().replace(/[^a-z0-9]/g, '');

    let affiliateId = '';
    let isUnique = false;
    let attempts = 0;
    const maxAttempts = 10;

    while (!isUnique && attempts < maxAttempts) {
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      affiliateId = sanitizedName + randomNum;

      const idCheckUrl = `${SUPABASE_URL}/rest/v1/affiliate_users?select=affiliate_id&affiliate_id=eq.${encodeURIComponent(affiliateId)}`;
      const idCheckRes = await fetch(idCheckUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });
      if (idCheckRes.ok) {
        const idData = await idCheckRes.json();
        if (!idData || idData.length === 0) {
          isUnique = true;
        }
      }
      attempts++;
    }

    if (!isUnique) {
      return res.status(400).json({ error: 'فشل في إنشاء معرف فريد، يرجى المحاولة مرة أخرى' });
    }

    // 4. Insert new marketer record
    const newAffiliate = {
      affiliate_id: affiliateId,
      name: name,
      email: email,
      phone: phone,
      password: password,
      created_at: new Date().toISOString(),
      total_clicks: 0,
      total_orders: 0
    };

    const insertUrl = `${SUPABASE_URL}/rest/v1/affiliate_users`;
    const insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(newAffiliate)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      console.error('[Orders-Proxy] Register insert failed:', insertRes.status, errText);
      return res.status(500).json({ error: 'فشل إكمال عملية التسجيل' });
    }

    return res.status(200).json({
      success: true,
      message: 'تم التسجيل بنجاح',
      affiliate: newAffiliate
    });
  }

  // =================================================================
  // Specialized: promo_messages (الرسائل المنبثقة والإعلانات)
  // المسار: /api/orders?endpoint=promo_messages
  // ملاحظة: لا يُسمح بالوصول لأي جدول آخر عبر هذا الفرع.
  // =================================================================
  if (endpoint && endpoint.split('?')[0].split('/')[0] === 'promo_messages') {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.error('Supabase credentials missing');
      return res.status(500).json({ error: 'Server configuration error' });
    }

    const key = SERVICE_KEY || SUPABASE_KEY;
    const sbHeaders = { 'apikey': key, 'Authorization': `Bearer ${key}` };

    // الحقول العامة الآمنة (لا تكشف أي بيانات حساسة)
    const PUBLIC_FIELDS = 'public_id,title,body,image_url,primary_text,primary_url,secondary_text,secondary_url,delay_seconds,start_at,end_at,repeat_policy,priority,state_version';
    const REPEAT_POLICIES = ['once', '24h', '3d', '7d', 'every_visit'];

    const sanitizeStr = (v, max) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      return s.slice(0, max);
    };
    const sanitizeUrl = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      if (!s) return null;
      // اسمح فقط بالروابط http/https أو المسارات النسبية
      if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s.slice(0, 2000);
      return null;
    };
    const toDateOrNull = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // ---------- القراءة (GET) ----------
    // عام: الرسائل المفعّلة والمؤهلة زمنياً فقط (حقول آمنة).
    // إداري (مع كلمة مرور صحيحة): كل الرسائل لعرضها وإدارتها في اللوحة.
    if (req.method === 'GET') {
      try {
        // هل الطلب إداري؟ (وجود كلمة مرور صحيحة يمنح عرض كل الرسائل)
        let isAdmin = false;
        if (adminPassword) {
          try {
            const crypto = await import('crypto');
            const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
            const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
            const authResponse = await fetch(authUrl, { headers: sbHeaders });
            if (authResponse.ok) {
              const authData = await authResponse.json();
              isAdmin = !!(authData && authData.length > 0 && authData[0].value === hashedProvided);
            }
          } catch (e) { isAdmin = false; }
        }

        const now = new Date().toISOString();
        const encNow = encodeURIComponent(now);

        let fetchUrl;
        if (isAdmin) {
          // كل الرسائل (بما فيها المتوقفة/المنتهية) لإدارتها من اللوحة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?select=*` +
            `&order=priority.desc,created_at.desc`;
        } else {
          // قراءة عامة مقيّدة
          fetchUrl = `${SUPABASE_URL}/rest/v1/promo_messages?is_active=eq.true` +
            `&select=${PUBLIC_FIELDS}` +
            `&and=(or(start_at.is.null,start_at.lte.${encNow}),or(end_at.is.null,end_at.gte.${encNow}))` +
            `&order=priority.desc,created_at.asc`;
        }

        const response = await fetch(fetchUrl, { headers: sbHeaders });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('[Orders-Proxy] promo_messages fetch error:', response.status, errText);
          return res.status(500).json({ error: 'Failed to fetch promo messages' });
        }
        const data = await response.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('[Orders-Proxy] promo_messages read error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- عمليات الإدارة (كتابة) تتطلب كلمة مرور الإدارة ----------
    if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!adminPassword) {
        return res.status(401).json({ error: 'Admin password required for this operation' });
      }
      try {
        const crypto = await import('crypto');
        const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
        const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
        const authResponse = await fetch(authUrl, { headers: sbHeaders });
        if (!authResponse.ok) {
          console.error('[Orders-Proxy] promo auth fetch failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
        }
        const authData = await authResponse.json();
        if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
          return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
        }
      } catch (err) {
        console.error('[Orders-Proxy] promo auth error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الإنشاء (POST) ----------
    if (req.method === 'POST') {
      const body = req.body || {};
      const title = sanitizeStr(body.title, 300);
      const text = sanitizeStr(body.body, 5000);
      if (!title || !text) {
        return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
      }
      let repeat = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      let delay = parseInt(body.delay_seconds, 10);
      if (isNaN(delay) || delay < 0) delay = 10;
      if (delay > 600) delay = 600;
      let priority = parseInt(body.priority, 10);
      if (isNaN(priority)) priority = 0;

      const record = {
        title: title,
        body: text,
        image_url: sanitizeUrl(body.image_url),
        primary_text: sanitizeStr(body.primary_text, 100),
        primary_url: sanitizeUrl(body.primary_url),
        secondary_text: sanitizeStr(body.secondary_text, 100),
        secondary_url: sanitizeUrl(body.secondary_url),
        delay_seconds: delay,
        start_at: toDateOrNull(body.start_at),
        end_at: toDateOrNull(body.end_at),
        is_active: body.is_active !== false,
        repeat_policy: repeat,
        priority: priority,
        state_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(record)
        });
        if (!insertRes.ok) {
          const errText = await insertRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo insert failed:', insertRes.status, errText);
          return res.status(500).json({ error: 'فشل إنشاء الرسالة' });
        }
        const inserted = await insertRes.json();
        return res.status(201).json(Array.isArray(inserted) ? inserted[0] : inserted);
      } catch (err) {
        console.error('[Orders-Proxy] promo insert error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- التعديل (PATCH) ----------
    if (req.method === 'PATCH') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      const idMatch = idFilter && /^eq\.([0-9]+)$/.exec(idFilter);
      if (!idMatch) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للتعديل' });
      }
      const promoId = idMatch[1];
      const body = req.body || {};
      const updates = {};
      if (body.title !== undefined) updates.title = sanitizeStr(body.title, 300);
      if (body.body !== undefined) updates.body = sanitizeStr(body.body, 5000);
      if (body.image_url !== undefined) updates.image_url = sanitizeUrl(body.image_url);
      if (body.primary_text !== undefined) updates.primary_text = sanitizeStr(body.primary_text, 100);
      if (body.primary_url !== undefined) updates.primary_url = sanitizeUrl(body.primary_url);
      if (body.secondary_text !== undefined) updates.secondary_text = sanitizeStr(body.secondary_text, 100);
      if (body.secondary_url !== undefined) updates.secondary_url = sanitizeUrl(body.secondary_url);
      if (body.delay_seconds !== undefined) {
        let delay = parseInt(body.delay_seconds, 10);
        if (isNaN(delay) || delay < 0) delay = 10;
        if (delay > 600) delay = 600;
        updates.delay_seconds = delay;
      }
      if (body.start_at !== undefined) updates.start_at = toDateOrNull(body.start_at);
      if (body.end_at !== undefined) updates.end_at = toDateOrNull(body.end_at);
      if (body.is_active !== undefined) updates.is_active = body.is_active === true || body.is_active === 'true';
      if (body.repeat_policy !== undefined) {
        updates.repeat_policy = REPEAT_POLICIES.includes(body.repeat_policy) ? body.repeat_policy : 'once';
      }
      if (body.priority !== undefined) {
        let priority = parseInt(body.priority, 10);
        updates.priority = isNaN(priority) ? 0 : priority;
      }
      if (body.state_version !== undefined) {
        let sv = parseInt(body.state_version, 10);
        updates.state_version = (isNaN(sv) || sv < 1) ? 1 : sv;
      }
      if (updates.title === null || updates.body === null) {
        delete updates.title; delete updates.body; // لا تسمح بإفراغ الحقول الإلزامية
      }
      updates.updated_at = new Date().toISOString();

      try {
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${promoId}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify(updates)
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo patch failed:', patchRes.status, errText);
          return res.status(500).json({ error: 'فشل تعديل الرسالة' });
        }
        const updated = await patchRes.json();
        return res.status(200).json(Array.isArray(updated) ? (updated[0] || {}) : updated);
      } catch (err) {
        console.error('[Orders-Proxy] promo patch error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    // ---------- الحذف (DELETE) ----------
    if (req.method === 'DELETE') {
      const params = new URLSearchParams(endpoint.split('?')[1] || '');
      const idFilter = params.get('id');
      if (!idFilter || !/^[0-9]+$/.test(idFilter.replace('eq.', ''))) {
        return res.status(400).json({ error: 'معرّف الرسالة مطلوب للحذف' });
      }
      try {
        const delRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_messages?id=eq.${idFilter.replace('eq.', '')}`, {
          method: 'DELETE',
          headers: { ...sbHeaders, 'Prefer': 'return=minimal' }
        });
        if (!delRes.ok && delRes.status !== 204) {
          const errText = await delRes.text().catch(() => '');
          console.error('[Orders-Proxy] promo delete failed:', delRes.status, errText);
          return res.status(500).json({ error: 'فشل حذف الرسالة' });
        }
        return res.status(204).end();
      } catch (err) {
        console.error('[Orders-Proxy] promo delete error:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    }

    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (!endpoint) {
    return res.status(400).json({ error: 'Endpoint query parameter is required' });
  }

  // 5. Server-side Authorization for Admin Actions
  const isWriteOp = ['POST', 'PATCH', 'DELETE'].includes(req.method);
  let adminAuthorized = false;

  // Extract base table name for matching (removes query params)
  const baseTable = endpoint.split('?')[0].split('/')[0];

  const isAdminTable = baseTable === 'admin_settings';
  const isSensitiveAffiliateOp = baseTable === 'affiliate_users' && req.method === 'PATCH';
  // These tables contain customer, order, credential, or payment-related data.
  // Never allow anonymous reads through the generic PostgREST proxy.
  const sensitiveReadTables = new Set([
    'orders', 'order_products', 'affiliate_users', 'customers',
    'customer_profiles', 'customer_addresses', 'payments', 'transactions'
  ]);
  const isSensitiveRead = ['GET', 'HEAD'].includes(req.method) && sensitiveReadTables.has(baseTable);

  // Define public tables that allow POST/PATCH for customer/marketer actions
  // Orders must go through /api/checkout (server-side pricing + stock validation).
  // Admin writes to orders still require the admin password via the block below.
  const publicPostTables = ['affiliate_orders', 'affiliate_users', 'affiliate_clicks', 'clicks'];
  const publicPatchTables = ['affiliate_users', 'affiliate_clicks'];
  // Counter bumps are all a marketer may change through the public proxy.
  const AFFILIATE_PUBLIC_PATCH_FIELDS = ['total_clicks', 'total_orders', 'updated_at', 'last_login'];

  if (isWriteOp || isAdminTable || isSensitiveAffiliateOp || isSensitiveRead) {
    // 1. Allow public GET for settings (Threshold, Rates) but NOT password
    const isPublicSelect = req.method === 'GET' &&
                          isAdminTable &&
                          !endpoint.includes('admin_password');

    // 2. Allow public POST for order/marketer tables
    const isPublicPost = req.method === 'POST' && publicPostTables.includes(baseTable);

    // 3. Allow public PATCH for marketer stats
    const isPublicPatch = req.method === 'PATCH' && publicPatchTables.includes(baseTable);

    // A marketer may only bump their own counters; passwords, status and payout
    // fields require the admin password, which is verified below.
    const isAffiliatePatch = req.method === 'PATCH' && baseTable === 'affiliate_users';
    const affiliatePatchNeedsAdmin = isAffiliatePatch && !!adminPassword;

    if (isAffiliatePatch && !adminPassword) {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const forbidden = Object.keys(body).filter((key) => !AFFILIATE_PUBLIC_PATCH_FIELDS.includes(key));
      if (forbidden.length) {
        console.error('[Orders-Proxy] blocked public affiliate patch:', forbidden.join(','));
        return res.status(403).json({
          error: 'غير مسموح بتعديل هذه الحقول',
          details: { fields: forbidden }
        });
      }
    }

    if (affiliatePatchNeedsAdmin || (!isPublicSelect && !isPublicPost && !isPublicPatch)) {
      if (!adminPassword) {
        return res.status(401).json({
          error: 'Admin password required for this operation',
          details: { method: req.method, table: baseTable, endpoint: endpoint }
        });
      }

      if (!SUPABASE_URL || !SUPABASE_KEY) {
        console.error('Supabase credentials missing for admin action');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Hash provided password to compare with DB
      const crypto = await import('crypto');
      const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');

      // Verify hashed password against DB using SERVICE_KEY to bypass RLS
      const key = SERVICE_KEY || SUPABASE_KEY;
      const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
      const authResponse = await fetch(authUrl, {
        headers: { 'apikey': key, 'Authorization': `Bearer ${key}` }
      });

      if (!authResponse.ok) {
          console.error('[Orders-Proxy] Auth Fetch Failed:', authResponse.status);
          return res.status(500).json({ error: 'Internal Auth Error' });
      }

      const authData = await authResponse.json();

      if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
        console.error('[Orders-Proxy] Unauthorized access attempt or row missing.');
        return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
      }
      adminAuthorized = true;
    }
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Supabase credentials missing');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  // Use the service-role key only after the admin password has been verified.
  // Public storefront requests continue using the anon key.
  const proxyKey = adminAuthorized && SERVICE_KEY ? SERVICE_KEY : SUPABASE_KEY;

  // Proceed with the actual request
  const fetchUrl = `${SUPABASE_URL}/rest/v1/${endpoint}`;

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'apikey': proxyKey,
        'Authorization': `Bearer ${proxyKey}`,
        'Content-Type': 'application/json',
        'Prefer': req.headers['prefer'] || (req.method === 'POST' ? 'return=representation' : 'return=minimal')
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fetchOptions.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const response = await fetch(fetchUrl, fetchOptions);

    if (!response.ok) {
      const errorText = await response.clone().text().catch(() => 'No text');
      console.error(`[Orders-Proxy] Supabase returned error status ${response.status} for ${req.method} to ${endpoint}: ${errorText}`);
    }

    if (response.status === 204) {
      return res.status(204).end();
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      let data = await response.json();
      // Passwords never leave the server for a public caller, whatever the select list says.
      if (baseTable === 'affiliate_users' && !adminPassword && Array.isArray(data)) {
        data = data.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { password, ...rest } = row;
          return rest;
        });
      }
      return res.status(response.status).json(data);
    } else {
      const text = await response.text();
      return res.status(response.status).send(text);
    }
  } catch (error) {
    console.error('Proxy Error:', error);
    return res.status(500).json({ error: 'Internal Server Error', details: error.message });
  }
}
