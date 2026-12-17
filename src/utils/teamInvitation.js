import User from '../models/User.js';
import { isPlatformAccount } from './platformAccount.js';

/**
 * Adding a person who already has an account to a team is an invitation. Another company may know their
 * password or have written their phone, and anyone can register a company, so the membership waits
 * (inactive, with the email it was sent to) and nothing of the account changes until the person creates
 * a password with the link sent to that email, and only there.
 */

/** The fields of the membership that invites the account, or {} for one of Operix, that only Operix manages. */
export const invitationTo = async (account) => (
  await isPlatformAccount(account) ? {} : { status: 'inactive', invitedEmail: account.email }
);

/** Opens the teams that were waiting for the person, after they used the link sent to that email. */
export const acceptInvitations = (account) => User.updateMany(
  { accountId: account._id, invitedEmail: account.email },
  { $set: { status: 'active' }, $unset: { invitedEmail: 1 } },
);

export const INVITATION_PENDING_ERROR = 'Esta persona todavía no acepta la invitación: entra cuando cree su contraseña con el enlace que le llegó al correo. Puedes enviarlo otra vez con «Reenviar acceso».';
