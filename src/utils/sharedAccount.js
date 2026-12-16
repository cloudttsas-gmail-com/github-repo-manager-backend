import crypto from 'crypto';
import Client from '../models/Client.js';
import User from '../models/User.js';
import { isPlatformAccount } from './platformAccount.js';

/**
 * An account is one person, and several companies may have it: on their team or as a buyer. What one
 * company writes (a password, a phone, a document) would change how the person enters the others, so
 * these checks come before every write on an account that already existed.
 */

// Anyone may invite anyone: until the person accepts (teamInvitation.js) it counts for nothing
const ACCEPTED = { invitedEmail: { $exists: false } };

/** Whether the account also belongs to another company, in any role and even if inactive there. */
export const opensAnotherTenant = async (accountId, tenantId) => Boolean(
  await User.exists({ accountId, tenantId: { $ne: tenantId }, ...ACCEPTED }),
);

export const SHARED_ACCOUNT_ERROR = 'Esta persona también entra a otra empresa en Operix: su contraseña, su nombre y su celular solo los cambia ella, desde su perfil.';

/** Whether the account works in some team, or is of Operix: its password opens more than a portal. */
export const isTeamAccount = async (account) => Boolean(
  await User.exists({ accountId: account._id, role: { $ne: 'cliente' }, ...ACCEPTED }),
) || isPlatformAccount(account);

/** The digits that identify a mobile, with or without the 57 of Colombia ('' when there is none) */
export const phoneKey = (phone) => String(phone || '').replace(/\D/g, '').replace(/^57(?=\d{10}$)/, '');

/** The same mobile. An empty one is the same as none. */
export const isSamePhone = (a, b) => phoneKey(a) !== '' && phoneKey(a) === phoneKey(b);

/**
 * The phone that received the code of a portal session, as the session carries it: each company may
 * rewrite the phone of its buyers afterwards, so the one that was verified travels signed, not in clear.
 */
export const phoneProof = (phone) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`phone:${phoneKey(phone)}`).digest('base64url');

/**
 * Whether a code sent to a buyer's phone may set the password of the account. Each company writes
 * the phone of its own buyers, so the code only proves who the person is when the account opens
 * nothing but the portal and every portal it opens (`clientIds`) has the same phone.
 */
export const canResetByPhone = async (account, clientIds) => {
  if (await isTeamAccount(account)) return false;
  const clients = await Client.find({ _id: { $in: clientIds } }).select('phone').lean();
  return new Set(clients.map((client) => phoneKey(client.phone)).filter(Boolean)).size === 1;
};
