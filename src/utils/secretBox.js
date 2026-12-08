import crypto from 'crypto';
import AppError from './AppError.js';

/**
 * AES-256-GCM for the platform secrets kept in the database (the access token of each Operix
 * WhatsApp number). The key comes from PLATFORM_SECRETS_KEY: 64 hex characters or 44 base64 ones
 * (32 bytes) are used as they are; any other text is hashed with SHA-256 into a 32-byte key.
 * Stored format: v1:<iv>:<tag>:<ciphertext>, each part in base64.
 */

const VERSION = 'v1';

const platformKey = () => {
  const raw = process.env.PLATFORM_SECRETS_KEY;
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  const decoded = /^[A-Za-z0-9+/]{43}=$/.test(raw) ? Buffer.from(raw, 'base64') : null;
  if (decoded?.length === 32) return decoded;
  return crypto.createHash('sha256').update(raw).digest();
};

export const hasPlatformSecretsKey = () => Boolean(process.env.PLATFORM_SECRETS_KEY);

const missingKey = () => new AppError('Falta la variable PLATFORM_SECRETS_KEY en el servidor: sin ella Operix no guarda el token del número.', 503);

export const encryptSecret = (plain) => {
  if (plain === undefined || plain === null || plain === '') return undefined;
  const key = platformKey();
  if (!key) throw missingKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':');
};

/** The plain text, or an error when the key is missing or is not the one the value was saved with. */
export const decryptSecret = (stored) => {
  if (!stored) return undefined;
  const key = platformKey();
  if (!key) throw missingKey();
  const [version, iv, tag, data] = String(stored).split(':');
  if (version !== VERSION || !iv || !tag || !data) throw new AppError('El secreto guardado no tiene un formato válido.', 500);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new AppError('No se pudo leer el token guardado: PLATFORM_SECRETS_KEY cambió desde que se conectó el número.', 500);
  }
};
