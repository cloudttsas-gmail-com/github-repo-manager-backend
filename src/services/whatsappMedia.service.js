import { GRAPH_API_URL } from '../config/meta.js';
import { uploadToR2 } from '../utils/storage.js';

/**
 * Files of WhatsApp chats (photos, voice notes, videos, documents, stickers). Meta keeps a file for
 * 30 days and only hands it out with the number's token, so Operix copies it to R2 when it arrives:
 * the chat then shows it like any other upload (random, unguessable key). A file that cannot be
 * copied (too big, Meta or R2 failing) stays in the chat as «not available».
 */

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/wav': 'wav',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/zip': 'zip',
};

/** Extension for the stored copy: from the file name when it has a short one, else from the type. */
export const extensionFor = (mimeType = '', filename = '') => {
  const fromName = String(filename).match(/\.([A-Za-z0-9]{1,8})$/)?.[1];
  if (fromName) return fromName.toLowerCase();
  return EXTENSIONS[String(mimeType).split(';')[0].trim().toLowerCase()] || 'bin';
};

/**
 * Downloads a file from Meta with the account of the number that received it.
 * Returns { buffer, mimeType, size } or throws with a short reason.
 */
export const downloadMetaMedia = async (account, mediaId) => {
  if (!account?.accessToken) throw new Error('number without token');
  const headers = { Authorization: `Bearer ${account.accessToken}` };
  const infoRes = await fetch(`${GRAPH_API_URL}/${encodeURIComponent(mediaId)}`, { headers, signal: AbortSignal.timeout(20000) });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || !info.url) throw new Error(info.error?.message || `Meta answered ${infoRes.status}`);
  if (Number(info.file_size) > MAX_MEDIA_BYTES) throw new Error('file too big');
  const fileRes = await fetch(info.url, { headers, signal: AbortSignal.timeout(60000) });
  if (!fileRes.ok) throw new Error(`download answered ${fileRes.status}`);
  const buffer = Buffer.from(await fileRes.arrayBuffer());
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error('file too big');
  return { buffer, mimeType: info.mime_type || fileRes.headers.get('content-type') || 'application/octet-stream', size: buffer.length };
};

/**
 * Copies the file of a message to R2. Returns the fields to merge into `media`: { url, size } when it
 * worked, { unavailable: true, error } when not. Never throws.
 */
export const storeWhatsappMedia = async (account, media = {}) => {
  try {
    if (media.link) return { url: media.link };
    if (!media.id) return { unavailable: true, error: 'no file id' };
    const file = await downloadMetaMedia(account, media.id);
    const mimeType = media.mimeType || file.mimeType;
    const url = await uploadToR2({ buffer: file.buffer, mimetype: mimeType, originalname: `file.${extensionFor(mimeType, media.filename)}` }, 'whatsapp-media');
    return { url, size: file.size };
  } catch (error) {
    console.warn('[WHATSAPP MEDIA] file not stored:', error.message);
    return { unavailable: true, error: String(error.message || 'unknown').slice(0, 200) };
  }
};
