import crypto from 'crypto';
import UserAccount from '../models/UserAccount.js';

/**
 * One-time link to create the password of a team account (the button of plataforma_bienvenida_acceso),
 * so the password is never sent by chat. Only the SHA-256 of the token is stored; issuing a new link
 * replaces the previous one, and using it (or its expiry) burns it.
 */

export const PASSWORD_SETUP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** The app path the link opens, relative to FRONTEND_URL: admin/create-password/<token>. */
export const passwordSetupPath = (token) => `admin/create-password/${token}`;

/** Issues a new link for the account and returns its token. */
export const issuePasswordSetupToken = async (accountId) => {
  const token = crypto.randomBytes(32).toString('base64url');
  await UserAccount.updateOne(
    { _id: accountId },
    { $set: { passwordSetup: { tokenHash: hashOf(token), expiresAt: new Date(Date.now() + PASSWORD_SETUP_DAYS * DAY_MS) } } },
  );
  return token;
};

const validShape = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{30,100}$/.test(token);

/** The active account of a valid, unexpired link, or null. Does not burn it. */
export const findPasswordSetupAccount = async (token) => {
  if (!validShape(token)) return null;
  return UserAccount.findOne({ 'passwordSetup.tokenHash': hashOf(token), 'passwordSetup.expiresAt': { $gt: new Date() }, status: 'active' });
};

/**
 * Burns the link atomically and returns its account, or null when it was already used, expired or
 * never existed: two requests with the same link never both get through.
 */
export const consumePasswordSetupToken = async (token) => {
  if (!validShape(token)) return null;
  return UserAccount.findOneAndUpdate(
    { 'passwordSetup.tokenHash': hashOf(token), 'passwordSetup.expiresAt': { $gt: new Date() }, status: 'active' },
    { $unset: { passwordSetup: 1 } },
    { new: true },
  ).select('+passwordHash');
};
