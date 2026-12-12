import UserAccount from '../models/UserAccount.js';
import { issuePasswordSetupToken, passwordSetupPath } from '../utils/passwordSetup.js';
import { sendPlatformTemplate, maskPhone } from './platformWhatsapp.service.js';
import { sendPlatformEmail, maskEmail, emailAddress } from './platformEmail.service.js';
import { whatsappNumber } from './tenantMessages.service.js';

/**
 * The invitation of a new Operix superadmin (Administración › Plataforma › Superadministradores).
 * One one-time link to create the password (utils/passwordSetup.js, the same one of the welcome and
 * the team access) goes by WhatsApp, with Operix's template `plataforma_invitacion_superadmin` from
 * Operix's sender number, AND by email with Operix's sender. Each channel goes on its own: a failure
 * in one never stops the other, and nothing here throws.
 */

export const SUPERADMIN_INVITE_TEMPLATE = 'plataforma_invitacion_superadmin';

const notificationsOn = () => process.env.ENABLE_NOTIFICATIONS === 'true';
const firstName = (fullName) => String(fullName || '').trim().split(/\s+/)[0] || '';
const OFF = 'Los envíos están apagados en este ambiente (ENABLE_NOTIFICATIONS).';

/**
 * Where an invitation stands: accepted (the person created the password or already signed in),
 * pending (the link still works), expired (the link expired and was never used) or none (an account
 * that never got an invitation nor signed in, e.g. one made by a script).
 * `account` must carry passwordSetup (select('+passwordSetup')).
 */
export const invitationState = (account, now = new Date()) => {
  if (account.passwordCreatedAt || account.lastLogin) return 'accepted';
  if (!account.invitation?.sentAt) return 'none';
  const expiresAt = account.passwordSetup?.expiresAt;
  return expiresAt && new Date(expiresAt) > now ? 'pending' : 'expired';
};

/**
 * Sends (or sends again) the invitation to a superadmin account. `actor` is req.user. A new link
 * replaces the previous one. Returns { whatsapp: {sent, reason?, to?}, email: {...} }, never throws.
 */
export const sendSuperadminInvitation = async ({ account, actor }) => {
  const result = { whatsapp: { sent: false }, email: { sent: false } };
  try {
    const phone = whatsappNumber(account.phone);
    const email = emailAddress(account.email);
    const name = firstName(account.fullName) || 'equipo';
    const inviter = firstName(actor?.fullName) || 'El equipo de Operix';

    // The link is issued even with the sends off: «Reenviar invitación» works once they are on
    const token = await issuePasswordSetupToken(account._id);
    const link = passwordSetupPath(token);
    await UserAccount.updateOne({ _id: account._id }, {
      $set: { 'invitation.sentAt': new Date(), 'invitation.sentBy': actor ? { accountId: actor.accountId, name: actor.fullName } : undefined },
      $inc: { 'invitation.count': 1 },
    });

    if (!notificationsOn()) {
      result.whatsapp.reason = OFF;
      result.email.reason = OFF;
      return result;
    }
    const meta = { kind: 'superadmin_invite', trigger: 'manual', sentBy: actor ? { accountId: actor.accountId, name: actor.fullName } : undefined };

    // ---- WhatsApp, from Operix's sender number
    try {
      if (!phone) {
        result.whatsapp.reason = 'Esa persona no tiene un celular de WhatsApp válido.';
      } else {
        const sent = await sendPlatformTemplate({
          to: phone, templateName: SUPERADMIN_INVITE_TEMPLATE, values: { name, inviter, link }, context: 'superadmin_invite', meta,
        });
        result.whatsapp = sent.success ? { sent: true, to: maskPhone(phone) } : { sent: false, to: maskPhone(phone), reason: sent.error };
      }
    } catch (error) {
      result.whatsapp = { sent: false, reason: error.message };
    }

    // ---- Email, with Operix's sender (it also shows the email to sign in with)
    try {
      if (!email) {
        result.email.reason = 'Esa persona no tiene un correo válido.';
      } else {
        const sent = await sendPlatformEmail({
          to: email, templateName: SUPERADMIN_INVITE_TEMPLATE, values: { name, inviter, link, email }, context: 'superadmin_invite', meta,
        });
        result.email = sent.success ? { sent: true, to: maskEmail(email) } : { sent: false, to: maskEmail(email), reason: sent.error };
      }
    } catch (error) {
      result.email = { sent: false, reason: error.message };
    }
    return result;
  } catch (error) {
    console.error('[SUPERADMIN INVITE] not sent:', error.message);
    return { whatsapp: { sent: false, reason: error.message }, email: { sent: false, reason: error.message } };
  }
};
