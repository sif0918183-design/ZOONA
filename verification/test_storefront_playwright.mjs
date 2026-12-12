import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5000';

const products = [
  {
    id: 1,
    name: 'منتج متعدد الصور',
    price: 100,
    old_price: 120,
    discount: 17,
    image: 'https://ik.imagekit.io/zoona/1.jpg',
    additional_images: [
      { url: 'https://ik.imagekit.io/zoona/2.jpg', fileId: 'f2' },
      { url: 'https://ik.imagekit.io/zoona/3.jpg', fileId: 'f3' }
    ],
    category: 'تجميل',
    description: 'وصف المنتج',
    warehouse: 'الخرطوم',
    is_out_of_stock: false,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  },
  {
    id: 2,
    name: 'منتج نفد',
    price: 200,
    image: 'https://ik.imagekit.io/zoona/4.jpg',
    additional_images: [],
    category: 'تجميل',
    description: 'وصف المنتج',
    warehouse: 'الخرطوم',
    is_out_of_stock: true,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  }
];

const prices = [
  { id: 1, price: 150, old_price: 180, discount: 17, is_out_of_stock: false, updated_at: new Date().toISOString() },
  { id: 2, price: 250, old_price: null, discount: null, is_out_of_stock: true, updated_at: new Date().toISOString() }
];

function jsonResponse(body) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body)
  };
}

async function newPage(browser, cartItems = []) {
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith('http://127.0.0.1:5000/api/products')) {
      return route.fulfill(jsonResponse(products));
    }
    if (url.startsWith('http://127.0.0.1:5000/api/prices')) {
      return route.fulfill(jsonResponse(prices));
    }
    if (url.startsWith('http://127.0.0.1:5000/')) {
      return route.continue();
    }
    if (url.startsWith('https://ik.imagekit.io/')) {
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
      });
    }
    // Keep the test offline from third-party CDNs.
    return route.abort();
  });

  await page.addInitScript(({ items, cachedProducts }) => {
    localStorage.clear();
    localStorage.setItem('cartItems', JSON.stringify(items));
    localStorage.setItem('zoona_products_cache', JSON.stringify({
      products: cachedProducts,
      timestamp: Date.now()
    }));
  }, { items: cartItems, cachedProducts: products });

  await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.product-card', { timeout: 15000 });
  await page.waitForFunction(() => {
    const prices = [...document.querySelectorAll('.product-price')].map(el => el.textContent.trim());
    return prices.some(text => text.includes('150'));
  }, { timeout: 15000 });
  await page.evaluate(() => {
    const splash = document.getElementById('splash');
    if (splash) splash.style.display = 'none';
    const app = document.getElementById('app');
    if (app) app.style.display = 'flex';
  });
  return page;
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

  // 1) Fresh DB price wins over the stale cached price.
  let page = await newPage(browser);
  let firstPrice = await page.locator('.product-price').first().textContent();
  assert.match(firstPrice, /150/);

  // 2) Multiple images: badge + modal gallery + thumbnail swap.
  const firstCard = page.locator('.product-card').first();
  assert.match(await firstCard.locator('.product-img-count').textContent(), /3/);
  await firstCard.click();
  await page.waitForSelector('#productModal.show');
  assert.equal(await page.locator('.modal-gallery-thumb').count(), 3);
  const before = await page.locator('#modalImg').getAttribute('src');
  await page.locator('.modal-gallery-thumb').nth(1).click();
  const after = await page.locator('#modalImg').getAttribute('src');
  assert.notEqual(before, after);
  assert.match(after, /2\.jpg/);
  await page.evaluate(() => closeModal(null, true));

  // 3) Out-of-stock product is not orderable.
  const oosCard = page.locator('.product-card', { hasText: 'منتج نفد' });
  const oosButton = oosCard.locator('.add-to-cart-btn');
  assert.equal(await oosButton.isDisabled(), true);
  assert.match(await oosButton.textContent(), /نفذت الكمية/);
  assert.equal(await oosCard.locator('.out-of-stock-overlay').count(), 1);

  // 4) Cart shows the fresh price and a price-change notice.
  await page.close();
  page = await newPage(browser, [{ id: 1, name: 'منتج متعدد الصور', price: 100, quantity: 1, image: products[0].image }]);
  await page.evaluate(() => switchTab('cart'));
  await page.waitForSelector('.price-change-notice', { timeout: 15000 });
  const notice = await page.locator('.price-change-notice').textContent();
  assert.match(notice, /150/);
  const cartPrice = await page.locator('.cart-item-price').first().textContent();
  assert.match(cartPrice, /150/);
  const checkoutDisabled = await page.locator('.checkout-btn').isDisabled();
  assert.equal(checkoutDisabled, false);

  // 5) An out-of-stock item blocks checkout.
  await page.close();
  page = await newPage(browser, [{ id: 2, name: 'منتج نفد', price: 200, quantity: 1, image: products[1].image }]);
  await page.evaluate(() => switchTab('cart'));
  await page.waitForSelector('.cart-unavailable-note', { timeout: 15000 });
  assert.equal(await page.locator('.checkout-btn').isDisabled(), true);

  console.log('storefront Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
