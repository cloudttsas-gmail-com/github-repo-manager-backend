import crypto from 'crypto';

/**
 * Link in Operix's news email (plataforma_novedades) to stop them for one inmobiliaria, without
 * signing in: <tenantId>.<HMAC of it>. Only the server can make it, and it only turns the news off.
 */

const secret = () => process.env.JWT_SECRET || '';
const signatureOf = (tenantId) => crypto.createHmac('sha256', secret()).update(`platform-news:${tenantId}`).digest('base64url').slice(0, 32);

export const newsUnsubscribeToken = (tenantId) => `${tenantId}.${signatureOf(String(tenantId))}`;

/** The tenantId of a valid token, or null. */
export const tenantOfUnsubscribeToken = (token) => {
  const [tenantId, signature] = String(token || '').split('.');
  if (!/^[a-f0-9]{24}$/.test(tenantId || '') || !signature) return null;
  const expected = Buffer.from(signatureOf(tenantId));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? tenantId : null;
};

const apiUrl = () => (process.env.API_URL || 'http://localhost:5000').replace(/\/$/, '').replace(/\/api$/, '');

/** The full link the email shows. */
export const newsUnsubscribeUrl = (tenantId) => `${apiUrl()}/api/platform/messages/unsubscribe/${newsUnsubscribeToken(tenantId)}`;
