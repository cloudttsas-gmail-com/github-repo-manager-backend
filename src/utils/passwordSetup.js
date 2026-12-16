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

/** Issues a new link for the account and returns its token. */
export const issuePasswordSetupToken = async (accountId) => {
  const token = crypto.randomBytes(32).toString('base64url');
  await UserAccount.updateOne(
    { _id: accountId },
    { $set: { passwordSetup: { tokenHash: hashOf(token), expiresAt: new Date(Date.now() + PASSWORD_SETUP_DAYS * DAY_MS) } } },
  );
  return token;
};

/**
 * Whether the password of an existing account may still be its ID number, as the portal creates a
 * buyer's: nobody on a team uses it and it was never created with a link. An account that chose its
 * password another way (the portal, a sign-up) also counts, and only has to create it again.
 */
export const mayHaveDefaultPassword = async (account) => !account.passwordCreatedAt
  && !(await User.exists({ accountId: account._id, status: 'active', role: { $ne: 'cliente' } }));

/**
 * Whether the person still has no password they know: Operix replaced it and they have not created a new
 * one, or Operix created the account and they never signed in. Their next welcome carries the link.
 */
export const needsPasswordLink = (account) => !account.passwordCreatedAt
  && (Boolean(account.passwordReplacedAt) || !account.lastLogin);

/**
 * Puts a random password on the account and drops its pending links, inside the caller's transaction.
 * Answers false, changing nothing, when the person created a password in the meantime.
 */
export const replacePassword = async (accountId, session) => {
  const result = await UserAccount.updateOne(
    { _id: accountId, passwordCreatedAt: null },
    {
      $set: { passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('base64url'), 12), passwordReplacedAt: new Date() },
      $unset: { passwordSetup: 1, emailChange: 1 },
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
