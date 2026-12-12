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

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${BASE}/api/admin-products`)) {
      if (route.request().method() === 'PATCH') {
        patchedBody = JSON.parse(route.request().postData());
        return route.fulfill({ status: 204, body: '' });
      }
      return route.fulfill(jsonResponse(products));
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

  // Save and verify the payload carries the primary image and the remaining extra.
  await page.locator('#formSubmitBtn').click();
  await page.waitForSelector('#formModal', { state: 'hidden', timeout: 15000 });
  assert.ok(patchedBody, 'PATCH payload was sent');
  assert.match(patchedBody.image, /2\.jpg/);
  assert.equal(patchedBody.image_file_id, 'file-2');
  assert.equal(patchedBody.additional_images.length, 1);
  assert.match(patchedBody.additional_images[0].url, /1\.jpg/);

  console.log('admin UI Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
