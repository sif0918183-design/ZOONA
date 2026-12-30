import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5000';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const products = [{
  id: 1,
  name: 'منتج متعدد الصور',
  category: 'تجميل',
  price: 150,
  old_price: 180,
  discount: 17,
  description: 'وصف',
  warehouse: 'الخرطوم',
  warehouse_note: '',
  is_out_of_stock: false,
  is_hidden: false,
  image: 'https://ik.imagekit.io/zoona/1.jpg',
  image_file_id: 'file-1',
  additional_images: [
    { url: 'https://ik.imagekit.io/zoona/2.jpg', fileId: 'file-2' },
    { url: 'https://ik.imagekit.io/zoona/3.jpg', fileId: 'file-3' }
  ],
  delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
}];

function jsonResponse(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe']
});

let browser;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (chunk) => {
      if (String(chunk).includes('Server running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on('error', reject);
  });

  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });

  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  let patchedBody = null;
  let bulkBody = null;
  const patchedBodies = [];
  let parseRequestBody = null;

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${BASE}/api/admin-products`)) {
      if (route.request().method() === 'PATCH') {
        patchedBody = JSON.parse(route.request().postData());
        patchedBodies.push(patchedBody);
        return route.fulfill({ status: 204, body: '' });
      }
      if (route.request().method() === 'POST') {
        const body = JSON.parse(route.request().postData());
        if (url.includes('action=parse-prices')) {
          parseRequestBody = body;
          return route.fulfill(jsonResponse({
            engine: 'groq',
            model: 'test-model',
            matches: [{ id: products[0].id, price: 123000, name: products[0].name }],
            unmatched: []
          }));
        }
        bulkBody = body;
        return route.fulfill(jsonResponse({ success: true, updated: 3, percent: 20, stock_qty: 7 }));
      }
      return route.fulfill(jsonResponse(products));
    }
    if (url.startsWith(`${BASE}/api/orders`)) {
      const endpoint = decodeURIComponent(new URL(url).searchParams.get('endpoint') || '');
      if (endpoint.startsWith('products')) return route.fulfill(jsonResponse(products));
      return route.fulfill(jsonResponse([]));
    }
    if (url.startsWith(`${BASE}/`)) {
      return route.continue();
    }
    if (url.startsWith('https://ik.imagekit.io/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    return route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('admin_auth', JSON.stringify({
      auth: '1',
      password: 'test-password',
      expiry: Date.now() + 86400000
    }));
  });

  await page.goto(`${BASE}/p/admin-productsm.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.prod-card', { timeout: 15000 });
  await page.locator('.prod-card .edit-btn').click();
  await page.waitForSelector('#formModal.show');
  assert.equal(await page.locator('#imgGallery .img-gallery-item').count(), 3);
  assert.equal(await page.locator('#imgGallery .img-gallery-item.primary').count(), 1);

  // Make the second image primary.
  await page.locator('#imgGallery .img-gallery-item').nth(1).locator('button[title="تعيين كرئيسية"]').click();
  const primarySrc = await page.locator('#imgGallery .img-gallery-item.primary img').getAttribute('src');
  assert.match(primarySrc, /2\.jpg/);

  // Remove the last image.
  await page.locator('#imgGallery .img-gallery-item').nth(2).locator('button[title="حذف"]').click();
  assert.equal(await page.locator('#imgGallery .img-gallery-item').count(), 2);

  // A percentage sets the struck-through price and never the selling price.
  await page.locator('#fPrice').fill('1000');
  await page.locator('#fDiscount').fill('20');
  assert.equal(await page.locator('#fOldPrice').inputValue(), '1250');
  assert.equal(await page.locator('#fPrice').inputValue(), '1000');
  await page.locator('#fStock').fill('4');
  await page.locator('#fSold').fill('11');

  // The kids category exists in the storefront nav, so the form must offer it too.
  assert.equal(await page.locator('#fCategory option[value="مستلزمات الأطفال"]').count(), 1, 'kids category is in the primary list');
  assert.equal(await page.locator('#fCategory2 option[value="مستلزمات الأطفال"]').count(), 1, 'kids category is in the secondary list');
  await page.locator('#fCategory').selectOption('مستلزمات الأطفال');
  assert.equal(await page.locator('#fCategory').inputValue(), 'مستلزمات الأطفال');

  // Save and verify the payload carries the primary image and the remaining extra.
  await page.locator('#formSubmitBtn').click();
  await page.waitForSelector('#formModal', { state: 'hidden', timeout: 15000 });
  assert.ok(patchedBody, 'PATCH payload was sent');
  assert.match(patchedBody.image, /2\.jpg/);
  assert.equal(patchedBody.image_file_id, 'file-2');
  assert.equal(patchedBody.additional_images.length, 1);
  assert.match(patchedBody.additional_images[0].url, /1\.jpg/);
  assert.equal(patchedBody.price, 1000);
  assert.equal(patchedBody.discount, 20);
  assert.equal(patchedBody.old_price, 1250);
  assert.equal(patchedBody.stock_qty, 4);
  assert.equal(patchedBody.sold_count, 11);
  assert.equal(patchedBody.is_out_of_stock, false);
  assert.equal(patchedBody.category, 'مستلزمات الأطفال', 'the kids category is saved as-is');

  // ── Bulk warehouse updates keep price edits and delivery cities apart ──
  page.on('dialog', (dialog) => dialog.accept());
  patchedBodies.length = 0;

  await page.locator('.bulk-header').click();
  await page.waitForSelector('#bulkBody', { state: 'visible', timeout: 10000 });
  await page.selectOption('#bulkWarehouseSelect', 'الخرطوم');
  await page.waitForSelector('#bulkPricesSection', { state: 'visible', timeout: 10000 });
  assert.match(await page.locator('#bulkCitiesStatus').innerText(), /لم تعدّل المدن/);

  // 1. Free-form text: the server parser decides the price.
  await page.locator('#bulkPasteArea').fill('منتج متعدد الصور بسعر 123الف عموله 20الف (متوفر في الخرطوم)');
  await page.locator('#bulkPricesBtn').click();
  await page.waitForFunction(() => {
    const el = document.getElementById('bulkParsingSummary');
    return el && el.style.display !== 'none' && /(تم|لم يتم) مطابقة/.test(el.textContent);
  }, { timeout: 15000 });
  assert.ok(parseRequestBody, 'the parser endpoint was called');
  assert.equal(parseRequestBody.adminPassword, 'test-password');
  assert.equal(parseRequestBody.products[0].id, products[0].id, 'the warehouse catalog is sent to the parser');
  assert.match(await page.locator('#bulkParsingSummary').innerText(), /Groq/);
  assert.match(await page.locator(`#bulk-row-${products[0].id}`).innerText(), /123,000/, 'the proposed price is shown before saving');

  await page.locator('#bulkConfirmBtn').click();
  await page.waitForFunction(() => document.getElementById('bulkConfirmBtn') && !document.getElementById('bulkConfirmBtn').disabled, { timeout: 20000 });
  await sleep(400);
  assert.equal(patchedBodies.length, 1, 'one product was patched');
  assert.equal(patchedBodies[0].price, 123000);
  assert.equal(patchedBodies[0].delivery_cities, undefined, 'a text price update must not rewrite delivery cities');

  // 2. Percentage update: prices only, again without touching the cities.
  patchedBodies.length = 0;
  await page.selectOption('#bulkWarehouseSelect', 'الخرطوم');
  await page.locator('#bulkPercentInput').fill('10');
  await page.locator('button[onclick="activatePercentPriceUpdate()"]').click();
  await page.waitForSelector('#bulkParsingSummary', { state: 'visible' });
  await page.locator('#bulkConfirmBtn').click();
  await page.waitForFunction(() => document.getElementById('bulkConfirmBtn') && !document.getElementById('bulkConfirmBtn').disabled, { timeout: 20000 });
  await sleep(400);
  assert.ok(patchedBodies.length >= 1);
  assert.ok(patchedBodies.every((body) => body.delivery_cities === undefined), 'a percentage update must not rewrite delivery cities');

  // 3. Editing a city is the only thing that sends the cities.
  patchedBodies.length = 0;
  await page.selectOption('#bulkWarehouseSelect', 'الخرطوم');
  await page.locator('#bulkNewCodCity').fill('امدرمان');
  await page.locator('#bulkNewCodPrice').fill('50');
  await page.locator('button[onclick="addBulkDeliveryCity(\'cod\')"]').click();
  assert.match(await page.locator('#bulkCitiesStatus').innerText(), /تم تعديل المدن/);
  await page.locator('#bulkConfirmBtn').click();
  await page.waitForFunction(() => document.getElementById('bulkConfirmBtn') && !document.getElementById('bulkConfirmBtn').disabled, { timeout: 20000 });
  await sleep(400);
  assert.ok(patchedBodies.length >= 1);
  const citiesPayload = patchedBodies.find((body) => Array.isArray(body.delivery_cities));
  assert.ok(citiesPayload, 'an explicit city edit does send delivery cities');
  assert.ok(citiesPayload.delivery_cities.some((city) => city.name === 'امدرمان'));

  // Warehouse-wide discount from the control panel.
  await page.close();
  const controlPage = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  controlPage.on('dialog', (dialog) => dialog.accept());
  await controlPage.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${BASE}/api/admin-products`)) {
      if (route.request().method() === 'POST') {
        bulkBody = JSON.parse(route.request().postData());
        return route.fulfill(jsonResponse({ success: true, updated: 3, percent: 20 }));
      }
      return route.fulfill(jsonResponse(products));
    }
    if (url.startsWith(`${BASE}/api/orders`)) {
      const endpoint = decodeURIComponent(new URL(url).searchParams.get('endpoint') || '');
      if (endpoint.startsWith('products')) return route.fulfill(jsonResponse(products));
      return route.fulfill(jsonResponse([]));
    }
    if (url.startsWith(`${BASE}/`)) return route.continue();
    if (url.startsWith('https://ik.imagekit.io/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    return route.abort();
  });
  await controlPage.addInitScript(() => {
    localStorage.setItem('admin_auth', JSON.stringify({
      auth: '1',
      password: 'test-password',
      expiry: Date.now() + 86400000
    }));
  });
  await controlPage.goto(`${BASE}/p/admin-controlm.html`, { waitUntil: 'domcontentloaded' });
  await controlPage.evaluate(() => showTab('products'));
  controlPage.on('pageerror', (err) => console.error('PAGE ERROR:', err.message));
  await controlPage.waitForSelector('#products-tab button:has-text("خصم على المستودع")', { timeout: 15000 });
  await controlPage.locator('#products-tab button:has-text("خصم على المستودع")').click();
  await controlPage.waitForSelector('#bulkDiscountModal', { state: 'visible', timeout: 10000 });
  assert.equal(await controlPage.locator('#bulkDiscountModal .pct-chip').count(), 5);
  await controlPage.locator('#bulkDiscountModal .pct-chip[data-pct="20"]').click();
  assert.equal(await controlPage.locator('#bulkDiscountPercent').inputValue(), '20');
  await controlPage.locator('#bulkDiscountModal button:has-text("تطبيق الخصم")').click();
  await controlPage.waitForFunction(() => {
    const el = document.getElementById('bulkDiscountMessage');
    return el && el.textContent.includes('تم تطبيق');
  }, { timeout: 15000 });
  assert.deepEqual(bulkBody, { percent: 20, warehouse: null });

  // Orders prepared by an AI assistant are labelled in the orders table.
  await controlPage.close();
  const ordersPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const ORDERS = [
    {
      order_id: 'ZOONA-AI-1',
      name: 'أحمد',
      phone: '0912345678',
      affiliate_id: 'direct',
      city: 'الخرطوم',
      total_amount: 320,
      shipping_cost: 20,
      status: 'new',
      source: 'chatgpt',
      created_at: '2026-12-20T10:00:00+00:00',
      order_products: [{ product_id: 1, product_name: 'منتج تجريبي', quantity: 2, price: 150 }]
    },
    {
      order_id: 'ZOONA-DIRECT-2',
      name: 'سارة',
      phone: '0999999999',
      affiliate_id: 'direct',
      city: 'الخرطوم',
      total_amount: 150,
      shipping_cost: 20,
      status: 'new',
      created_at: '2026-12-20T11:00:00+00:00',
      order_products: [{ product_id: 1, product_name: 'منتج تجريبي', quantity: 1, price: 150 }]
    }
  ];

  await ordersPage.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${BASE}/api/orders`)) {
      const endpoint = decodeURIComponent(new URL(url).searchParams.get('endpoint') || '');
      if (endpoint.startsWith('orders')) return route.fulfill(jsonResponse(ORDERS));
      if (endpoint.startsWith('products')) return route.fulfill(jsonResponse(products));
      return route.fulfill(jsonResponse([]));
    }
    if (url.startsWith(`${BASE}/api/admin-products`)) return route.fulfill(jsonResponse(products));
    if (url.startsWith(`${BASE}/`)) return route.continue();
    if (url.startsWith('https://ik.imagekit.io/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    return route.abort();
  });
  await ordersPage.addInitScript(() => {
    localStorage.setItem('admin_auth', JSON.stringify({
      auth: '1',
      password: 'test-password',
      expiry: Date.now() + 86400000
    }));
  });
  await ordersPage.goto(`${BASE}/p/admin-controlm.html`, { waitUntil: 'domcontentloaded' });
  await ordersPage.evaluate(() => showTab('orders'));
  await ordersPage.waitForSelector('#ordersBody tr', { timeout: 15000 });
  const aiRow = ordersPage.locator('#ordersBody tr', { hasText: 'ZOONA-AI-1' });
  const directRow = ordersPage.locator('#ordersBody tr', { hasText: 'ZOONA-DIRECT-2' });
  assert.equal(await aiRow.locator('.order-source-badge').count(), 1, 'the AI order is labelled');
  assert.match(await aiRow.locator('.order-source-badge').textContent(), /عبر ChatGPT/);
  assert.equal(await directRow.locator('.order-source-badge').count(), 0, 'a direct order has no label');
  await ordersPage.close();

  // A promo message can carry a copy button (coupon code) set from the panel.
  const promoPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const PROMO_ROW = {
    id: 7,
    public_id: 'promo-7',
    title: '🎁 كوبون خصم خاص',
    body: 'استخدم الكود عند إتمام الطلب.',
    copy_label: 'كوبون الخصم',
    copy_code: 'D07',
    delay_seconds: 10,
    priority: 5,
    repeat_policy: 'once',
    is_active: true,
    state_version: 1
  };
  let savedPromo = null;
  await promoPage.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${BASE}/api/orders`)) {
      const endpoint = decodeURIComponent(new URL(url).searchParams.get('endpoint') || '');
      if (endpoint.startsWith('promo_messages')) {
        if (route.request().method() === 'POST' || route.request().method() === 'PATCH') {
          savedPromo = JSON.parse(route.request().postData() || '{}');
          return route.fulfill(jsonResponse([{ ...PROMO_ROW, ...savedPromo }]));
        }
        return route.fulfill(jsonResponse([PROMO_ROW]));
      }
      return route.fulfill(jsonResponse([]));
    }
    if (url.startsWith(`${BASE}/`)) return route.continue();
    return route.abort();
  });
  await promoPage.addInitScript(() => {
    localStorage.setItem('admin_auth', JSON.stringify({
      auth: '1',
      password: 'test-password',
      expiry: Date.now() + 86400000
    }));
  });
  await promoPage.goto(`${BASE}/p/admin-controlm.html`, { waitUntil: 'domcontentloaded' });
  await promoPage.evaluate(() => showTab('promos'));
  await promoPage.waitForSelector('#promosBody tr', { timeout: 15000 });
  const promoRow = promoPage.locator('#promosBody tr').first();
  assert.match(await promoRow.textContent(), /كوبون الخصم/);
  assert.match(await promoRow.textContent(), /D07/);

  await promoRow.locator('button[title="تعديل"]').click();
  await promoPage.waitForSelector('#promoModal', { state: 'visible', timeout: 10000 });
  assert.equal(await promoPage.locator('#promoCopyLabel').inputValue(), 'كوبون الخصم');
  assert.equal(await promoPage.locator('#promoCopyCode').inputValue(), 'D07');
  assert.equal(await promoPage.locator('#promoPreviewCopy').isVisible(), true);

  await promoPage.fill('#promoCopyLabel', 'كود الخصم');
  await promoPage.fill('#promoCopyCode', 'D08');
  await promoPage.evaluate(() => previewPromo());
  assert.equal((await promoPage.locator('#promoPreviewCopyLabel').innerText()).trim(), 'كود الخصم');
  assert.equal((await promoPage.locator('#promoPreviewCopyCode').innerText()).trim(), 'D08');

  await promoPage.locator('#promoForm button[type="submit"]').click();
  await promoPage.waitForFunction(() => document.getElementById('promoModal').style.display === 'none', { timeout: 15000 });
  assert.equal(savedPromo.copy_label, 'كود الخصم');
  assert.equal(savedPromo.copy_code, 'D08');
  await promoPage.close();

  console.log('admin UI Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
