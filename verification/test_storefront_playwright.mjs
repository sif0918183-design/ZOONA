import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5000';
const PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let renderImageRequests = 0;

const products = [
  {
    id: 1,
    name: 'منتج متعدد الصور',
    price: 100,
    sold_count: 25,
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
    sold_count: 3,
    image: 'https://ik.imagekit.io/zoona/4.jpg',
    additional_images: [],
    category: 'تجميل',
    description: 'وصف المنتج',
    warehouse: 'الخرطوم',
    is_out_of_stock: true,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  },
  {
    id: 3,
    name: 'منتج صورته على سوبابيز',
    price: 300,
    image: 'https://images.example.supabase.co/storage/v1/object/public/products/3.jpg',
    additional_images: [],
    category: 'تجميل',
    description: 'وصف المنتج',
    warehouse: 'الخرطوم',
    is_out_of_stock: false,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  },
  {
    id: 4,
    name: 'منتج من كاش قديم',
    price: 400,
    image: 'https://images.example.supabase.co/storage/v1/render/image/public/products/4.jpg?width=350&quality=70',
    additional_images: [],
    category: 'تجميل',
    description: 'وصف المنتج',
    warehouse: 'الخرطوم',
    is_out_of_stock: false,
    is_hidden: false,
    delivery_cities: [{ name: 'الخرطوم', type: 'cod', price: 20 }]
  }
];

const prices = [
  { id: 1, price: 150, old_price: 180, discount: 17, is_out_of_stock: false, stock_qty: 3, updated_at: new Date().toISOString() },
  { id: 2, price: 250, old_price: null, discount: null, is_out_of_stock: true, updated_at: new Date().toISOString() },
  { id: 3, price: 300, old_price: null, discount: null, is_out_of_stock: false, updated_at: new Date().toISOString() },
  { id: 4, price: 400, old_price: null, discount: null, is_out_of_stock: false, updated_at: new Date().toISOString() }
];

function jsonResponse(body) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body)
  };
}

const USER_ID = 'USER-TESTORDER-9F8E7D';

async function newPage(browser, cartItems = [], orders = [], orderRequests = [], promoMessages = []) {
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith('http://127.0.0.1:5000/api/orders')) {
      const parsed = new URL(url);
      if (parsed.searchParams.get('endpoint') === 'promo_messages') {
        return route.fulfill(jsonResponse(promoMessages));
      }
      if (parsed.searchParams.get('action') === 'my_orders') {
        orderRequests.push(url);
        return route.fulfill(jsonResponse({ success: true, orders }));
      }
      if (parsed.searchParams.get('action') === 'order_invoice') {
        const orderId = parsed.searchParams.get('orderId');
        const match = orders.find((order) => order.order_id === orderId);
        return match
          ? route.fulfill(jsonResponse({ success: true, order: match }))
          : route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"ORDER_NOT_FOUND"}' });
      }
      return route.fulfill(jsonResponse({ success: true, orders: [] }));
    }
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
      return route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL_PNG });
    }
    if (url.startsWith('https://images.example.supabase.co/')) {
      // Supabase image transformation is a paid add-on: on the free plan the
      // render endpoint answers 403, so the storefront must not use it.
      if (url.includes('/storage/v1/render/image/')) {
        renderImageRequests += 1;
        return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"FeatureNotEnabled"}' });
      }
      return route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL_PNG });
    }
    // Keep the test offline from third-party CDNs.
    return route.abort();
  });

  await page.addInitScript(({ items, cachedProducts, userId }) => {
    localStorage.clear();
    localStorage.setItem('zoonaUserId', userId);
    localStorage.setItem('cartItems', JSON.stringify(items));
    localStorage.setItem('zoona_products_cache', JSON.stringify({
      products: cachedProducts,
      timestamp: Date.now()
    }));
  }, { items: cartItems, cachedProducts: products, userId: USER_ID });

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

  // 1b) Supabase Storage images load from the plain public object URL.
  const sbCard = page.locator('.product-card', { hasText: 'منتج صورته على سوبابيز' });
  const sbSrc = await sbCard.locator('img').getAttribute('src');
  assert.match(sbSrc, /\/storage\/v1\/object\/public\//);
  assert.doesNotMatch(sbSrc, /\/render\/image\//);
  assert.equal(renderImageRequests, 0);
  assert.equal(await sbCard.locator('img').evaluate((img) => img.naturalWidth > 0), true);

  // 1c) A cached row that still points at the paid render endpoint is served from the object URL.
  const legacyCard = page.locator('.product-card', { hasText: 'منتج من كاش قديم' });
  const legacySrc = await legacyCard.locator('img').getAttribute('src');
  assert.match(legacySrc, /\/storage\/v1\/object\/public\/products\/4\.jpg/);
  assert.doesNotMatch(legacySrc, /render\/image|width=|quality=/);
  assert.equal(await legacyCard.locator('img').evaluate((img) => img.naturalWidth > 0), true);
  assert.equal(renderImageRequests, 0);

  // 1d) The default order is "الأكثر طلباً": sold counts desc, ties by newest id.
  assert.equal(await page.locator('#sortBar .sort-chip.active').getAttribute('data-sort'), 'best_selling');
  const namesInOrder = await page.locator('.product-card .product-name').allTextContents();
  assert.deepEqual(namesInOrder, ['منتج متعدد الصور', 'منتج نفد', 'منتج من كاش قديم', 'منتج صورته على سوبابيز']);

  // 1e) The sales badge shows the count and is hidden when there are no sales.
  assert.match(await page.locator('.product-card', { hasText: 'منتج متعدد الصور' }).locator('.product-sold-badge').textContent(), /تم بيع 25/);
  assert.equal(await page.locator('.product-card', { hasText: 'منتج صورته على سوبابيز' }).locator('.product-sold-badge').count(), 0);

  // 1f) The delivery row keeps a fixed place right above the button, whatever the title length.
  const deliveryOffsets = await page.locator('.product-card').evaluateAll((cards) => cards.map((card) => {
    const delivery = card.querySelector('.product-delivery');
    const button = card.querySelector('.add-to-cart-btn');
    const footer = card.querySelector('.product-card-footer');
    const cardBox = card.getBoundingClientRect();
    const deliveryBox = delivery.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    return {
      inFooter: !!footer && footer.contains(delivery) && footer.contains(button),
      aboveButton: deliveryBox.bottom <= buttonBox.top + 0.5,
      fromBottom: Math.round(cardBox.bottom - deliveryBox.bottom)
    };
  }));
  deliveryOffsets.forEach((entry) => {
    assert.equal(entry.inFooter, true);
    assert.equal(entry.aboveButton, true);
  });
  assert.equal(new Set(deliveryOffsets.map((entry) => entry.fromBottom)).size, 1, 'delivery row must sit at the same distance from every card bottom');

  // 1g) The Tracka ad sells the three services: rides, free-for-drivers, limousine rental.
  const slides = await page.locator('#znAd .zn-s').evaluateAll((nodes) => nodes.map((n) => n.textContent.replace(/\s+/g, ' ').trim()));
  assert.equal(slides.length, 6);
  assert.equal(await page.locator('#znAd .zn-dot').count(), 6);
  const allSlides = slides.join(' | ');
  assert.match(allSlides, /صفر عمولة على الرحلات الداخلية/);
  assert.match(allSlides, /مجاني تماماً للسائقين/);
  assert.match(allSlides, /ليموزين للإيجار/);
  assert.match(allSlides, /يومي · أسبوعي · شهري/);
  assert.match(allSlides, /ثلاث خدمات/);
  assert.equal(await page.locator('#znAd .zn-chip').count() >= 18, true, 'every slide carries benefit chips');

  // 1h) The FAQ page opens from the More menu and mirrors the FAQPage schema.
  await page.evaluate(() => showPage('faq'));
  assert.equal(await page.locator('#inlinePage-faq').isVisible(), true, 'the FAQ page must open');
  assert.equal(await page.locator('#inlinePage-faq .faq-item').count(), 8, 'every question is listed');
  assert.match(await page.locator('#inlinePage-faq .faq-item').first().textContent(), /كيف أطلب من متجر زونا/);
  await page.locator('#inlinePage-faq .faq-item summary').first().click();
  assert.equal(await page.locator('#inlinePage-faq .faq-item').first().evaluate((el) => el.open), true, 'answers expand');
  await page.evaluate(() => hidePage('faq'));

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
  assert.equal(new URL(page.url()).pathname, '/mntj-mtadd-alswr', 'opening a product must use the canonical slug URL');
  await page.evaluate(() => closeModal(null, true));

  // 2b) Google-style deep links open the product itself, not the home page.
  const deepPage = await newPage(browser);
  await deepPage.goto(`${BASE}/mntj-mtadd-alswr`, { waitUntil: 'domcontentloaded' });
  await deepPage.waitForSelector('#productModal.show', { timeout: 15000 });
  assert.match(await deepPage.locator('#modalName').textContent(), /منتج متعدد الصور/);

  const idDeepPage = await newPage(browser);
  await idDeepPage.goto(`${BASE}/mntj-nfd-2`, { waitUntil: 'domcontentloaded' });
  await idDeepPage.waitForSelector('#productModal.show', { timeout: 15000 });
  assert.match(await idDeepPage.locator('#modalName').textContent(), /منتج نفد/,
    'the -id suffix must resolve to that exact product');
  await deepPage.close();
  await idDeepPage.close();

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

  // 6) The category bar and sorting stay pinned while the page scrolls.
  await page.close();

  page = await newPage(browser);
  const toolbarPosition = await page.evaluate(() => getComputedStyle(document.getElementById('storeToolbar')).position);
  assert.equal(toolbarPosition, 'sticky');
  assert.equal(await page.locator('#sortBar .sort-chip').count(), 6);

  // 7) Sorting chips reorder the grid.
  await page.locator('#sortBar .sort-chip[data-sort="price_desc"]').click();
  let firstCardPrice = await page.locator('.product-price').first().textContent();
  assert.match(firstCardPrice, /400/);
  await page.locator('#sortBar .sort-chip[data-sort="price_asc"]').click();
  firstCardPrice = await page.locator('.product-price').first().textContent();
  assert.match(firstCardPrice, /150/);

  // 8) Delivery estimate and low-stock hint show on the card.
  const deliveryText = await page.locator('.product-delivery').first().textContent();
  assert.match(deliveryText, /24-30/);
  assert.match(await page.locator('.product-stock-hint').first().textContent(), /باقي 3/);

  // 9) GA4 funnel events fire.
  await page.evaluate(() => {
    window.__gaEvents = [];
    window.gtag = (command, eventName, params) => { if (command === 'event') window.__gaEvents.push({ name: eventName, params }); };
  });
  await page.locator('.product-card').first().click();
  await page.waitForSelector('#productModal.show');
  await page.waitForTimeout(200);
  await page.locator('#modalAddBtn').click();
  await page.waitForTimeout(200);
  const events = await page.evaluate(() => window.__gaEvents);
  const names = events.map(e => e.name);
  assert.equal(names.includes('view_item'), true);
  assert.equal(names.includes('add_to_cart'), true);
  const addEvent = events.find(e => e.name === 'add_to_cart');
  assert.equal(addEvent.params.currency, 'SDG');
  assert.equal(addEvent.params.items.length, 1);
  assert.ok(addEvent.params.items[0].item_id);

  // 10) "اطلبه الآن" adds the product and opens the order page in one tap.
  page = await newPage(browser);
  await page.locator('.product-card').first().click();
  await page.waitForSelector('#productModal.show');
  // Stub the redirect so the assertion can read the cart afterwards.
  await page.evaluate(() => {
    window.__gaEvents = [];
    window.gtag = (command, eventName, params) => { if (command === 'event') window.__gaEvents.push({ name: eventName, params }); };
    window.__checkoutCalls = 0;
    window.goCheckout = () => { window.__checkoutCalls += 1; };
  });
  await page.locator('#modalBuyBtn').click();
  await page.waitForTimeout(200);

  assert.equal(await page.evaluate(() => window.__checkoutCalls), 1, 'buy now must open the order page');
  const bought = await page.evaluate(() => JSON.parse(localStorage.getItem('cartItems') || '[]'));
  assert.equal(bought.length, 1);
  assert.equal(Number(bought[0].id), 1);
  assert.equal(await page.locator('#productModal.show').count(), 0, 'the modal closes before the redirect');
  const buyEvents = await page.evaluate(() => window.__gaEvents.map((e) => e.name));
  assert.equal(buyEvents.includes('add_to_cart'), true);

  // 11) "طلباتي" reads the same orders the checkout created, with the admin status.
  const ORDERS = [
    {
      order_id: 'ZOONA-1766000000001-AAAAA',
      status: 'new',
      total_amount: 637000,
      shipping_cost: 4000,
      items_total: 633000,
      city: 'الخرطوم',
      payment_type: 'cod',
      created_at: '2026-12-20T09:15:00.000Z',
      name: 'سارة',
      phone: '0912345678',
      address: 'شارع 15',
      products: [{ product_name: 'شاشة دانسات 32 بوصة', quantity: 1, price: 385000 }]
    },
    {
      order_id: 'ZOONA-1766000000002-BBBBB',
      status: 'shipped',
      total_amount: 122000,
      shipping_cost: 2000,
      items_total: 120000,
      city: 'الخرطوم',
      payment_type: 'cod',
      created_at: '2026-12-21T08:00:00.000Z',
      name: 'سارة',
      phone: '0912345678',
      address: 'شارع 15',
      products: [{ product_name: 'باور بانك NST', quantity: 1, price: 120000 }]
    }
  ];

  const orderRequests = [];
  page = await newPage(browser, [], ORDERS, orderRequests);
  await page.locator('#nav-orders').click();
  await page.waitForSelector('.order-card', { timeout: 15000 });

  assert.ok(orderRequests.length > 0, 'the window asks the orders API');
  assert.ok(orderRequests.every((url) => url.includes(`userId=${USER_ID}`)), 'scoped to the stored user id');
  assert.equal(await page.locator('.order-card').count(), 2);

  const firstOrderCard = page.locator('.order-card').first();
  assert.match(await firstOrderCard.locator('.order-unread-badge').getAttribute('class'), /is-new/, 'a new order shows a red badge');
  assert.equal(await firstOrderCard.locator('.order-unread-badge').innerText(), '1');
  const redColor = await firstOrderCard.locator('.order-unread-badge').evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(redColor, 'rgb(211, 47, 47)', 'brand red');

  // The status comes straight from the database, not from a local timer.
  // The card title is the product the customer ordered, not the order code.
  assert.equal(await firstOrderCard.locator('.order-card-title').innerText(), 'شاشة دانسات 32 بوصة');
  assert.match(await firstOrderCard.locator('.order-card-meta').innerText(), /ZOONA-1766000000001-AAAAA/);
  assert.equal(await page.locator('.order-card').nth(1).locator('.order-card-title').innerText(), 'باور بانك NST');
  assert.equal(await page.locator('.order-card').nth(1).locator('.orders-status-badge').innerText(), 'تم الشحن');
  assert.equal(await firstOrderCard.locator('.orders-status-badge').innerText(), 'جديد');

  await page.waitForFunction(() => document.getElementById('ordersBadge').textContent === '2', { timeout: 10000 });

  // Opening the order flips the badge colour and reveals the details.
  await firstOrderCard.locator('.order-card-head').click();
  // The badge colour animates, so wait for the final value instead of the class.
  await page.waitForFunction(() => {
    const badge = document.querySelector('.order-card .order-unread-badge');
    return badge && getComputedStyle(badge).backgroundColor === 'rgb(46, 125, 50)';
  }, { timeout: 5000 });
  const seenColor = await firstOrderCard.locator('.order-unread-badge').evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(seenColor, redColor, 'the opened order badge changes colour');
  assert.equal(seenColor, 'rgb(46, 125, 50)', 'read orders use the calm green');
  assert.equal(await firstOrderCard.locator('.order-card-details').isVisible(), true);
  assert.match(await firstOrderCard.locator('.order-card-details').innerText(), /شاشة دانسات/);
  await page.waitForFunction(() => document.getElementById('ordersBadge').textContent === '1', { timeout: 10000 });
  assert.equal(await page.locator('#ordersBadge').isVisible(), true, 'the nav badge is visible');
  assert.equal(await page.locator('#ordersBadge').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(211, 47, 47)');

  // 12b) The invoice opens in place with two choices: صورة or PDF.
  await firstOrderCard.locator('.order-invoice-btn').click();
  await page.waitForSelector('.zi-sheet-modal', { timeout: 10000 });
  assert.match(await page.locator('.zi-sheet-modal').innerText(), /فتح صورة/);
  assert.match(await page.locator('.zi-sheet-modal').innerText(), /تنزيل PDF/);
  await page.locator('.zi-sheet-modal [data-choice="image"]').click();
  await page.waitForSelector('.zi-viewer img', { timeout: 15000 });
  const invoiceImage = await page.locator('.zi-viewer img').evaluate((img) => ({
    width: img.naturalWidth,
    height: img.naturalHeight,
    complete: img.complete
  }));
  assert.equal(invoiceImage.complete, true);
  assert.ok(invoiceImage.width >= 900, `invoice image is drawn (${invoiceImage.width}px)`);
  // The phone sheet is deliberately tall so the type stays readable on a phone.
  assert.ok(invoiceImage.height > invoiceImage.width, 'the invoice fills a phone screen');
  await page.locator('.zi-viewer .zi-close').click();

  // 12) An admin status change shows up on refresh, without a page reload.
  ORDERS[0].status = 'delivered';
  await page.locator('.orders-refresh-btn').click();
  await page.waitForFunction(() => {
    const badges = [...document.querySelectorAll('.order-card .orders-status-badge')];
    return badges.some((badge) => badge.textContent.includes('تم التسليم'));
  }, { timeout: 10000 });

  // 13) The standalone page draws the same invoice and enables both buttons.
  const invoicePage = await newPage(browser, [], ORDERS);
  await invoicePage.goto(`${BASE}/p/invoice.html?order=ZOONA-1766000000001-AAAAA&uid=${USER_ID}`, { waitUntil: 'domcontentloaded' });
  await invoicePage.waitForSelector('.host img.zi-inline', { timeout: 15000 });
  assert.equal(await invoicePage.locator('#imageBtn').isDisabled(), false);
  assert.equal(await invoicePage.locator('#pdfBtn').isDisabled(), false);
  assert.ok(await invoicePage.locator('.host img.zi-inline').evaluate((img) => img.naturalWidth >= 900));
  await invoicePage.locator('#imageBtn').click();
  await invoicePage.waitForSelector('.zi-viewer img', { timeout: 15000 });
  await invoicePage.locator('.zi-viewer .zi-close').click();
  await invoicePage.close();

  // 13b) The invoice still opens without the user id, as it does in the system browser.
  const anonymousInvoice = await newPage(browser, [], ORDERS);
  await anonymousInvoice.goto(`${BASE}/p/invoice.html?order=ZOONA-1766000000001-AAAAA`, { waitUntil: 'domcontentloaded' });
  await anonymousInvoice.waitForSelector('.host img.zi-inline', { timeout: 15000 });
  assert.equal(await anonymousInvoice.locator('#pdfBtn').isDisabled(), false);
  await anonymousInvoice.close();

  // 14) An unknown order shows the support fallback instead of a broken invoice.
  const missingInvoice = await newPage(browser, [], ORDERS);
  await missingInvoice.goto(`${BASE}/p/invoice.html?order=ZOONA-9999-XXXXX&uid=${USER_ID}`, { waitUntil: 'domcontentloaded' });
  await missingInvoice.waitForFunction(() => document.querySelector('.state') && document.querySelector('.state').textContent.includes('لم نعثر'), { timeout: 15000 });
  assert.equal(await missingInvoice.locator('#pdfBtn').isDisabled(), true);
  assert.equal(await missingInvoice.locator('.retry-btn').count(), 1);
  await missingInvoice.close();
  await page.close();

  // 15) A promo message with a copy button: the label and code render, and the
  //     button puts the code on the clipboard.
  const PROMO = {
    public_id: 'promo-copy-1',
    title: '🎁 كوبون خصم خاص',
    body: 'استخدم الكود التالي عند إتمام الطلب واحصل على خصم فوري.',
    copy_label: 'كوبون الخصم',
    copy_code: 'D07',
    delay_seconds: 0,
    repeat_policy: 'every_visit',
    priority: 10,
    state_version: 1
  };
  const promoPage = await newPage(browser, [], [], [], [PROMO]);
  await promoPage.waitForSelector('#promoOverlay.show', { timeout: 15000 });
  assert.equal((await promoPage.locator('#promoCopyLabel').innerText()).trim(), 'كوبون الخصم');
  assert.equal((await promoPage.locator('#promoCopyCode').innerText()).trim(), 'D07');
  assert.equal(await promoPage.locator('#promoCopy').isVisible(), true);

  await promoPage.locator('#promoCopyBtn').click();
  await promoPage.waitForFunction(() => document.getElementById('promoCopyBtnText').textContent.includes('تم النسخ'), { timeout: 5000 });
  const clipboard = await promoPage.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipboard, 'D07', 'the coupon code reaches the clipboard');
  assert.ok(await promoPage.locator('#promoCopyBtn').evaluate((btn) => btn.classList.contains('copied')));

  // A message without a code must not show the copy box at all.
  const plainPromoPage = await newPage(browser, [], [], [], [{ ...PROMO, public_id: 'promo-plain-1', copy_label: null, copy_code: null }]);
  await plainPromoPage.waitForSelector('#promoOverlay.show', { timeout: 15000 });
  assert.equal(await plainPromoPage.locator('#promoCopy').isVisible(), false);
  await plainPromoPage.close();
  await promoPage.close();

  console.log('storefront Playwright tests passed');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await sleep(200);
}
