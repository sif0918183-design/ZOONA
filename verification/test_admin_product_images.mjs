import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'zoona-admin-images-'));
mkdirSync(join(root, 'api'), { recursive: true });
mkdirSync(join(root, 'lib'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
copyFileSync('api/admin-products.js', join(root, 'api', 'admin-products.js'));
copyFileSync('lib/imagekit.js', join(root, 'lib', 'imagekit.js'));
copyFileSync('lib/price-text.js', join(root, 'lib', 'price-text.js'));
copyFileSync('lib/groq-prices.js', join(root, 'lib', 'groq-prices.js'));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.IMAGEKIT_PRIVATE_KEY = 'test-imagekit-key';
process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.imagekit.io/zoona';

const { default: handler } = await import(pathToFileURL(join(root, 'api', 'admin-products.js')).href);

const ADMIN_PASSWORD = 'secret-password';
const ADMIN_HASH = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest('hex');

const oldProduct = {
  image: 'https://cdn.example.com/1.jpg',
  image_file_id: 'file-1',
  additional_images: [
    { url: 'https://cdn.example.com/2.jpg', fileId: 'file-2' },
    { url: 'https://cdn.example.com/3.jpg', fileId: 'file-3' }
  ]
};

let deletedFileIds = [];
let patchedBody = null;
let postedBody = null;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { get: () => 'application/json' }
  };
}

global.fetch = async (url, options = {}) => {
  const href = String(url);
  const method = (options.method || 'GET').toUpperCase();

  if (href.includes('/rest/v1/admin_settings?key=eq.admin_password')) {
    return jsonResponse([{ value: ADMIN_HASH }]);
  }
  if (href.includes('/rest/v1/products?id=eq.1&select=image,image_file_id,additional_images,price,stock_qty')) {
    return jsonResponse([oldProduct]);
  }
  if (href.endsWith('/rest/v1/products') && method === 'POST') {
    postedBody = JSON.parse(options.body);
    return jsonResponse([{ id: 9, ...postedBody }], 201);
  }
  if (href.endsWith('/rest/v1/products?id=eq.1') && method === 'PATCH') {
    patchedBody = JSON.parse(options.body);
    return jsonResponse({}, 204);
  }
  if (href.endsWith('/rest/v1/products?id=eq.1') && method === 'DELETE') {
    return jsonResponse({}, 204);
  }
  if (href.startsWith('https://api.imagekit.io/v1/files?path=/products')) {
    return jsonResponse([]);
  }
  if (href.startsWith('https://api.imagekit.io/v1/files/') && method === 'DELETE') {
    deletedFileIds.push(decodeURIComponent(href.split('/').pop()));
    return jsonResponse({}, 204);
  }
  throw new Error(`Unexpected fetch: ${method} ${href}`);
};

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
    end() { return this; }
  };
}

async function call({ method, id, body }) {
  const req = {
    method,
    headers: { origin: 'https://zoonasd.com' },
    query: id ? { id: String(id), adminPassword: ADMIN_PASSWORD } : { adminPassword: ADMIN_PASSWORD },
    body
  };
  const res = makeRes();
  await handler(req, res);
  return res;
}

// POST: cap at 8 total images, remove duplicates and invalid URLs.
const manyImages = [
  { url: 'https://cdn.example.com/2.jpg', fileId: 'file-2' },
  { url: 'https://cdn.example.com/2.jpg', fileId: 'file-2-dup' },
  { url: 'javascript:alert(1)', fileId: 'bad' },
  { url: 'https://cdn.example.com/3.jpg', fileId: 'file-3' },
  { url: 'https://cdn.example.com/4.jpg', fileId: 'file-4' },
  { url: 'https://cdn.example.com/5.jpg', fileId: 'file-5' },
  { url: 'https://cdn.example.com/6.jpg', fileId: 'file-6' },
  { url: 'https://cdn.example.com/7.jpg', fileId: 'file-7' },
  { url: 'https://cdn.example.com/8.jpg', fileId: 'file-8' },
  { url: 'https://cdn.example.com/9.jpg', fileId: 'file-9' }
];

let res = await call({
  method: 'POST',
  body: {
    adminPassword: ADMIN_PASSWORD,
    name: 'منتج',
    image: 'https://cdn.example.com/1.jpg',
    image_file_id: 'file-1',
    additional_images: manyImages
  }
});
assert.equal(res.statusCode, 200);
assert.equal(postedBody.additional_images.length, 7);
assert.equal(postedBody.additional_images.some(img => img.url === 'javascript:alert(1)'), false);
assert.equal(new Set(postedBody.additional_images.map(img => img.url)).size, 7);
assert.equal(postedBody.additional_images.some(img => img.url === 'https://cdn.example.com/1.jpg'), false);

// PATCH: removing an image deletes it from ImageKit.
deletedFileIds = [];
res = await call({
  method: 'PATCH',
  id: 1,
  body: {
    adminPassword: ADMIN_PASSWORD,
    image: 'https://cdn.example.com/1.jpg',
    image_file_id: 'file-1',
    additional_images: [{ url: 'https://cdn.example.com/2.jpg', fileId: 'file-2' }]
  }
});
assert.equal(res.statusCode, 204);
assert.deepEqual(deletedFileIds, ['file-3']);

// DELETE: deleting the product removes all of its images.
deletedFileIds = [];
res = await call({ method: 'DELETE', id: 1, body: { adminPassword: ADMIN_PASSWORD } });
assert.equal(res.statusCode, 204);
assert.deepEqual(new Set(deletedFileIds), new Set(['file-1', 'file-2', 'file-3']));

console.log('admin product image tests passed');
