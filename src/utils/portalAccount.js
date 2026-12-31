import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import { DataMigrationChange } from '../models/DataMigration.js';
import { cleanDocumentNumber } from './identityDocument.js';
import { isTeamAccount, opensAnotherTenant } from './sharedAccount.js';

// A buyer without an email gets `<document>@portal.com` because the account needs one, and a team
// profile without access (teamProfile.js) gets one at NO_ACCESS_EMAIL_DOMAIN; both are internal and
// never shown as the person's email
export const NO_ACCESS_EMAIL_DOMAIN = 'sin-acceso.operix.invalid';
const PLACEHOLDER_EMAIL = /@(portal\.com|sin-acceso\.operix\.invalid)$/i;

export const isPlaceholderEmail = (email) => PLACEHOLDER_EMAIL.test(String(email || ''));

export const visibleEmail = (email) => (isPlaceholderEmail(email) ? '' : email || '');

export const MIN_PORTAL_PASSWORD = 8;

/**
 * Whether the password opens the account. The first password of a buyer is their document, and it was
 * saved as the document was written then («52.345.678»): their own document opens it in any spelling.
 */
export const passwordMatches = async (account, password) => {
  if (await account.comparePassword(password)) return true;
  const own = account.documentoIdentidad;
  const clean = cleanDocumentNumber(password);
  if (!own || !clean || clean !== cleanDocumentNumber(own)) return false;
  const before = await DataMigrationChange.find({ field: 'idNumber', to: clean }).distinct('from');
  for (const spelling of new Set([clean, own, ...before.slice(0, 5)])) {
    if (await account.comparePassword(spelling)) return true;
  }
  return false;
};

/**
 * After the team edits a buyer (or the buyer confirms their data), the account the buyer signs
 * in with follows the new document and email. The account is left alone where that would take
 * a sign-in from someone else: an email or document that another account already uses, or the
 * email of an account that also belongs to a team (team members sign in with it). An account that
 * also opens another company keeps both: the person signs in there with them.
 * Returns the fields it could not change, so the caller can say so.
 */
export const syncPortalAccount = async (client, { previousEmail } = {}) => {
  const membership = await User.findOne({ clientId: client._id, role: 'cliente' });
  if (!membership) return { skipped: [] };
  const account = await UserAccount.findById(membership.accountId);
  if (!account) return { skipped: [] };

  const skipped = [];
  let changed = false;
  const shared = await opensAnotherTenant(account._id, membership.tenantId);

  const idNumber = String(client.idNumber || '').trim();
  if (idNumber && account.documentoIdentidad !== idNumber) {
    const taken = await UserAccount.exists({ documentoIdentidad: idNumber, _id: { $ne: account._id } });
    if (shared || taken) skipped.push('idNumber');
    else {
      account.documentoIdentidad = idNumber;
      changed = true;
    }
  }

  const email = String(client.email || '').trim().toLowerCase();
  const before = String(previousEmail || '').trim().toLowerCase();
  if (email && /^\S+@\S+\.\S+$/.test(email) && account.email !== email) {
    // Only an email that was the buyer's: the placeholder or the one the client had before
    const ownedByBuyer = isPlaceholderEmail(account.email) || (before && account.email === before);
    const onTeam = await isTeamAccount(account);
    const taken = await UserAccount.exists({ email, _id: { $ne: account._id } });
    if (shared || !ownedByBuyer || onTeam || taken) skipped.push('email');
    else {
      account.email = email;
      changed = true;
    }
  }

  if (changed) await account.save({ validateBeforeSave: false });
  return { skipped };
};
