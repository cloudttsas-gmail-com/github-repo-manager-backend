import crypto from 'crypto';
import UserAccount from '../models/UserAccount.js';

/**
 * Change of the sign-in email from Mi perfil: the person asks for it with their current password and
 * confirms it with a one-time link sent to the new address, which proves the new address is theirs.
 * Only the SHA-256 of the token is stored; asking again replaces the previous link.
 */

export const EMAIL_CHANGE_HOURS = 24;

const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const validShape = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{30,100}$/.test(token);

/** The app path the link opens, relative to FRONTEND_URL. */
export const emailChangePath = (token) => `admin/confirm-email/${token}`;

/** Stores the pending change and returns the token of its link. */
export const issueEmailChange = async ({ accountId, email, tenantId, role }) => {
  const token = crypto.randomBytes(32).toString('base64url');
  await UserAccount.updateOne(
    { _id: accountId },
    { $set: { emailChange: { email, tokenHash: hashOf(token), expiresAt: new Date(Date.now() + EMAIL_CHANGE_HOURS * 3600 * 1000), requestedAt: new Date(), tenantId, role } } },
  );
  return token;
};

/**
 * Burns the link atomically and returns the account as it was before (with `emailChange`), or null
 * when it was already used, expired or never existed.
 */
export const consumeEmailChange = async (token) => {
  if (!validShape(token)) return null;
  return UserAccount.findOneAndUpdate(
    { 'emailChange.tokenHash': hashOf(token), 'emailChange.expiresAt': { $gt: new Date() }, status: 'active' },
    { $unset: { emailChange: 1 } },
    { new: false },
  ).select('+emailChange');
};

const escapeHtml = (value) => String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** HTML of the short notices about the sign-in email. `html` is trusted markup; `name` is escaped. */
export const emailNotice = (name, html, footer = 'Si no reconoces este cambio, responde este correo.') => (
  `<p>Hola ${escapeHtml(name)},</p><p>${html}</p><p>${footer}</p><p>Operix</p>`
);

export { escapeHtml };

export const appUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3002').replace(/\/$/, '');
