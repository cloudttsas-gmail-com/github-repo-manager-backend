import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';

/**
 * One-time link to create the password of a team account (the button of plataforma_bienvenida),
 * so the password is never sent by chat. Only the SHA-256 of the token is stored; issuing a new link
 * replaces the previous one, and using it (or its expiry) burns it.
 */

export const PASSWORD_SETUP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** The app path the link opens, relative to FRONTEND_URL: admin/create-password/<token>. */
export const passwordSetupPath = (token) => `admin/create-password/${token}`;

/** Issues a new link for the account and returns its token. `invitation`: only for a link that goes to the email alone. */
export const issuePasswordSetupToken = async (accountId, { invitation } = {}) => {
  const token = crypto.randomBytes(32).toString('base64url');
  await UserAccount.updateOne(
    { _id: accountId },
    { $set: { passwordSetup: { tokenHash: hashOf(token), expiresAt: new Date(Date.now() + PASSWORD_SETUP_DAYS * DAY_MS), ...(invitation ? { invitation } : {}) } } },
  );
  return token;
};

/**
 * Whether someone else may know the password of an existing account that is about to own a business. A
 * buyer's may still be the ID number, unless it was created with a link. The one of a person on a team
 * may be the one its admin typed, or created with a link that went to the phone that admin wrote. An
 * owner's and Operix's are their own.
 */
export const mayBeKnownByOthers = async (account) => {
  if (account.role === 'superadmin') return false;
  const roles = await User.distinct('role', { accountId: account._id, status: 'active', role: { $ne: 'cliente' } });
  if (roles.includes('tenant_admin') || roles.includes('superadmin')) return false;
  return roles.length > 0 || !account.passwordCreatedAt;
};

/**
 * Whether the person still has no password they know: Operix replaced it and they have not created a new
 * one, or Operix created the account and they never signed in. Their next welcome carries the link.
 */
export const needsPasswordLink = (account) => !account.passwordCreatedAt
  && (Boolean(account.passwordReplacedAt) || !account.lastLogin);

/**
 * Puts a random password on the account and drops its pending links, inside the caller's transaction.
 * Answers false, changing nothing, when the person created a password since `account` was read.
 */
export const replacePassword = async (account, session) => {
  const result = await UserAccount.updateOne(
    { _id: account._id, passwordCreatedAt: account.passwordCreatedAt ?? null },
    {
      $set: { passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('base64url'), 12), passwordReplacedAt: new Date() },
      $unset: { passwordCreatedAt: 1, passwordSetup: 1, emailChange: 1 },
    },
    { session },
  );
  return result.matchedCount === 1;
};

const validShape = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{30,100}$/.test(token);

/** The active account of a valid, unexpired link, or null. Does not burn it. */
export const findPasswordSetupAccount = async (token) => {
  if (!validShape(token)) return null;
  return UserAccount.findOne({ 'passwordSetup.tokenHash': hashOf(token), 'passwordSetup.expiresAt': { $gt: new Date() }, status: 'active' });
};

/**
 * Burns the link atomically and returns its account (with the `passwordSetup` it had), or null when it
 * was already used, expired or never existed: two requests with the same link never both get through.
 */
export const consumePasswordSetupToken = async (token) => {
  if (!validShape(token)) return null;
  return UserAccount.findOneAndUpdate(
    { 'passwordSetup.tokenHash': hashOf(token), 'passwordSetup.expiresAt': { $gt: new Date() }, status: 'active' },
    { $unset: { passwordSetup: 1 } },
  ).select('+passwordHash +passwordSetup');
};
