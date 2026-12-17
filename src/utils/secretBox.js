import crypto from 'crypto';
import AppError from './AppError.js';

/**
 * AES-256-GCM for the secrets kept in the database (the WhatsApp access token and PIN of each
 * project and of each Operix number). The key comes from PLATFORM_SECRETS_KEY: 64 hex characters or
 * 44 base64 ones (32 bytes) are used as they are; any other text is hashed with SHA-256 into a
 * 32-byte key. Stored format: <key version>:<iv>:<tag>:<ciphertext>, the last three in base64.
 *
 * To change the key: PLATFORM_SECRETS_KEY_V1 = the old key, PLATFORM_SECRETS_KEY = the new one and
 * PLATFORM_SECRETS_KEY_VERSION = v2. What was saved with v1 is still read; `npm run
 * migrate:whatsapp-secrets -- --apply` takes it to v2, and then PLATFORM_SECRETS_KEY_V1 can go.
 */

const ENCRYPTED = /^(v\d+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/;

const currentVersion = () => process.env.PLATFORM_SECRETS_KEY_VERSION || 'v1';

const keyOf = (version) => {
  const raw = version === currentVersion()
    ? process.env.PLATFORM_SECRETS_KEY
    : process.env[`PLATFORM_SECRETS_KEY_${version.toUpperCase()}`];
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  const decoded = /^[A-Za-z0-9+/]{43}=$/.test(raw) ? Buffer.from(raw, 'base64') : null;
  if (decoded?.length === 32) return decoded;
  return crypto.createHash('sha256').update(raw).digest();
};

export const hasPlatformSecretsKey = () => Boolean(process.env.PLATFORM_SECRETS_KEY);

const missingKey = () => new AppError('Falta la variable PLATFORM_SECRETS_KEY en el servidor: sin ella Operix no guarda el token del número.', 503);

/** Stops an operation that will save a secret, before it touches Meta. */
export const assertPlatformSecretsKey = () => {
  if (!hasPlatformSecretsKey()) throw missingKey();
};

/** True for a value saved by encryptSecret (a Meta token or a PIN never has this shape). */
export const isEncrypted = (value) => ENCRYPTED.test(String(value ?? ''));

/** True when the value is encrypted with the key version in use. */
export const isCurrent = (value) => isEncrypted(value) && String(value).startsWith(`${currentVersion()}:`);

export const encryptSecret = (plain) => {
  if (plain === undefined || plain === null || plain === '') return undefined;
  const key = keyOf(currentVersion());
  if (!key) throw missingKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [currentVersion(), iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':');
};

/** The plain text, or an error when the key is missing or is not the one the value was saved with. */
export const decryptSecret = (stored) => {
  if (!stored) return undefined;
  const [, version, iv, tag, data] = ENCRYPTED.exec(String(stored)) || [];
  if (!version) throw new AppError('El secreto guardado no tiene un formato válido.', 500);
  const key = keyOf(version);
  if (!key) throw missingKey();
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new AppError('No se pudo leer el token guardado: PLATFORM_SECRETS_KEY cambió desde que se conectó el número.', 500);
  }
};

/** A project's secret: the values saved before they were encrypted are used as they are. */
export const readSecret = (stored) => (isEncrypted(stored) ? decryptSecret(stored) : stored);
