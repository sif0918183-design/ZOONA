import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5000';
const PAGE = `${BASE}/p/blog-page_57.html`;
const AFFILIATE = {
  affiliate_id: 'moayd6941',
  name: 'معاذ',
  email: 'm@example.com',
  phone: '249000000000',
  total_clicks: 0,
  total_orders: 0
};

const server = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe']
});

let browser;

async function newPage() {
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });

  await page.route('**/*', async (route) => {
    const url = route.request().url();

    if (url.includes('action=login_affiliate')) {
      const body = JSON.parse(route.request().postData() || '{}');
      const id = String(body.affiliateId || '').trim().toLowerCase();
      const ok = id === AFFILIATE.affiliate_id && body.password === 'pass1234' && body.turnstileToken;
      return route.fulfill({
        status: ok ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(ok
          ? { success: true, affiliate: AFFILIATE }
          : { error: 'كلمة المرور غير صحيحة', remainingAttempts: 4 })
      });
    }

    if (url.includes('action=change_affiliate_password')) {
      const body = JSON.parse(route.request().postData() || '{}');
      const ok = body.currentPassword === 'pass1234' && String(body.newPassword || '').length >= 6;
      return route.fulfill({
        status: ok ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(ok
          ? { success: true, message: 'تم تغيير كلمة المرور بنجاح' }
          : { error: 'كلمة المرور الحالية غير صحيحة' })
      });
    }

    if (url.includes('action=get_turnstile_config')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ siteKey: '0xREALSITEKEY', testKey: false })
      });
    }

    if (url.includes('/api/orders?endpoint=')) {
      const endpoint = decodeURIComponent(url.split('endpoint=')[1]);
      const body = endpoint.startsWith('affiliate_users') ? [AFFILIATE] : [];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }

    if (url.startsWith(`${BASE}/`)) return route.continue();
    return route.abort();
  });

  // Cloudflare's script is not reachable from the test sandbox.
  await page.addInitScript(() => {
    window.__turnstileToken = 'test-token';
    window.__turnstileRenders = [];
    let widgets = 0;
    window.turnstile = {
      render(selector, options) {
        window.__turnstileRenders.push({ selector, sitekey: options && options.sitekey });
        const container = document.querySelector(selector);
        if (container) container.innerHTML = '<div class="fake-turnstile">verified</div>';
        return ++widgets;
      },
      getResponse() { return window.__turnstileToken; },
      reset() {},
      remove() {}
    };
  });

  return page;
}

async function waitForDashboard(page) {
  await page.waitForFunction(() => document.getElementById('dashboard').classList.contains('active'), { timeout: 15000 });
}

async function login(page, id, password) {
  await page.fill('#loginId', id);
  await page.fill('#loginPassword', password);
  await page.click('#loginForm button[type=submit]');
}

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (chunk) => {
      if (String(chunk).includes('Server running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  });

  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });

  const page = await newPage();
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });

  // 1) Mobile keyboards must not capitalise or autocorrect the identifier.
  assert.equal(await page.locator('#loginId').getAttribute('autocapitalize'), 'none');
  assert.equal(await page.locator('#loginId').getAttribute('autocorrect'), 'off');
  assert.equal(await page.locator('#loginId').getAttribute('dir'), 'ltr');
  assert.equal(await page.locator('#loginId').getAttribute('autocomplete'), 'username');

  // 2) The login form renders its own human-verification widget with the site key
  //    from the config endpoint (never Cloudflare's test key).
  await page.waitForSelector('#loginTurnstile .fake-turnstile', { timeout: 15000 });
  await page.waitForSelector('#turnstileContainer .fake-turnstile', { state: 'attached', timeout: 15000 });
  const renders = await page.evaluate(() => window.__turnstileRenders);
  assert.deepEqual(renders.map((entry) => entry.sitekey), ['0xREALSITEKEY', '0xREALSITEKEY'],
    'both widgets must use the configured site key');

  // 3) Without a token the form refuses to call the API.
  await page.evaluate(() => { window.__turnstileToken = ''; });
  await login(page, 'moayd6941', 'pass1234');
  await page.waitForSelector('#loginMessage .message.error', { timeout: 15000 });
  assert.match(await page.locator('#loginMessage').textContent(), /التحقق البشري/);
  assert.equal(await page.evaluate(() => document.getElementById('dashboard').classList.contains('active')), false);

  // 4) A capitalised identifier with stray spaces logs in once the challenge is solved.
  await page.evaluate(() => { window.__turnstileToken = 'test-token'; });
  await login(page, '  Moayd6941 ', 'pass1234');
  await waitForDashboard(page);

  const session = await page.evaluate(() => JSON.parse(localStorage.getItem('affiliate_session')));
  assert.equal(session.id, AFFILIATE.affiliate_id);
  assert.ok(session.lastSeen, 'the session must record activity for the sliding window');

  // 5) The dashboard lets the marketer change the password.
  await page.click('button[onclick="togglePasswordCard()"]');
  await page.waitForSelector('#passwordCard', { state: 'visible', timeout: 15000 });

  await page.fill('#currentPassword', 'pass1234');
  await page.fill('#newPassword', 'newpass123');
  await page.fill('#confirmPassword', 'newpass123');
  await page.click('#passwordCard button.btn-primary');
  await page.waitForFunction(
    () => document.getElementById('passwordMessage').textContent.includes('تم تغيير كلمة المرور'),
    { timeout: 15000 }
  );

  // 6) A mismatched confirmation never reaches the API.
  await page.fill('#currentPassword', 'pass1234');
  await page.fill('#newPassword', 'newpass123');
  await page.fill('#confirmPassword', 'different');
  await page.click('#passwordCard button.btn-primary');
  await page.waitForFunction(
    () => document.getElementById('passwordMessage').textContent.includes('غير متطابقتين'),
    { timeout: 15000 }
  );

  // 7) Reloading keeps the marketer signed in.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForDashboard(page);

  // 8) 100 idle days end the session.
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('affiliate_session'));
    stored.lastSeen = new Date(Date.now() - 100 * 86400000).toISOString();
    localStorage.setItem('affiliate_session', JSON.stringify(stored));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('authContainer').classList.contains('active'), { timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('affiliate_session')), null,
    'an expired session must be cleared');

  // 9) Sessions created before this change (loginTime only) keep working and get upgraded.
  await page.evaluate(() => {
    localStorage.setItem('affiliate_session', JSON.stringify({
      id: 'moayd6941',
      name: 'معاذ',
      loginTime: new Date(Date.now() - 10 * 86400000).toISOString()
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForDashboard(page);
  const upgraded = await page.evaluate(() => JSON.parse(localStorage.getItem('affiliate_session')));
  assert.ok(upgraded.lastSeen, 'legacy sessions must be upgraded to the sliding window');

  // 10) A wrong password shows an Arabic message with the remaining attempts.
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#loginTurnstile .fake-turnstile', { timeout: 15000 });
  await login(page, 'moayd6941', 'wrong-password');
  await page.waitForSelector('#loginMessage .message.error', { timeout: 15000 });
  const wrongPasswordText = await page.locator('#loginMessage').textContent();
  assert.match(wrongPasswordText, /كلمة المرور غير صحيحة/);
  assert.match(wrongPasswordText, /المحاولات المتبقية: 4/);

  await page.close();
  console.log('affiliate session Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
