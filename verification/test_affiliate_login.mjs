import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.SUPABASE_URL = 'https://project.supabase.co';
process.env.SUPABASE_KEY = 'anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';

const table = [
  { id: 1, affiliate_id: 'moayd6941', name: 'معاذ', email: 'm@example.com', phone: '249000000000', password: 'pass1234', total_clicks: 3, total_orders: 1 },
  { id: 2, affiliate_id: 'sara1234 ', name: 'سارة', password: ' secret ', total_clicks: 0, total_orders: 0 }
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

  if (mode === 'error') return jsonRes({ error: 'boom' }, 500);
  if (href.includes('/rest/v1/admin_settings')) {
    return jsonRes([{ value: crypto.createHash('sha256').update('admin-pass').digest('hex') }]);
  }
  if (!href.includes('/rest/v1/affiliate_users')) return jsonRes([]);

  const parsed = new URL(href);
  const filter = parsed.searchParams.get('affiliate_id');

  if (method === 'PATCH') {
    return jsonRes([{ ...table[0], ...JSON.parse(init.body || '{}') }]);
  }
  if (!filter) return jsonRes(table.map((row) => ({ ...row })));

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

function request(url, method, body) {
  const res = makeRes();
  return handler({
    method,
    url,
    headers: { host: '127.0.0.1:5000', origin: 'https://zoonasd.com' },
    body,
    socket: {}
  }, res).then(() => res);
}

const login = (payload) => request('/api/orders?action=login_affiliate', 'POST', payload);
const proxy = (method, endpoint, body, adminPassword) =>
  request(
    `/api/orders?endpoint=${encodeURIComponent(endpoint)}` +
      (adminPassword ? `&adminPassword=${encodeURIComponent(adminPassword)}` : ''),
    method,
    body
  );

const silenceWarn = console.warn;
console.warn = () => {};

// ── Login ──
let res = await login({ affiliateId: 'moayd6941', password: 'pass1234' });
assert.equal(res.statusCode, 200, 'exact credentials must log in');
assert.equal(res.body.success, true);
assert.equal(res.body.affiliate.affiliate_id, 'moayd6941');
assert.equal('password' in res.body.affiliate, false, 'the password must never be returned');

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
assert.equal(res.statusCode, 403, 'a public caller must not change a password');
assert.match(res.body.error, /غير مسموح بتعديل هذه الحقول/);
assert.deepEqual(res.body.details.fields, ['password']);

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { status: 'inactive' });
assert.equal(res.statusCode, 403, 'a public caller must not disable an account');

forwarded.length = 0;
res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { total_clicks: 7, updated_at: new Date().toISOString() });
assert.equal(res.statusCode, 200, 'counter bumps stay public for the dashboard');
assert.equal(forwarded.length, 1);
assert.equal(forwarded[0].method, 'PATCH');

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { password: 'admin-reset' }, 'admin-pass');
assert.equal(res.statusCode, 200, 'the admin password reset must reach Supabase');

res = await proxy('PATCH', 'affiliate_users?affiliate_id=eq.moayd6941', { password: 'hijacked' }, 'wrong-admin');
assert.equal(res.statusCode, 403, 'a wrong admin password must not unlock sensitive fields');

res = await proxy('GET', 'affiliate_users?select=*', null);
assert.equal(res.statusCode, 200);
assert.equal(res.body.length, table.length);
assert.equal(res.body.some((row) => 'password' in row), false,
  'public reads must never include passwords');

console.warn = silenceWarn;
console.log('affiliate login tests passed');
