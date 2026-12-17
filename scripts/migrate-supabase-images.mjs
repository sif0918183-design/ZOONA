#!/usr/bin/env node
/**
 * Copies product images hosted on Supabase Storage to ImageKit and repoints the
 * product rows, so the storefront stops spending Supabase egress on photos.
 *
 * Dry run (default) downloads and reports, but writes nothing:
 *   node scripts/migrate-supabase-images.mjs
 *
 * Apply:
 *   node scripts/migrate-supabase-images.mjs --apply
 *   node scripts/migrate-supabase-images.mjs --apply --ids=21,34 --concurrency=2
 *
 * Options:
 *   --apply             upload to ImageKit and update Supabase rows
 *   --ids=1,2,3         only these product ids
 *   --limit=N           stop after N products that need migration
 *   --concurrency=N     parallel products (default 3)
 *   --report=PATH       report file (default migration-report.json)
 *   --delete-source     delete the Supabase object once the copy is verified
 *   --check             verify both credentials and exit without copying anything
 *
 * Required env: SUPABASE_URL, IMAGEKIT_PRIVATE_KEY, IMAGEKIT_URL_ENDPOINT and a
 * Supabase key. Row updates need SUPABASE_SERVICE_ROLE_KEY unless RLS allows the
 * anon key to update products.
 */

import { writeFileSync } from 'node:fs';

const IMAGEKIT_UPLOAD_URL = process.env.IMAGEKIT_UPLOAD_URL || 'https://upload.imagekit.io/api/v1/files/upload';
const IMAGEKIT_API_BASE = process.env.IMAGEKIT_API_BASE || 'https://api.imagekit.io/v1';
const MAX_BYTES = 15 * 1024 * 1024;
const RETRIES = 3;
const PAGE_SIZE = 500;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { apply: false, check: false, ids: null, limit: 0, concurrency: 3, report: 'migration-report.json', deleteSource: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--delete-source') opts.deleteSource = true;
    else if (arg.startsWith('--ids=')) opts.ids = arg.slice(6).split(',').map(Number).filter(Boolean);
    else if (arg.startsWith('--limit=')) opts.limit = Number(arg.slice(8)) || 0;
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg.startsWith('--report=')) opts.report = arg.slice(9);
    else if (arg === '--help' || arg === '-h') {
      console.log('See the header of scripts/migrate-supabase-images.mjs for usage.');
      process.exit(0);
    } else fail(`Unknown argument: ${arg}`);
  }
  return opts;
}

function requiredEnv(name) {
  const value = (process.env[name] || '').trim();
  if (!value) fail(`Missing environment variable ${name}`);
  return value;
}

const opts = parseArgs(process.argv.slice(2));
const SUPABASE_URL = requiredEnv('SUPABASE_URL').replace(/\/$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '').trim();
const IMAGEKIT_PRIVATE_KEY = requiredEnv('IMAGEKIT_PRIVATE_KEY');
const IMAGEKIT_ENDPOINT = requiredEnv('IMAGEKIT_URL_ENDPOINT').replace(/\/$/, '');

if (!SUPABASE_KEY) fail('Missing SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY)');

const supabaseHost = new URL(SUPABASE_URL).host;
const supabaseHeaders = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  'Content-Type': 'application/json'
};
const imagekitAuth = `Basic ${Buffer.from(`${IMAGEKIT_PRIVATE_KEY}:`).toString('base64')}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry(fn, label) {
  let lastError;
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < RETRIES) await sleep(500 * attempt);
    }
  }
  throw new Error(`${label}: ${lastError.message}`);
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchProducts() {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const query = `select=id,name,image,image_file_id,additional_images&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`;
    const res = await fetch(`${SUPABASE_URL}/rest/v1/products?${query}`, { headers: supabaseHeaders });
    if (!res.ok) throw new Error(`GET products failed: HTTP ${res.status} ${await res.text()}`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error('GET products returned a non-array payload');
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

function isSupabaseStorageUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.host === supabaseHost && parsed.pathname.includes('/storage/v1/object/');
  } catch {
    return false;
  }
}

function collectRefs(product) {
  const refs = [];
  if (product.image) {
    refs.push({ slot: 'main', index: -1, url: product.image });
  }
  let extras = product.additional_images;
  if (typeof extras === 'string') {
    try { extras = JSON.parse(extras); } catch { extras = []; }
  }
  if (!Array.isArray(extras)) extras = [];
  extras.forEach((item, index) => {
    const url = typeof item === 'string' ? item : item && item.url;
    if (url) refs.push({ slot: `extra${index}`, index, url });
  });
  return refs;
}

function extensionFor(url, contentType) {
  const match = new URL(url).pathname.match(/\.(jpe?g|png|gif|webp|avif|svg)$/i);
  if (match) return `.${match[1].toLowerCase().replace('jpeg', 'jpg')}`;
  const byType = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/svg+xml': '.svg'
  };
  return byType[contentType] || '.jpg';
}

async function downloadImage(url) {
  const res = await retry(() => fetch(url, { redirect: 'follow' }), `download ${url}`);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) throw new Error(`unexpected content-type: ${contentType || 'none'}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) throw new Error('downloaded an empty file');
  if (buffer.length > MAX_BYTES) throw new Error(`file too large: ${buffer.length} bytes`);
  return { buffer, contentType };
}

async function uploadToImageKit(buffer, fileName) {
  const form = new FormData();
  form.append('file', buffer.toString('base64'));
  form.append('fileName', fileName);
  form.append('folder', '/products');
  form.append('useUniqueFileName', 'false');

  const res = await retry(
    () => fetch(IMAGEKIT_UPLOAD_URL, { method: 'POST', headers: { Authorization: imagekitAuth }, body: form }),
    `upload ${fileName}`
  );
  if (!res.ok) throw new Error(`ImageKit upload failed: HTTP ${res.status} ${await res.text()}`);
  const data = await res.json();
  const url = data.url || (data.filePath ? `${IMAGEKIT_ENDPOINT}${data.filePath}` : '');
  if (!url) throw new Error('ImageKit response is missing a url');
  return { url, fileId: data.fileId || null };
}

async function patchProduct(id, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/products?id=eq.${id}`, {
    method: 'PATCH',
    headers: { ...supabaseHeaders, Prefer: 'return=minimal' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const error = new Error(`PATCH products?id=eq.${id} failed: HTTP ${res.status} ${await res.text()}`);
    error.status = res.status;
    throw error;
  }
}

async function verifyImage(url) {
  try {
    const res = await fetch(url, { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

async function deleteSupabaseObject(url) {
  const marker = '/storage/v1/object/public/';
  const path = new URL(url).pathname;
  const at = path.indexOf(marker);
  if (at === -1) return false;
  const objectPath = path.slice(at + marker.length);
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${objectPath}`, {
    method: 'DELETE',
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
  });
  return res.ok;
}

function buildPatch(product, migrated) {
  const patch = {};
  const main = migrated.find((item) => item.slot === 'main');
  if (main) {
    patch.image = main.to;
    patch.image_file_id = main.fileId || null;
  }
  const extras = migrated.filter((item) => item.slot !== 'main');
  if (extras.length > 0) {
    const replacements = new Map(extras.map((item) => [item.index, item]));
    const current = Array.isArray(product.additional_images) ? product.additional_images : [];
    const merged = [];
    current.forEach((item, index) => {
      const replacement = replacements.get(index);
      if (replacement) {
        merged.push({ url: replacement.to, fileId: replacement.fileId || null });
        return;
      }
      const url = typeof item === 'string' ? item : item && item.url;
      if (!url) return;
      merged.push({ url, fileId: (typeof item === 'object' && item && item.fileId) || null });
    });
    patch.additional_images = merged;
  }
  return patch;
}

async function migrateProduct(product) {
  const refs = collectRefs(product).filter((ref) => isSupabaseStorageUrl(ref.url));
  if (refs.length === 0) return { id: product.id, name: product.name, status: 'skipped', images: [] };

  const migrated = [];
  for (const ref of refs) {
    const { buffer, contentType } = await downloadImage(ref.url);
    const fileName = `migrated_p${product.id}_${ref.slot}${extensionFor(ref.url, contentType)}`;

    if (!opts.apply) {
      migrated.push({ slot: ref.slot, index: ref.index, from: ref.url, to: fileName, bytes: buffer.length });
      continue;
    }

    const uploaded = await uploadToImageKit(buffer, fileName);
    if (!(await verifyImage(uploaded.url))) throw new Error(`new image is not reachable: ${uploaded.url}`);
    migrated.push({ slot: ref.slot, index: ref.index, from: ref.url, to: uploaded.url, fileId: uploaded.fileId, bytes: buffer.length });
  }

  if (!opts.apply) {
    return { id: product.id, name: product.name, status: 'dry-run', images: migrated };
  }

  await patchProduct(product.id, buildPatch(product, migrated));

  let deleted = 0;
  if (opts.deleteSource) {
    for (const item of migrated) {
      if (await deleteSupabaseObject(item.from)) deleted += 1;
    }
  }

  return { id: product.id, name: product.name, status: 'migrated', deleted, images: migrated };
}

function logResult(result) {
  if (result.status === 'skipped') return;
  const sizeKb = Math.round(result.images.reduce((sum, item) => sum + (item.bytes || 0), 0) / 1024);
  const label = result.status === 'dry-run' ? 'would migrate' : 'migrated';
  console.log(`  #${result.id} ${result.name} — ${label} ${result.images.length} image(s), ${sizeKb} KB`);
}

async function checkCredentials() {
  const products = await fetchProducts();
  console.log(`✓ Supabase read OK (${products.length} products)`);

  const res = await fetch(`${IMAGEKIT_API_BASE}/files?limit=1`, { headers: { Authorization: imagekitAuth } });
  if (!res.ok) fail(`ImageKit credentials rejected: HTTP ${res.status} ${await res.text()}`);
  console.log('✓ ImageKit credentials OK');

  const candidates = products.filter((product) => collectRefs(product).some((ref) => isSupabaseStorageUrl(ref.url)));
  const images = candidates.reduce(
    (sum, product) => sum + collectRefs(product).filter((ref) => isSupabaseStorageUrl(ref.url)).length,
    0
  );
  console.log(`✓ ${candidates.length} product(s) with ${images} Supabase-hosted image(s) pending migration`);
}

async function main() {
  if (opts.check) {
    await checkCredentials();
    return;
  }

  console.log(`Supabase: ${supabaseHost}`);
  console.log(`ImageKit: ${IMAGEKIT_ENDPOINT}`);
  console.log(`Mode: ${opts.apply ? 'APPLY (writes to ImageKit and Supabase)' : 'DRY RUN (no writes)'}`);

  const products = await fetchProducts();
  const selected = opts.ids ? products.filter((product) => opts.ids.includes(Number(product.id))) : products;
  const candidates = selected.filter((product) => collectRefs(product).some((ref) => isSupabaseStorageUrl(ref.url)));
  const queue = opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates;

  const totalImages = queue.reduce(
    (sum, product) => sum + collectRefs(product).filter((ref) => isSupabaseStorageUrl(ref.url)).length,
    0
  );
  console.log(`Products: ${products.length} total, ${candidates.length} with Supabase-hosted images, ${totalImages} image(s) to copy\n`);

  const results = await mapPool(queue, opts.concurrency, async (product) => {
    try {
      const result = await migrateProduct(product);
      logResult(result);
      return result;
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        fail(`${error.message}\n  The Supabase key cannot update products. Use SUPABASE_SERVICE_ROLE_KEY.`);
      }
      console.error(`  ✗ #${product.id} ${product.name} — ${error.message}`);
      return { id: product.id, name: product.name, status: 'failed', error: error.message, images: [] };
    }
  });

  const done = results.filter((result) => result.status === 'migrated' || result.status === 'dry-run');
  const failed = results.filter((result) => result.status === 'failed');
  const copied = done.reduce((sum, result) => sum + result.images.length, 0);
  const bytes = done.reduce((sum, result) => sum + result.images.reduce((inner, item) => inner + (item.bytes || 0), 0), 0);

  const report = {
    mode: opts.apply ? 'apply' : 'dry-run',
    finishedAt: new Date().toISOString(),
    products: products.length,
    productsWithSupabaseImages: candidates.length,
    productsProcessed: queue.length,
    imagesCopied: copied,
    bytesCopied: bytes,
    failed: failed.length,
    results
  };
  writeFileSync(opts.report, JSON.stringify(report, null, 2));

  console.log(`\n${opts.apply ? 'Migrated' : 'Would migrate'} ${copied} image(s) across ${done.length} product(s), ${(bytes / 1048576).toFixed(2)} MB.`);
  if (failed.length > 0) {
    console.log(`Failed: ${failed.length} product(s). Fix them and re-run; migrated rows are skipped automatically.`);
  }
  console.log(`Report: ${opts.report}`);
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => fail(error.message));
