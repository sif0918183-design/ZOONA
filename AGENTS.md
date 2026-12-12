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
node verification/test_products_and_prices.mjs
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
- ImageKit cleanup is best-effort: `api/admin-products.js` deletes removed images after a successful save/delete; `/api/delete-image` is a rewrite to `/api/upload-image?action=delete` and handles unsaved uploads.

## Database

Run `product_images_and_pricing_setup.sql` in the Supabase SQL editor. It adds the image columns, `updated_at`, and a trigger that refreshes `updated_at` on every product update.

Required Vercel environment variables: `SUPABASE_URL`, `SUPABASE_KEY`, optional `SUPABASE_SERVICE_ROLE_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT`.

## Deployment

Vercel deploys the `main` branch. The GitHub repository must be public for the Vercel Git integration to read it.

The Hobby plan allows at most 12 Serverless Functions per deployment. Keep `api/` at 12 files; new endpoints should be rewrites to existing functions (see `/api/prices`, `/api/checkout`, `/api/delete-image` in `vercel.json`).
