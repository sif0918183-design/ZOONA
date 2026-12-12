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

  async function newCheckoutPage({ price, isOutOfStock = false, checkoutResponses = [] }) {
    const page = await browser.newPage({ viewport: { width: 420, height: 1000 } });
    let checkoutCall = 0;
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (url.startsWith(`${BASE}/api/products`)) {
        return route.fulfill(jsonResponse([product(price, isOutOfStock)]));
      }
      if (url.startsWith(`${BASE}/api/checkout`)) {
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
      return route.abort();
    });

    await page.addInitScript((items) => {
      localStorage.clear();
      localStorage.setItem('cartItems', JSON.stringify(items));
      localStorage.setItem('userInfo', JSON.stringify({}));
    }, [{ id: 1, name: 'منتج تجريبي', price: 100, quantity: 1, image: 'https://ik.imagekit.io/zoona/1.jpg' }]);

    await page.goto(`${BASE}/p/e.html`, { waitUntil: 'domcontentloaded' });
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

  console.log('checkout Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
