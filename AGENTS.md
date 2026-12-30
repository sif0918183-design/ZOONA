# ZOONA — repository notes

Arabic RTL e-commerce storefront (Sudan, SDG) with a Supabase backend, Vercel serverless APIs, a PWA/service worker, an admin panel, and an affiliate/coupon system.

## Run locally

```bash
node server.js            # static server + local API shims on http://127.0.0.1:5000
```

`server.js` serves the static pages and a small JSON product store. It does not implement Supabase checkout; `/api/checkout` returns `501` locally. Production checkout runs on Vercel.

## Verification

Endpoint tests (no browser):

```bash
node verification/test_checkout_endpoint.mjs
node verification/test_admin_product_images.mjs
node verification/test_imagekit_lookup.mjs
node verification/test_seo_pages.mjs
node verification/test_affiliate_login.mjs
node verification/test_ai_discovery.mjs
node verification/test_cart_link.mjs
node verification/test_products_and_prices.mjs
node verification/test_discount_stock.mjs
node verification/test_price_parser.mjs
node verification/test_my_orders.mjs
```

Browser tests use Playwright with the system Chromium:

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-save playwright
node verification/test_storefront_playwright.mjs
node verification/test_checkout_playwright.mjs
node verification/test_admin_ui_playwright.mjs
```

## Architecture notes

- `api/products.js` is the legacy catalog endpoint. It supports `?id=` and `?ids=`.
- `/api/prices` is the authoritative price/stock feed. It is a rewrite to `/api/products?prices=1` and is always `no-store`; the storefront must not trust prices from `localStorage`, `/api/products`, or the service worker.
- `/api/checkout` is a rewrite to `/api/orders?action=checkout`, which runs `lib/checkout.js`. It is the only public order-creation path: it reads prices/stock/delivery cities from Supabase, rejects out-of-stock items, validates coupons server-side, and returns `409 PRICE_CHANGED` with a quote when the browser total is stale. `api/orders.js` no longer allows public POST/PATCH on `orders` or `order_products`.
- Multi-image products: `products.image` + `products.image_file_id` (primary), `products.additional_images` JSONB array of `{ url, fileId }` (up to 8 total). Admin UI: `p/admin-productsm.html`; storefront gallery: `index.html` product modal.
- `lib/imagekit.js#findImageKitFileIdByUrl` matches ImageKit files by the tail of the URL path, because the account id (`ik.imagekit.io/<accountId>/...`) is part of the path. A wrong `IMAGEKIT_URL_ENDPOINT` therefore cannot orphan files when an admin removes an image.
- Order history and invoices read the same rows checkout writes: `GET /api/orders?action=my_orders&userId=USER-…` (list) and `?action=order_invoice&orderId=ZOONA-…&userId=…` (one order). Both are read-only, `no-store`, and scoped by the `user_id` the browser generated at checkout (`lib/my-orders.js`). The old external `orders-9vxn.vercel.app` API is gone.
- The «طلباتي» window shows the admin's status verbatim (no client-side status invention). Unread orders carry a red `1` badge stored in `localStorage.readOrders`; opening an order turns it green. Lookups are throttled (10 min cache for the nav badge, fresh fetch when the window opens, 5 min poll only while visible) to stay inside the Supabase free tier.
- `p/invoice-render.js` draws the proforma invoice (logo, items, totals, support `0110269224` / `info@zoonasd.com`) on a `<canvas>` and exposes `ZoonaInvoice.open(order)` → a sheet with «فتح صورة» and «تنزيل PDF». The picture is a full-resolution PNG in an in-page viewer (zoom, «حفظ الصورة», screenshot hint) and works inside the Android WebView; the PDF is a direct `jsPDF` download with no page or window opened. `renderInto(el, order)` powers the shareable `p/invoice.html`. Canvas text keeps Arabic joined — never put `letter-spacing` on Arabic text.
- Two layouts share the helpers: `a4` (820px wide, filled to a 297/210 page so the PDF has no blank page) for the PDF and wide screens, and `mobile` (460px wide, bigger type, stacked cards, signature block, footer pinned to the bottom) for phones. `drawSheet(order, scale, layout)` picks one; `showImage`/`renderInto` use `innerWidth >= 760 ? 'a4' : 'mobile'`.
- `ZoonaInvoice` is loaded by `index.html`, `p/e.html` and `p/invoice.html`; `open()`/`showImage()` clear any previous overlay so a double tap cannot stack two sheets. `normalize()` accepts both the API row (`order_id`, `total_amount`) and the checkout payload (`orderId`, `total`), and is idempotent.
- `action=order_invoice` accepts the order id on its own (it is the capability token), so an invoice link also opens in the system browser where no `zoonaUserId` exists; a supplied user id still has to match, and both read-only lookups skip the origin allow-list.
- ImageKit cleanup is best-effort: `api/admin-products.js` deletes removed images after a successful save/delete; `/api/delete-image` is a rewrite to `/api/upload-image?action=delete` and handles unsaved uploads.
- Never rewrite image URLs to Supabase's `/storage/v1/render/image/` endpoint. Image transformation is a paid add-on, and on the free plan it answers `403 FeatureNotEnabled`, so the browser showed `assets/splash-logo.png` instead of the photo. `getTransformedImageUrl()` in `index.html` and `p/admin-productsm.html` keeps Supabase Storage URLs as-is, rewrites any leftover `/storage/v1/render/image/` URL to the plain object URL (so a stale cached row still shows the photo instead of the logo), and adds `?tr=w-…,q-…` only for ImageKit files; `handleProductImageError()` retries the untouched URL before the logo. `PRODUCTS_CACHE_VERSION` in `index.html` invalidates the localStorage catalog once after such a migration. All product images now live on ImageKit (`ik.imagekit.io/lnvt9u16y7`); the old Supabase objects are kept as a backup but no longer served, so image egress from Supabase is zero.

## Discounts, stock and storefront ordering

- A percentage never touches `products.price`. `discount` is the displayed percentage and `old_price` is derived: `old_price = ceil(price / (1 - discount/100))`, so the card shows exactly that percentage. `api/admin-products.js` enforces it on every save (`applyDiscountRules`), the product form mirrors it (`syncOldPriceFromPercent`), and `apply_warehouse_discount` does it for a whole warehouse in one statement.
- Bulk admin actions live in `api/admin-products.js` behind `?action=bulk_discount|bulk_stock|bulk_clear_discount`. They call a single Supabase RPC instead of PATCHing every row, which keeps request counts low on the free plan. Buttons are in the products tab of `p/admin-controlm.html`.
- `products.stock_qty` is authoritative when present: `null` means untracked (legacy), `0` means sold out. `lib/checkout.js` rejects a quantity above the tracked stock with `409 INSUFFICIENT_STOCK` and decrements stock right after the order rows are written, not on delivery confirmation. Cancelling an order in the admin panel does not restore stock.
- `products.sold_count` drives social proof and the default order. Checkout raises it in the same PATCH that lowers `stock_qty` (one write per ordered product, no extra request); the admin can overwrite it by hand from the `عدد المبيعات` field in `p/admin-productsm.html`. `applySoldRules` keeps it a non-negative integer, and the storefront hides the badge when it is 0.
- Storefront: `.store-toolbar` pins the category chips and the sort bar (`best_selling` — the default —, `newest`, `discount`, `price_asc`, `price_desc`, available-only). `best_selling` sorts by `sold_count` desc and falls back to the newest ids on ties, so an unmigrated catalog keeps the newest-first order. Sorting is client-side over the loaded catalog, so it costs no extra Supabase reads. `isProductOutOfStock()` treats `stock_qty <= 0` as sold out even when the boolean flag is stale.
- Product cards pin the delivery row and the button inside `.product-card-footer` (`margin-top:auto`) and clamp the title to two lines, so the delivery line always sits directly above the button regardless of title length. The modal's sticky CTA bar offers `اطلبه الآن` (`buyModalNow()`: add + `goCheckout()`) next to `إضافة إلى السلة`.
- GA4 (`G-72BVNRWMWS`) receives `view_item`, `add_to_cart`, `begin_checkout`, `purchase`, `search`, `select_content` (sort) and `filter_apply` through `trackEvent()`; `p/e.html` sends `purchase` once the order is accepted. The cash-on-delivery estimate is `24-30 ساعة` (`DELIVERY_ESTIMATE` in `index.html`).

## Tracka ad on the home page

- The home page opens with a six-slide carousel (`#znAd`) linking to `https://tracka.zoonasd.com`. It is the only Tracka entry point above the catalog: the store owner asked for no extra cards there so products stay above the fold. All sizing derives from `--u` (a container query on `.zn-wrap`), so the banner scales with its width instead of the viewport; keep new metrics in `calc(var(--u) * n)` and give text a `max()` floor so it stays readable on a 320px screen.
- Slide copy is the product positioning: riders (tracking, trusted drivers, cash or wallet), **drivers are free on in-city rides** (zero commission, no subscription — this replaced the old "10,000 welcome credit"), **limousine rental by day, week or month** (third service, launched with `.c7`), intercity travel, the non-profit promise (the light `.c4` card, which flips `.zn-ad.zn-light` for the brand and dots), and one account for three services. The driver slide is the only place that claims the free-for-drivers offer, so keep it in sync with the app's actual commission policy.
- Slides are plain `<a>` elements; the carousel script builds one dot per child and handles autoplay, drag and pause-on-hidden, so adding or removing a slide needs no JS change. `.zn-ad` uses a fixed `aspect-ratio` with `overflow:hidden`, so every slide must keep its text inside the padding — check a 320px viewport after copy edits.

## Assistant-prepared orders (signed cart links)

`chatgpt-instructions.md` holds the ready-to-paste instructions for ChatGPT/GPT/Project setups (Arabic + English); keep it in sync with this section.

An AI assistant never creates an order. It prepares a basket and the customer confirms it:

1. `GET /api/cart-link?items=257x1,300x2&src=chatgpt` (rewrite to `/api/orders?action=cart-link`) returns `{ url, token, expires_at, items }`. The token is `base64url(payload).hmacSHA256` with a 7-day expiry and carries the items, so nothing can be swapped afterwards.
2. `GET /api/cart-link?t=<token>` verifies it and returns `{ valid, items, source }`.
3. `p/e.html?c=<token>` (or `?items=257x1` unsigned, plus `&src=`) fills the cart in `applyAssistantPrefill()`, keeps whatever was already in the cart, and shows a "سلة أعدّها مساعد ذكي" banner. The items param is stripped from the URL after use; `src` stays for attribution.
4. The customer fills name/phone/address/city and confirms; `/api/checkout` validates prices, stock, city and coupons exactly as before.

- The tag rides on the cart lines (`aiSource` on each item), so it survives refreshes and merges; `createNewOrder` sends it as `source`.
- `lib/checkout.js` whitelists `chatgpt|claude|gemini|perplexity|copilot|whatsapp|agent` and writes `orders.source`. If the column is missing it logs and saves the order without the tag, so checkout never breaks.
- `p/admin-controlm.html` shows an «عبر ChatGPT» pill under the order id (`orderSourceBadge`). Any new source needs to be added in `lib/cart-link.js` (`AI_SOURCES`), `lib/checkout.js` (`ORDER_SOURCES`), `p/e.html` (`ASSISTANT_SOURCES`) and the admin labels.
- Run `order_source_setup.sql` to add the column; set `CART_SIGNING_SECRET` in Vercel (it falls back to `SUPABASE_SERVICE_ROLE_KEY`).
- The affiliate path is untouched: prefill never writes `affiliateId`, and the signed-token test asserts the stored affiliate is still sent to checkout.

## Popup messages and ads (promo_messages)

`p/admin-controlm.html` → «الرسائل المنبثقة والإعلانات» writes `promo_messages` through the `/api/orders?endpoint=promo_messages` proxy; the storefront (`index.html`) reads the same endpoint and shows one eligible message at a time. Optional `copy_label` + `copy_code` add a copy chip under the message: the admin types a label («كوبون الخصم») and a code (`D07`), the storefront renders both with a «نسخ» button that puts the code on the clipboard (`navigator.clipboard` with a `textarea`/`execCommand` fallback for the WebView) and flips to «تم النسخ» for 2.2s. Leave `copy_code` empty and the chip disappears.

The two columns come from `promo_messages_setup.sql` (section 5). Until they exist, the proxy retries the feed without them so the popup keeps working; saving from the panel then shows the exact `ALTER TABLE` to run.

## Visibility for AI assistants (llms.txt, feed.json, schema)

- `robots.txt` lists every major AI crawler (GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, Google-Extended, Applebot-Extended, CCBot, …) with an explicit `Allow: /`. Only the two admin pages and `/p/e.html` are disallowed; `vercel.json` also sends `X-Robots-Tag: noindex, nofollow` for those three.
- `/llms.txt` is a rewrite to `/api/sitemap?llms=1`. It is generated from the same Supabase read as the sitemap, cached `s-maxage=3600`, and states the facts assistants quote: currency SDG, cash on delivery, 24-30 hours, the categories with counts, the 24 best sellers, and the warning that there is **no public order API** so an agent must never claim it placed an order. Keep that warning when editing the copy.
- `/feed.json` is a rewrite to `/api/products?feed=1`: `{ store, generated_at, count, products[] }` with absolute `url`, `price`, `currency`, `availability` (`in_stock` / `out_of_stock`, derived from `is_out_of_stock` **and** `stock_qty`), `sold_count` and a 300-char description. Hidden products are filtered out. Cached `s-maxage=300` and open CORS.
- Home page structured data: `Organization`+`OnlineStore` (SDG, cash on delivery, area served, Tracka as `sameAs`), `WebSite` with `SearchAction`, and a `FAQPage` with eight questions. The FAQ is also visible as `#inlinePage-faq` (More → الأسئلة الشائعة) and the two copies must stay identical — the test parses both and compares, because Google rejects schema that is not on the page.
- Product pages (`api/og.js`) report `availability` from `stock_qty` (0 = sold out even when `is_out_of_stock` is false), `inLanguage: ar`, `additionalProperty` for sales count/stock/payment, and spell out «باقي N» and «تم بيع N» in the crawler block.
- `lib/product-url.js` owns the slug rules shared by `api/sitemap.js` and `api/products.js` (feed). `api/og.js` still has its own copy of `slugify`; if the URL format ever changes, update both or the feed and the product pages will disagree.

## Search visibility (Google Images)

- `/sitemap.xml` (`api/sitemap.js`) is an image sitemap: every visible product URL carries `<image:loc>` + `<image:title>` (product name) + `<image:caption>` for the primary and extra photos, and its own `<lastmod>` from `products.updated_at`. Hidden products are excluded. Keep the `xmlns:image` namespace, otherwise Google ignores the image entries.
- Product URLs are `/<slug>` where the slug is the first three words of the name transliterated to Latin. When two products share that slug, both get `-<id>` (`/smaat-twq-laslkyt-246`); `api/og.js` and `index.html` resolve both forms, and the canonical tag always points at the id-suffixed URL. Counts are computed over all products, hidden ones included, so client and server agree.
- `api/og.js` renders the product page for every visitor: a `<main id="ssr-product">` block with `<h1>`, `<img>` per photo with the product name as `alt`, price, and a link back to the product URL, plus `Product` + `BreadcrumbList` JSON-LD, `og:type=product`, and `robots: index,follow,max-image-preview:large`. An inline script hides the block as soon as JS runs, then the SPA opens the product modal. Hidden products get `noindex` and no block.
- Never branch this handler on `User-Agent`. Vercel caches responses per URL (not per header), so a crawler-only variant leaks to browsers and vice versa — that is how users started receiving the server-rendered page. One HTML for everyone keeps the edge cache safe; the product query is cached in memory for 60s and at the edge for 300s.
- The canonical tag replaces the shell's `<link rel="canonical">`; never append a second one.

## Marketers (affiliate_users)

- The dashboard lives at `p/blog-page_57.html` and talks to Supabase only through `/api/orders` (`action=login_affiliate`, `endpoint=…`).
- `login_affiliate` matches the identifier case-insensitively on trimmed values and retries with a substring filter, because mobile keyboards capitalise the first letter and spreadsheet imports leave stray spaces. Passwords are compared raw first, then trimmed. Errors are Arabic and distinguish "unknown identifier" (404) from "wrong password" (401); the handler logs `ok` / `no account` / `wrong password` for support.
- Sessions are 90 days of inactivity with a sliding `lastSeen` (touched at most hourly), stored in `localStorage.affiliate_session`. Sessions created before that change (only `loginTime`) are upgraded on first visit.
- The public proxy only lets a marketer PATCH `total_clicks`, `total_orders`, `updated_at`, `last_login` on `affiliate_users`; `password`, `status` and payout fields need the admin password. Public reads of `affiliate_users` are stripped of `password` server-side regardless of the select list.
- Login and registration both require a Cloudflare Turnstile token (`TURNSTILE_SECRET_KEY`; without the secret the check is skipped with a warning). The marketer page renders one widget per tab and shows an Arabic message when the challenge is missing or the script cannot load.
- Six failed attempts per IP + identifier lock that pair for 15 minutes (`429` with `retryAfterMinutes`), and the counter is shared between login and password change so switching action cannot double it. The counter lives in memory per function instance, so it resets on a cold start: it stops casual guessing, not a distributed attack.
- Marketers change their own password from the «تغيير كلمة المرور» card in the dashboard (`action=change_affiliate_password`, which verifies the current password and writes with the service key).
- Admins reset a marketer password from the row action (key button) in `p/admin-controlm.html`; the prompt offers `123456` as the default, and the admin tells the marketer to change it from the dashboard.

## Bulk warehouse edits and the price parser

`p/admin-productsm.html` keeps the bulk edit types independent: prices (percentage or pasted text), the warehouse note, and the delivery cities. `bulkCitiesDirty` is set only by an explicit city action, so a price-only save never PATCHes `delivery_cities` and cannot copy the first product's cities onto the rest of the warehouse.

Pasted text goes to `POST /api/admin-products?action=parse-prices` with the warehouse catalog (`{id,name,price}`). `lib/groq-prices.js` asks Groq (`GROQ_API_KEY`, model `GROQ_MODEL` or the default `llama-3.3-70b-versatile`) for `{id,price}` pairs and validates every id and price against the catalog; `lib/price-text.js` is the deterministic parser behind it, covering the `name👉price` format, Arabic amounts (`1480 الف` → `1480000`) and commission/capacity noise. Without a key, if Groq fails, or if it returns no matches, the endpoint answers `engine: "local"` (logged to the function output) and the page falls back to its simple `👉` parser. The admin summary prints the engine, so a missing key shows up as «المحرك: محلل محلي» instead of silent weak matches.

## Database

Run `product_images_and_pricing_setup.sql` in the Supabase SQL editor. It adds the image columns, `updated_at`, and a trigger that refreshes `updated_at` on every product update.

Run `discount_and_stock_setup.sql` once too. It adds `products.stock_qty` and the RPCs `apply_warehouse_discount`, `clear_warehouse_discount` and `apply_warehouse_stock`. Without it the bulk admin actions answer `400 MIGRATION_REQUIRED` with an Arabic hint, and `api/products.js`, `lib/checkout.js` and `api/admin-products.js` detect the missing column, log a warning, and retry without `stock_qty` so prices, checkout and product editing keep working until the SQL is applied.

Required Vercel environment variables: `SUPABASE_URL`, `SUPABASE_KEY`, optional `SUPABASE_SERVICE_ROLE_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT`.

## Migrating legacy Supabase images to ImageKit

`scripts/migrate-supabase-images.mjs` copies product images still hosted on Supabase Storage to ImageKit and repoints `products.image` / `products.additional_images`. It needs `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `IMAGEKIT_PRIVATE_KEY` and `IMAGEKIT_URL_ENDPOINT`:

```bash
node scripts/migrate-supabase-images.mjs --check                 # credentials + pending count
node scripts/migrate-supabase-images.mjs                         # dry run, downloads only
node scripts/migrate-supabase-images.mjs --apply                 # upload + update rows
node scripts/migrate-supabase-images.mjs --apply --ids=21,34     # single products
node scripts/migrate-supabase-images.mjs --apply --delete-source # also delete the Supabase copies
```

It is idempotent: rows already pointing at ImageKit are skipped, uploads use deterministic names (`migrated_p<id>_<slot>.<ext>`), and each product is patched once. A JSON report is written to `migration-report.json` (git-ignored).


## Deployment

Vercel deploys the `main` branch. The GitHub repository must be public for the Vercel Git integration to read it.

The Hobby plan allows at most 12 Serverless Functions per deployment. Keep `api/` at 12 files; new endpoints should be rewrites to existing functions (see `/api/prices`, `/api/checkout`, `/api/delete-image` in `vercel.json`).
