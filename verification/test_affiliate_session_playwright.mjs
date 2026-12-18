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
      const ok = id === AFFILIATE.affiliate_id && body.password === 'pass1234';
      return route.fulfill({
        status: ok ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(ok
          ? { success: true, affiliate: AFFILIATE }
          : { error: 'كلمة المرور غير صحيحة' })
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

  return page;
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

  // 2) A capitalised identifier with stray spaces still logs in.
  await page.fill('#loginId', '  Moayd6941 ');
  await page.fill('#loginPassword', 'pass1234');
  await page.click('#loginForm button[type=submit]');
  await page.waitForFunction(() => document.getElementById('dashboard').classList.contains('active'), { timeout: 15000 });

  const session = await page.evaluate(() => JSON.parse(localStorage.getItem('affiliate_session')));
  assert.equal(session.id, AFFILIATE.affiliate_id);
  assert.ok(session.lastSeen, 'the session must record activity for the sliding window');

  // 3) Reloading keeps the marketer signed in.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('dashboard').classList.contains('active'), { timeout: 15000 });

  // 4) 100 idle days end the session.
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('affiliate_session'));
    stored.lastSeen = new Date(Date.now() - 100 * 86400000).toISOString();
    localStorage.setItem('affiliate_session', JSON.stringify(stored));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('authContainer').classList.contains('active'), { timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('affiliate_session')), null,
    'an expired session must be cleared');

  // 5) Sessions created before this change (loginTime only) keep working and get upgraded.
  await page.evaluate(() => {
    localStorage.setItem('affiliate_session', JSON.stringify({
      id: 'moayd6941',
      name: 'معاذ',
      loginTime: new Date(Date.now() - 10 * 86400000).toISOString()
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('dashboard').classList.contains('active'), { timeout: 15000 });
  const upgraded = await page.evaluate(() => JSON.parse(localStorage.getItem('affiliate_session')));
  assert.ok(upgraded.lastSeen, 'legacy sessions must be upgraded to the sliding window');

  // 6) A wrong password shows an Arabic message instead of the raw API error.
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.fill('#loginId', 'moayd6941');
  await page.fill('#loginPassword', 'wrong-password');
  await page.click('#loginForm button[type=submit]');
  await page.waitForSelector('#loginMessage .message.error', { timeout: 15000 });
  assert.match(await page.locator('#loginMessage').textContent(), /كلمة المرور غير صحيحة/);

  await page.close();
  console.log('affiliate session Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
