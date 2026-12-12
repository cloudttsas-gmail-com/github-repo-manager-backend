import User from '../models/User.js';

/**
 * An account with Operix's own access: superadmin on the account or in any membership. An account is
 * shared by every inmobiliaria it belongs to, so an inmobiliaria's admin who added that email to the
 * team could otherwise set its password, its WhatsApp or send it a password link, and take over the
 * superadmin. Only a superadmin manages such an account.
 */
export const isPlatformAccount = async (account) => {
  if (!account) return false;
  if (account.role === 'superadmin') return true;
  return Boolean(await User.exists({ accountId: account._id || account, role: 'superadmin' }));
};

export const PLATFORM_ACCOUNT_ERROR = 'Esa cuenta es del equipo de Operix: solo Operix la administra.';
