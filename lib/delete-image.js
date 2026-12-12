/**
 * Deletes a product image from ImageKit. Admin password required.
 * Exposed through /api/delete-image (rewritten to /api/upload-image?action=delete)
 * so it shares the upload serverless function.
 */
import { deleteImageKitFile, isImageKitConfigured } from './imagekit.js';

export async function handleDeleteImage(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ error: 'Server configuration error' });
  }
  if (!isImageKitConfigured()) {
    return res.status(500).json({ error: 'Image storage is not configured' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON body' }); }
  }
  body = body || {};

  const adminPassword = body.adminPassword || req.query.adminPassword;
  if (!adminPassword) {
    return res.status(401).json({ error: 'Admin password required for this operation' });
  }

  const crypto = await import('crypto');
  const hashedProvided = crypto.createHash('sha256').update(adminPassword).digest('hex');
  const key = SERVICE_KEY || SUPABASE_KEY;
  const authUrl = `${SUPABASE_URL}/rest/v1/admin_settings?key=eq.admin_password&select=value`;
  const authResponse = await fetch(authUrl, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  });

  if (!authResponse.ok) {
    console.error('[Delete-Image] Auth fetch failed:', authResponse.status);
    return res.status(500).json({ error: 'Internal Auth Error' });
  }

  const authData = await authResponse.json();
  if (!authData || authData.length === 0 || authData[0].value !== hashedProvided) {
    return res.status(403).json({ error: 'Unauthorized: Invalid admin password' });
  }

  const fileId = body.fileId ? String(body.fileId).trim() : null;
  const url = body.url ? String(body.url).trim() : null;
  if (!fileId && !url) {
    return res.status(400).json({ error: 'fileId or url is required' });
  }

  const result = await deleteImageKitFile({ fileId, url });
  return res.status(200).json({
    success: true,
    deleted: Boolean(result.deleted),
    reason: result.reason || null
  });
}
