// ImageKit helpers shared by upload/delete/admin endpoints.
const IMAGEKIT_PRIVATE_KEY = process.env.IMAGEKIT_PRIVATE_KEY;
const IMAGEKIT_URL_ENDPOINT = process.env.IMAGEKIT_URL_ENDPOINT;

function authHeader() {
  return 'Basic ' + Buffer.from(IMAGEKIT_PRIVATE_KEY + ':').toString('base64');
}

export function isImageKitConfigured() {
  return Boolean(IMAGEKIT_PRIVATE_KEY);
}

export async function deleteImageKitFileById(fileId) {
  if (!fileId || !IMAGEKIT_PRIVATE_KEY) return { deleted: false, reason: 'missing_file_id' };
  try {
    const res = await fetch(
      `https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE', headers: { Authorization: authHeader() } }
    );
    if (res.ok || res.status === 204) return { deleted: true };
    return { deleted: false, reason: `imagekit_${res.status}` };
  } catch (e) {
    return { deleted: false, reason: e.message };
  }
}

function decodePath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function pathnameOf(url) {
  try {
    return decodePath(new URL(url).pathname);
  } catch {
    return '';
  }
}

export async function findImageKitFileIdByUrl(url) {
  if (!url || !IMAGEKIT_PRIVATE_KEY) return null;
  const clean = String(url).split('?')[0];
  const urlPath = pathnameOf(clean);
  const endpoint = (IMAGEKIT_URL_ENDPOINT || '').replace(/\/$/, '');
  const limit = 1000;

  try {
    for (let skip = 0; skip < 10000; skip += limit) {
      const res = await fetch(
        `https://api.imagekit.io/v1/files?path=/products&limit=${limit}&skip=${skip}`,
        { headers: { Authorization: authHeader() } }
      );
      if (!res.ok) return null;
      const files = await res.json();
      if (!Array.isArray(files) || files.length === 0) return null;

      const match = files.find((f) => {
        // The account id or a custom domain is part of the URL, so compare the
        // tail: a stale IMAGEKIT_URL_ENDPOINT must not orphan the file.
        const filePath = f.filePath ? decodePath(f.filePath) : '';
        if (urlPath && filePath && (urlPath === filePath || urlPath.endsWith(filePath))) return true;
        const fileUrl = (f.url || '').split('?')[0];
        const composed = f.filePath && endpoint ? endpoint + f.filePath : '';
        return fileUrl === clean || composed === clean;
      });
      if (match) return match.fileId || null;
      if (files.length < limit) return null;
    }
  } catch (e) {
    return null;
  }
  return null;
}

export async function deleteImageKitFile({ fileId, url }) {
  if (fileId) return deleteImageKitFileById(fileId);
  if (url) {
    const found = await findImageKitFileIdByUrl(url);
    if (found) return deleteImageKitFileById(found);
  }
  return { deleted: false, reason: 'not_found' };
}

export function collectImageRefs({ image, image_file_id, additional_images }) {
  const refs = [];
  if (image) refs.push({ url: image, fileId: image_file_id || null });

  let extras = additional_images;
  if (typeof extras === 'string') {
    try { extras = JSON.parse(extras); } catch { extras = []; }
  }
  if (!Array.isArray(extras)) extras = [];
  extras.forEach((item) => {
    if (typeof item === 'string') {
      if (item) refs.push({ url: item, fileId: null });
    } else if (item && item.url) {
      refs.push({ url: item.url, fileId: item.fileId || null });
    }
  });

  return refs;
}
