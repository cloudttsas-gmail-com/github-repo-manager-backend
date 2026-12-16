import Client from '../models/Client.js';
import User from '../models/User.js';
import { isPlatformAccount } from './platformAccount.js';

/**
 * An account is one person, and several companies may have it: on their team or as a buyer. What one
 * company writes (a password, a phone, a document) would change how the person enters the others, so
 * these checks come before every write on an account that already existed.
 */

/** Whether the account also belongs to another company, in any role and even if inactive there. */
export const opensAnotherTenant = async (accountId, tenantId) => Boolean(
  await User.exists({ accountId, tenantId: { $ne: tenantId } }),
);

export const SHARED_ACCOUNT_ERROR = 'Esta persona también entra a otra empresa en Operix: su contraseña, su nombre y su celular solo los cambia ella, desde su perfil.';

/** Whether the account works in some team, or is of Operix: its password opens more than a portal. */
export const isTeamAccount = async (account) => Boolean(
  await User.exists({ accountId: account._id, role: { $ne: 'cliente' } }),
) || isPlatformAccount(account);

const phoneKey = (phone) => String(phone || '').replace(/\D/g, '').replace(/^57(?=\d{10}$)/, '');

/** The same mobile, with or without the 57 of Colombia. An empty one is the same as none. */
export const isSamePhone = (a, b) => phoneKey(a) !== '' && phoneKey(a) === phoneKey(b);

/**
 * Whether a code sent to a buyer's phone may set the password of the account. Each company writes
 * the phone of its own buyers, so the code only proves who the person is when the account opens
 * nothing but the portal and every company has the same phone.
 */
export const canResetByPhone = async (account) => {
  if (await isTeamAccount(account)) return false;
  const clientIds = await User.distinct('clientId', { accountId: account._id, role: 'cliente' });
  const clients = await Client.find({ _id: { $in: clientIds } }).select('phone').lean();
  return clients.length > 0 && clients.every((client) => isSamePhone(client.phone, clients[0].phone));
};
