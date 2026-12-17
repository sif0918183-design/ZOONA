/**
 * ImageKit URL -> fileId lookup must resolve by file path, so a stale
 * IMAGEKIT_URL_ENDPOINT or a changed image domain cannot orphan files when an
 * admin removes an image from a product.
 */
import assert from 'node:assert/strict';

process.env.IMAGEKIT_PRIVATE_KEY = 'test-private-key';
process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.imagekit.io/stale-endpoint';

const FILES = [
  {
    fileId: 'fid-migrated-21',
    filePath: '/products/migrated_p21_main.jpg',
    url: 'https://cdn.custom-domain.example/products/migrated_p21_main.jpg'
  },
  {
    fileId: 'fid-encoded',
    filePath: '/products/صور المنتج.jpg',
    url: 'https://ik.imagekit.io/stale-endpoint/products/صور المنتج.jpg'
  }
];

global.fetch = async (url) => {
  const href = String(url);
  if (href.startsWith('https://api.imagekit.io/v1/files?path=/products')) {
    return { ok: true, status: 200, json: async () => FILES };
  }
  throw new Error(`Unexpected fetch: ${href}`);
};

const { findImageKitFileIdByUrl } = await import('../lib/imagekit.js');

assert.equal(
  await findImageKitFileIdByUrl('https://ik.imagekit.io/lnvt9u16y7/products/migrated_p21_main.jpg'),
  'fid-migrated-21',
  'must resolve by path when the file is served from another domain'
);

assert.equal(
  await findImageKitFileIdByUrl('https://ik.imagekit.io/lnvt9u16y7/products/migrated_p21_main.jpg?updatedAt=1787468071673'),
  'fid-migrated-21',
  'must ignore ImageKit query parameters'
);

assert.equal(
  await findImageKitFileIdByUrl('https://ik.imagekit.io/lnvt9u16y7/products/%D8%B5%D9%88%D8%B1%20%D8%A7%D9%84%D9%85%D9%86%D8%AA%D8%AC.jpg'),
  'fid-encoded',
  'must match percent-encoded file names'
);

assert.equal(
  await findImageKitFileIdByUrl('https://ik.imagekit.io/lnvt9u16y7/products/missing.jpg'),
  null,
  'unknown files must not match'
);

assert.equal(await findImageKitFileIdByUrl(''), null);

console.log('imagekit lookup tests passed');
