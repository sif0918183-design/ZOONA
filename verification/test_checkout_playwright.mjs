import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5000';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function jsonResponse(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

function product(price, isOutOfStock = false) {
  return {
    id: 1,
    name: 'منتج تجريبي',
    price,
    image: 'https://ik.imagekit.io/zoona/1.jpg',
    additional_images: [],
    category: 'تجميل',
    warehouse: 'الخرطوم',
    is_out_of_stock: isOutOfStock,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  };
}

function successQuote(total) {
  return {
    success: true,
    order_id: 'ZOONA-TEST-1',
    total_amount: total,
    original_total: total,
    shipping_cost: 20,
    discount_amount: 0,
    coupon: null,
    city_type: 'cod',
    payment_type: 'دفع عند الاستلام',
    items: [{ product_id: 1, product_name: 'منتج تجريبي', price: total - 20, quantity: 1, warehouse: 'الخرطوم' }],
    warehouse_selections: [{ warehouse: 'الخرطوم', city: 'الخرطوم', type: 'cod', shipping: 20 }]
  };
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

  async function newCheckoutPage({
    price,
    isOutOfStock = false,
    checkoutResponses = [],
    path = '/p/e.html',
    initialCart = [{ id: 1, name: 'منتج تجريبي', price: 100, quantity: 1, image: 'https://ik.imagekit.io/zoona/1.jpg' }],
    cartLinkResponse = { valid: true, items: [{ id: 1, quantity: 3 }], source: 'claude' },
    userAgent = null
  }) {
    const page = await browser.newPage({
      viewport: { width: 420, height: 1000 },
      ...(userAgent ? { userAgent } : {})
    });
    let checkoutCall = 0;
    const checkoutBodies = [];
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (url.startsWith(`${BASE}/api/products`)) {
        const ids = (new URL(url).searchParams.get('ids') || '1').split(',').map(Number).filter(Boolean);
        return route.fulfill(jsonResponse(ids.map((id) => ({ ...product(price, isOutOfStock), id }))));
      }
      if (url.startsWith(`${BASE}/api/cart-link`)) {
        return route.fulfill(jsonResponse(cartLinkResponse));
      }
      if (url.startsWith(`${BASE}/api/checkout`)) {
        checkoutBodies.push(JSON.parse(route.request().postData() || '{}'));
        const response = checkoutResponses[Math.min(checkoutCall, checkoutResponses.length - 1)];
        checkoutCall += 1;
        return route.fulfill(jsonResponse(response.body, response.status));
      }
      if (url.startsWith(`${BASE}/api/orders`)) {
        return route.fulfill(jsonResponse(route.request().method() === 'GET' ? [] : {}));
      }
      if (url.startsWith(`${BASE}/`)) {
        return route.continue();
      }
      if (url.startsWith('https://ik.imagekit.io/')) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      }
      if (url.startsWith('https://cdnjs.cloudflare.com/') || url.startsWith('https://fonts.')) {
        // jsPDF for the invoice PDF; the rest stays offline.
        return route.continue();
      }
      return route.abort();
    });

    await page.addInitScript((items) => {
      localStorage.clear();
      localStorage.setItem('cartItems', JSON.stringify(items));
      localStorage.setItem('userInfo', JSON.stringify({}));
    }, initialCart);

    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
    page.checkoutBodies = checkoutBodies;
    return page;
  }

  async function fillForm(page) {
    await page.fill('#name', 'أحمد');
    await page.fill('#phone', '0912345678');
    await page.fill('#address', 'الخرطوم - شارع النيل');
    await page.selectOption('.warehouse-city-selector', 'cod_الخرطوم');
  }

  // 1) The stale cart price is replaced by the DB price before checkout.
  let page = await newCheckoutPage({ price: 150, checkoutResponses: [{ status: 200, body: successQuote(170) }] });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  let notice = await page.locator('#checkoutPriceNotice').textContent();
  assert.match(notice, /150/);
  assert.match(await page.locator('#productsList').textContent(), /السعر: 150/);
  const storedCart = await page.evaluate(() => JSON.parse(localStorage.getItem('cartItems')));
  assert.equal(storedCart[0].price, 150);
  assert.equal(await page.locator('#submitBtn').isDisabled(), false);

  // 2) A valid submit uses the server response and enables the PDF.
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  const pdfData = await page.locator('#downloadPDF').getAttribute('data-order');
  assert.equal(JSON.parse(pdfData).total, 170);
  await page.close();

  // 2b) The invoice button offers «فتح صورة» or «تنزيل PDF» in place, with no page.
  page = await newCheckoutPage({ price: 150, checkoutResponses: [{ status: 200, body: successQuote(170) }] });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  assert.match(await page.locator('#downloadPDF').innerText(), /الفاتورة المبدئية/);
  assert.match(await page.locator('.proforma-note').innerText(), /فاتورة مبدئية رسمية/);
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });

  await page.evaluate(() => document.getElementById('downloadPDF').click());
  await page.waitForSelector('.zi-sheet-modal', { timeout: 10000 });
  assert.match(await page.locator('.zi-sheet-modal').innerText(), /فتح صورة/);
  assert.match(await page.locator('.zi-sheet-modal').innerText(), /تنزيل PDF/);

  // صورة: one full-size picture the customer can screenshot.
  await page.locator('.zi-sheet-modal [data-choice="image"]').click();
  await page.waitForSelector('.zi-viewer img', { timeout: 15000 });
  const shot = await page.locator('.zi-viewer img').evaluate((img) => ({
    width: img.naturalWidth,
    height: img.naturalHeight
  }));
  assert.ok(shot.width >= 900 && shot.height > shot.width, 'the invoice image is drawn and phone-tall');
  await page.locator('.zi-viewer .zi-close').click();
  await page.waitForSelector('.zi-overlay', { state: 'detached', timeout: 5000 });

  // PDF: a direct download, no window is opened.
  await page.evaluate(() => document.getElementById('downloadPDF').click());
  await page.waitForSelector('.zi-sheet-modal', { timeout: 10000 });
  const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
  await page.locator('.zi-sheet-modal [data-choice="pdf"]').click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'ZOONA-TEST-1.pdf');
  await page.close();

  // 2c) Inside the Android WebView the image option still works (the PDF cannot be
  // saved there, which is why the picture exists).
  const webviewUA = 'Mozilla/5.0 (Linux; Android 13; SM-A135F; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36';
  page = await newCheckoutPage({ price: 150, checkoutResponses: [{ status: 200, body: successQuote(170) }], userAgent: webviewUA });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  await page.evaluate(() => document.getElementById('downloadPDF').click());
  await page.waitForSelector('.zi-sheet-modal', { timeout: 10000 });
  await page.locator('.zi-sheet-modal [data-choice="image"]').click();
  await page.waitForSelector('.zi-viewer img', { timeout: 15000 });
  assert.ok(await page.locator('.zi-viewer img').evaluate((img) => img.naturalWidth >= 900));
  await page.locator('.zi-viewer .zi-close').click();
  await page.close();

  // 3) Out-of-stock items block the submit button.
  page = await newCheckoutPage({ price: 150, isOutOfStock: true });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  notice = await page.locator('#checkoutPriceNotice').textContent();
  assert.match(notice, /نفدت/);
  assert.equal(await page.locator('#submitBtn').isDisabled(), true);
  await page.close();

  // 4) A server price change is confirmed and the order is retried.
  page = await newCheckoutPage({
    price: 150,
    checkoutResponses: [
      {
        status: 409,
        body: {
          error: 'PRICE_CHANGED',
          message: 'Price changed',
          quote: {
            total_amount: 220,
            original_total: 220,
            shipping_cost: 20,
            discount_amount: 0,
            coupon: null,
            items: [{ product_id: 1, product_name: 'منتج تجريبي', price: 200, quantity: 1, warehouse: 'الخرطوم' }],
            warehouse_selections: [{ warehouse: 'الخرطوم', city: 'الخرطوم', type: 'cod', shipping: 20 }]
          }
        }
      },
      { status: 200, body: successQuote(220) }
    ]
  });
  page.on('dialog', async (dialog) => { await dialog.accept(); });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  const retryData = JSON.parse(await page.locator('#downloadPDF').getAttribute('data-order'));
  assert.equal(retryData.total, 220);
  await page.close();

  // 5) A plain assistant link fills the basket and is tagged as ChatGPT.
  page = await newCheckoutPage({
    price: 150,
    path: '/p/e.html?items=1x2&src=chatgpt',
    initialCart: [],
    checkoutResponses: [{ status: 200, body: successQuote(320) }]
  });
  await page.waitForSelector('#assistantBanner', { state: 'visible', timeout: 15000 });
  assert.match(await page.locator('#assistantBannerText').textContent(), /ChatGPT/);
  const prefilled = await page.evaluate(() => JSON.parse(localStorage.getItem('cartItems')));
  assert.equal(prefilled.length, 1);
  assert.equal(prefilled[0].id, 1);
  assert.equal(prefilled[0].quantity, 2);
  assert.equal(await page.evaluate(() => window.location.search), '?src=chatgpt', 'items is stripped, src stays for attribution');
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  assert.equal(page.checkoutBodies.at(-1).source, 'chatgpt', 'the order carries the assistant tag');
  await page.close();

  // 6) A signed token is verified by the server and keeps its own source.
  page = await newCheckoutPage({
    price: 150,
    path: '/p/e.html?c=signed-token-value',
    initialCart: [{ id: 2, name: 'منتج قديم', price: 50, quantity: 1, affiliateId: 'AFF-9' }],
    checkoutResponses: [{ status: 200, body: successQuote(320) }]
  });
  await page.waitForSelector('#assistantBanner', { state: 'visible', timeout: 15000 });
  assert.match(await page.locator('#assistantBannerText').textContent(), /Claude/);
  const merged = await page.evaluate(() => JSON.parse(localStorage.getItem('cartItems')));
  assert.equal(merged.length, 2, 'the existing cart is kept, not replaced');
  assert.equal(merged[0].affiliateId, 'AFF-9', 'affiliate attribution survives the merge');
  assert.equal(merged[1].quantity, 3);
  assert.equal(merged[1].aiSource, 'claude', 'the tag rides on the cart line');
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  const signedBody = page.checkoutBodies.at(-1);
  assert.equal(signedBody.source, 'claude');
  assert.equal(signedBody.affiliate_id, 'AFF-9', 'the affiliate is still sent to checkout');
  await page.close();

  // 7) A rejected token leaves the normal checkout untouched.
  page = await newCheckoutPage({
    price: 150,
    path: '/p/e.html?c=expired',
    cartLinkResponse: { valid: false, error: 'EXPIRED' },
    checkoutResponses: [{ status: 200, body: successQuote(170) }]
  });
  await page.waitForSelector('#checkoutPriceNotice', { state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#assistantBanner').isVisible(), false, 'no banner for an invalid token');
  const untouched = await page.evaluate(() => JSON.parse(localStorage.getItem('cartItems')));
  assert.equal(untouched.length, 1);
  await fillForm(page);
  await page.locator('#submitBtn').click();
  await page.waitForFunction(() => document.getElementById('successMsg').textContent.includes('تم إرسال طلبك بنجاح'), { timeout: 15000 });
  assert.equal(page.checkoutBodies.at(-1).source, null, 'a normal order stays untagged');
  await page.close();

  console.log('checkout Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
