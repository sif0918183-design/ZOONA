import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.SUPABASE_URL = 'https://project.supabase.co';
process.env.SUPABASE_KEY = 'anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret';

const table = [
  { id: 1, affiliate_id: 'moayd6941', name: 'معاذ', email: 'm@example.com', phone: '249000000000', password: 'pass1234', status: 'active', total_clicks: 3, total_orders: 1 },
  { id: 2, affiliate_id: 'sara1234 ', name: 'سارة', password: ' secret ', status: 'active', total_clicks: 0, total_orders: 0 },
  { id: 3, affiliate_id: 'rate1234', name: 'رائد', password: 'goodpass', status: 'active', total_clicks: 0, total_orders: 0 },
  { id: 4, affiliate_id: 'inactive1234', name: 'Inactive', password: 'goodpass', status: 'inactive' },
  { id: 5, affiliate_id: 'suspended1234', name: 'Suspended', password: 'goodpass', status: 'suspended' }
];

let mode = 'ok';
const filters = [];
const forwarded = [];

const jsonRes = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name === 'content-type' ? 'application/json' : null) },
  json: async () => body,
  text: async () => JSON.stringify(body)
});

global.fetch = async (url, init = {}) => {
  const href = String(url);
  const method = (init.method || 'GET').toUpperCase();
  forwarded.push({ href, method, body: init.body });

  if (href.includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
    const params = new URLSearchParams(String(init.body));
    return jsonRes({ success: params.get('response') === 'good-token' });
  }
  if (mode === 'error') return jsonRes({ error: 'boom' }, 500);
  if (href.includes('/rest/v1/admin_settings')) {
    return jsonRes([{ value: crypto.createHash('sha256').update('admin-pass').digest('hex') }]);
  }
  if (!href.includes('/rest/v1/affiliate_users')) return jsonRes([]);

  const parsed = new URL(href);

  if (method === 'POST') {
    return jsonRes([{ id: 99, ...JSON.parse(init.body || '{}') }], 201);
  }
  if (method === 'PATCH') {
    return jsonRes([{ ...table[0], ...JSON.parse(init.body || '{}') }]);
  }
  if (href.includes('select=email,phone')) return jsonRes([]);

  const filter = parsed.searchParams.get('affiliate_id');
  if (!filter) return jsonRes(table.map((row) => ({ ...row })));
  if (filter.startsWith('eq.')) {
    const wantedId = filter.slice(3).trim().toLowerCase();
    return jsonRes(table.filter((row) => row.affiliate_id.trim().toLowerCase() === wantedId).map((row) => ({ ...row })));
  }

  filters.push(filter);
  const [op, ...patternParts] = filter.split('.');
  assert.equal(op, 'ilike', 'the lookup must be case-insensitive');

  const pattern = patternParts.join('.');
  const needle = pattern.replace(/\*/g, '').toLowerCase();
  const rows = table.filter((row) => {
    const id = row.affiliate_id.toLowerCase();
    return pattern.startsWith('*') ? id.includes(needle) : id === needle;
  });
  return jsonRes(rows.map((row) => ({ ...row })));
};

const { default: handler } = await import('../api/orders.js');

function makeRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
    end() { return this; }
  };
}

function request(url, method, body, cookie) {
  const res = makeRes();
  return handler({
    method,
    url,
    headers: { host: '127.0.0.1:5000', origin: 'https://zoonasd.com', ...(cookie ? { cookie } : {}) },
    body,
    socket: {}
  }, res).then(() => res);
}

const login = (payload) => {
  const body = { ...payload };
  if (body.__withoutTurnstile) delete body.__withoutTurnstile;
  else if (!body.turnstileToken) body.turnstileToken = 'good-token';
  return request('/api/orders?action=login_affiliate', 'POST', body);
};
const proxy = (method, endpoint, body, adminPassword, cookie) =>
  request(
    `/api/orders?endpoint=${encodeURIComponent(endpoint)}` +
      (adminPassword ? `&adminPassword=${encodeURIComponent(adminPassword)}` : ''),
    method,
    body,
    cookie
  );

const silenceWarn = console.warn;
console.warn = () => {};

// ── Login ──
let res = await login({ affiliateId: 'moayd6941', password: 'pass1234' });
assert.equal(res.statusCode, 200, 'exact credentials must log in');
assert.equal(res.body.success, true);
assert.equal(res.body.affiliate.affiliate_id, 'moayd6941');

assert.equal('password' in res.body.affiliate, false, 'the password must never be returned');
assert.match(res.headers['Set-Cookie'] || '', /HttpOnly; Secure; SameSite=Lax/,
  'successful login must issue a signed HttpOnly session cookie');
const affiliateCookie = String(res.headers['Set-Cookie']).split(';')[0];

res = await proxy('GET', 'affiliate_users?select=*&affiliate_id=eq.moayd6941', null, null, affiliateCookie);
assert.equal(res.statusCode, 200, 'a signed affiliate session may read its own account');
assert.equal(res.body.some((row) => 'password' in row), false, 'even own-account reads must omit password hashes');
const ownRead = forwarded.find((call) => call.href.includes('/rest/v1/affiliate_users?select=*&affiliate_id=eq.moayd6941'));
assert.ok(ownRead, 'the scoped account read must reach Supabase');

res = await login({ affiliateId: 'inactive1234', password: 'goodpass' });
assert.equal(res.statusCode, 403, 'inactive accounts must not log in even with the correct password');
res = await login({ affiliateId: 'suspended1234', password: 'goodpass' });
assert.equal(res.statusCode, 403, 'suspended accounts must not log in even with the correct password');

res = await proxy('GET', 'orders?select=*&affiliate_id=eq.sara1234', null, null, affiliateCookie);
assert.equal(res.statusCode, 403, 'an affiliate session must not read another affiliate orders');

res = await request('/api/orders?action=record_affiliate_click', 'POST', { affiliateId: 'moayd6941' });
assert.equal(res.statusCode, 200, 'public referral clicks must be recorded through the server action');

res = await login({ affiliateId: 'Moayd6941', password: 'pass1234' });
assert.equal(res.statusCode, 200, 'a capitalised identifier must log in (mobile keyboards)');

res = await login({ affiliateId: '  MOAYD6941  ', password: 'pass1234' });
assert.equal(res.statusCode, 200, 'the identifier must be trimmed');

res = await login({ affiliateId: 'sara1234', password: 'secret' });
assert.equal(res.statusCode, 200, 'stored values with stray spaces must still match');

res = await login({ affiliateId: 'moayd6941', password: 'nope' });
assert.equal(res.statusCode, 401);
assert.equal(res.body.error, 'كلمة المرور غير صحيحة');

res = await login({ affiliateId: 'ghost0001', password: 'pass1234' });
assert.equal(res.statusCode, 404);
assert.match(res.body.error, /معرّف المسوق غير موجود/);

res = await login({ affiliateId: '   ', password: '' });
assert.equal(res.statusCode, 400);
assert.match(res.body.error, /أدخل معرّف المسوق/);

mode = 'error';
res = await login({ affiliateId: 'moayd6941', password: 'pass1234' });
assert.equal(res.statusCode, 500);
assert.match(res.body.error, /تعذّر التحقق من الحساب/);
mode = 'ok';

filters.length = 0;
await login({ affiliateId: 'sara1234', password: 'secret' });
assert.deepEqual(filters, ['ilike.sara1234', 'ilike.*sara1234*'],
  'the exact filter runs first and the substring fallback only after a miss');

// ── The public proxy must not become an account-takeover path ──
res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { password: 'hijacked' });
assert.equal(res.statusCode, 401, 'an unauthenticated caller must not change a password');
assert.match(res.body.error, /تسجيل دخول المسوق/);

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { status: 'inactive' });
assert.equal(res.statusCode, 401, 'an unauthenticated caller must not disable an account');

forwarded.length = 0;
res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { total_clicks: 7, updated_at: new Date().toISOString() });
assert.equal(res.statusCode, 401, 'client-side counter writes are no longer permitted');
assert.equal(forwarded.length, 0);

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { password: 'admin-reset' }, 'admin-pass');
assert.equal(res.statusCode, 200, 'the admin password reset must reach Supabase');
assert.match(JSON.parse(forwarded[forwarded.length - 1].body).password, /^scrypt\$/,
  'admin password resets must be hashed before reaching Supabase');

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { password: 'hijacked' }, 'wrong-admin');
assert.equal(res.statusCode, 403, 'a wrong admin password must not unlock sensitive fields');

res = await proxy('GET', 'affiliate_users?select=*', null);
assert.equal(res.statusCode, 401, 'unauthenticated reads of marketer accounts must be denied');

// ── Turnstile on login: missing secret fails closed; valid secret requires a valid token ──
delete process.env.TURNSTILE_SECRET_KEY;
res = await login({ affiliateId: 'moayd6941', password: 'pass1234' });
assert.equal(res.statusCode, 503, 'missing Turnstile secret must fail closed');
process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret';

res = await login({ affiliateId: 'moayd6941', password: 'pass1234', __withoutTurnstile: true });
assert.equal(res.statusCode, 400, 'login must require a human-verification token');
assert.match(res.body.error, /التحقق البشري/);

res = await login({ affiliateId: 'moayd6941', password: 'pass1234', turnstileToken: 'bad-token' });
assert.equal(res.statusCode, 400);
assert.match(res.body.error, /فشل التحقق البشري/);

res = await login({ affiliateId: 'moayd6941', password: 'pass1234', turnstileToken: 'good-token' });
assert.equal(res.statusCode, 200, 'a valid token must let the marketer in');

// Keep Turnstile configured for the remaining authenticated test requests.

// ── Six wrong passwords lock the account for a while ──
for (let attempt = 1; attempt <= 6; attempt++) {
  res = await login({ affiliateId: 'rate1234', password: `wrong-${attempt}` });
  assert.equal(res.statusCode, 401, `attempt ${attempt} must be rejected`);
  assert.equal(res.body.remainingAttempts, 6 - attempt, `attempt ${attempt} must report the remainder`);
}

res = await login({ affiliateId: 'rate1234', password: 'goodpass' });
assert.equal(res.statusCode, 429, 'the correct password is refused while locked');
assert.ok(res.body.retryAfterMinutes > 0);
assert.match(res.body.error, /تم تجاوز عدد المحاولات/);

// ── Password change from the marketer dashboard ──
forwarded.length = 0;
res = await request('/api/orders?action=change_affiliate_password', 'POST', {
  affiliateId: 'moayd6941',
  currentPassword: 'pass1234',
  newPassword: 'newpass123'
});
assert.equal(res.statusCode, 200, 'the marketer can change the password');
assert.equal(res.body.success, true);

const passwordPatch = forwarded.find((call) => call.method === 'PATCH' && call.href.includes('affiliate_users'));
assert.ok(passwordPatch, 'the new password must be written to Supabase');
assert.match(JSON.parse(passwordPatch.body).password, /^scrypt\$/,
  'password changes must store a scrypt hash, not plaintext');

res = await request('/api/orders?action=change_affiliate_password', 'POST', {
  affiliateId: 'moayd6941',
  currentPassword: 'not-the-current-one',
  newPassword: 'newpass123'
});
assert.equal(res.statusCode, 401);
assert.equal(res.body.error, 'كلمة المرور الحالية غير صحيحة');

res = await request('/api/orders?action=change_affiliate_password', 'POST', {
  affiliateId: 'moayd6941',
  currentPassword: 'pass1234',
  newPassword: '123'
});
assert.equal(res.statusCode, 400);
assert.match(res.body.error, /6 أحرف على الأقل/);

res = await request('/api/orders?action=change_affiliate_password', 'POST', {
  affiliateId: 'moayd6941',
  currentPassword: 'pass1234',
  newPassword: 'pass1234'
});
assert.equal(res.statusCode, 400);
assert.match(res.body.error, /مطابقة للحالية/);

res = await request('/api/orders?action=change_affiliate_password', 'POST', {
  affiliateId: 'ghost0001',
  currentPassword: 'whatever',
  newPassword: 'newpass123'
});
assert.equal(res.statusCode, 404);

// ── Registration keeps the same human verification ──
const signup = { name: 'Test User', email: 'new@example.com', phone: '249111222333', password: 'secret123' };

delete process.env.TURNSTILE_SECRET_KEY;
res = await request('/api/orders?action=register_affiliate', 'POST', { ...signup, turnstileToken: 'good-token' });
assert.equal(res.statusCode, 503, 'registration must fail closed when the Turnstile secret is missing');
process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret';

res = await request('/api/orders?action=register_affiliate', 'POST', { ...signup });
assert.equal(res.statusCode, 400, 'registration must require a token');
assert.match(res.body.error, /التحقق البشري/);

res = await request('/api/orders?action=register_affiliate', 'POST', { ...signup, turnstileToken: 'bad-token' });
assert.equal(res.statusCode, 400);
assert.match(res.body.error, /فشل التحقق البشري/);

forwarded.length = 0;
res = await request('/api/orders?action=register_affiliate', 'POST', { ...signup, turnstileToken: 'good-token' });
assert.equal(res.statusCode, 200, 'a valid token must create the account');
assert.equal(res.body.success, true);

const insert = forwarded.find((call) => call.method === 'POST' && call.href.endsWith('/rest/v1/affiliate_users'));
assert.ok(insert, 'the new marketer must be inserted');
assert.match(JSON.parse(insert.body).password, /^scrypt\$/,
  'registration must store a scrypt hash, not plaintext');
assert.equal('password' in res.body.affiliate, false, 'registration must not return password material');
assert.match(res.headers['Set-Cookie'] || '', /HttpOnly; Secure; SameSite=Lax/,
  'registration must establish the protected session cookie');
// ── Missing site-key configuration must be explicit, not silently replaced ──
process.env.TURNSTILE_SITE_KEY = '0xREALSITEKEY';
res = await request('/api/orders?action=get_turnstile_config', 'GET');
assert.equal(res.statusCode, 200);
assert.equal(res.body.siteKey, '0xREALSITEKEY');
assert.equal(res.body.testKey, false);
assert.equal(res.headers['Cache-Control'], 'no-store');

delete process.env.TURNSTILE_SITE_KEY;
res = await request('/api/orders?action=get_turnstile_config', 'GET');
assert.equal(res.statusCode, 503, 'missing site key must be reported as unavailable');
assert.equal(res.body.configured, false);

console.warn = silenceWarn;
console.log('affiliate login tests passed');
