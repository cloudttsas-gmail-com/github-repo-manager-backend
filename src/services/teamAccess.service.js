import Company from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import UserCompany from '../models/UserCompany.js';
import { sendEmail } from '../utils/notifications.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { agencyName } from '../utils/agency.js';
import { issuePasswordSetupToken, passwordSetupPath, PASSWORD_SETUP_DAYS } from '../utils/passwordSetup.js';
import { isPlaceholderEmail } from '../utils/portalAccount.js';
import { opensAnotherTenant } from '../utils/sharedAccount.js';
import { companyWhatsAppAccount, sendCompanyNotice } from './whatsappTemplates.service.js';
import { sendPlatformTemplate, maskPhone } from './platformWhatsapp.service.js';
import { sendPlatformEmail, maskEmail, emailAddress } from './platformEmail.service.js';
import { whatsappNumber } from './tenantMessages.service.js';

/**
 * The access of a team member whose profile was just completed (an advisor the import created
 * without access gets its email and WhatsApp), and «Reenviar acceso». One one-time link to create
 * the password goes by email AND by WhatsApp, each channel on its own (a failure in one never stops
 * the other, and nothing here throws):
 * - completed by an Operix account (superadmin): Operix's template `plataforma_acceso_equipo` from
 *   Operix's number, and the email with Operix's sender (sendPlatformEmail);
 * - completed by the inmobiliaria: the project's template `operix_acceso_equipo` from the project's
 *   own number (sendCompanyNotice), and an email signed by the inmobiliaria. A project's message
 *   never goes out with Operix's number: without its own number there is no WhatsApp.
 * In a residential complex both go only by email, with their own text (no approved template yet).
 * So does the link of a person who was invited or also works in another inmobiliaria: that one may have
 * written the phone of the account.
 */

export const TEAM_ACCESS_PLATFORM_TEMPLATE = 'plataforma_acceso_equipo';
export const TEAM_ACCESS_NOTICE = 'acceso_equipo';

const notificationsOn = () => process.env.ENABLE_NOTIFICATIONS === 'true';
const appUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3002').replace(/\/$/, '');
const firstName = (fullName) => String(fullName || '').trim().split(/\s+/)[0] || '';
const OFF = 'Los envíos están apagados en este ambiente (ENABLE_NOTIFICATIONS).';
const INVITED_EMAIL_CHANGED = 'La persona cambió el correo de su cuenta: quítala del equipo e invítala otra vez con el correo nuevo.';

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The email the inmobiliaria's path sends: same text as its WhatsApp template, signed by the inmobiliaria. */
export const teamAccessEmail = ({ name, project, agency, link, email, businessType, invited }) => ({
  subject: businessType === 'residential_complex' ? `Tu acceso a Operix para ${agency}` : `Tu acceso a Operix para el proyecto ${project}`,
  html: `
    <div style="font-family: Arial, sans-serif; color: #333; max-width: 560px; margin: 0 auto; border: 1px solid #eee; padding: 24px; border-radius: 8px;">
      <p style="font-size: 15px; line-height: 1.5;">Hola ${escapeHtml(name)}, ya tienes acceso a Operix para ${businessType === 'residential_complex' ? escapeHtml(agency) : `el proyecto ${escapeHtml(project)} de ${escapeHtml(agency)}`}.</p>
      <p style="font-size: 15px; line-height: 1.5;">Toca el botón para crear tu contraseña. El enlace sirve una sola vez y vence en ${PASSWORD_SETUP_DAYS} días.${invited ? ' Ya tienes una cuenta en Operix: la contraseña que crees reemplaza la de antes.' : ''}</p>
      <p style="font-size: 14px; color: #0f172a;">Tu correo para entrar: <strong>${escapeHtml(email)}</strong></p>
      <div style="text-align: center; margin: 24px 0;"><a href="${escapeHtml(link)}" style="background: #111827; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Crear mi contraseña</a></div>
      <p style="font-size: 12px; color: #64748b;">Si el botón no abre, copia este enlace: <a href="${escapeHtml(link)}" style="color: #0284c7; word-break: break-all;">${escapeHtml(link)}</a></p>
      <p style="font-size: 12px; color: #64748b; margin-top: 24px;">${escapeHtml(agency)}</p>
    </div>`,
});

/**
 * The project the access names: the one open in the app (if the member works in it), else the
 * member's first project. null when the member has none.
 */
export const accessProjectOf = async ({ membership, companyId }) => {
  const assignments = await UserCompany.find({ userId: membership._id, tenantId: membership.tenantId }).select('companyId').lean();
  const ids = assignments.map((a) => String(a.companyId));
  // A member without projects (the owner) takes the open one
  const chosen = companyId && (ids.includes(String(companyId)) || ids.length === 0) ? companyId : ids[0];
  if (!chosen) return null;
  return Company.findOne({ _id: chosen, tenantId: membership.tenantId });
};

/** Why the member cannot get the access yet ('' when it can). */
export const accessBlock = (account) => {
  if (!account) return 'No encontramos la cuenta de esa persona.';
  if (account.noAccess) return 'Primero completa su perfil con su correo y su WhatsApp.';
  if (!emailAddress(account.email) || isPlaceholderEmail(account.email)) return 'Esa persona no tiene correo.';
  return '';
};

/**
 * Sends the access to a team member. `actor` is req.user: a superadmin sends with Operix's number
 * and template, anyone else with the project's. Returns { whatsapp: {sent, reason?, to?}, email: {...},
 * by: 'operix'|'project', project } and never throws.
 */
export const sendTeamAccess = async ({ membership, account, actor, companyId }) => {
  const by = actor?.role === 'superadmin' ? 'operix' : 'project';
  const result = { by, whatsapp: { sent: false }, email: { sent: false } };
  try {
    const block = accessBlock(account);
    if (block) {
      result.whatsapp.reason = block;
      result.email.reason = block;
      return result;
    }
    const [company, tenant] = await Promise.all([
      accessProjectOf({ membership, companyId }),
      Tenant.findById(membership.tenantId).select('name businessType'),
    ]);
    const businessType = businessTypeOf(tenant);
    const agency = company ? await agencyName(company) : (tenant?.name || 'tu inmobiliaria');
    const project = company?.name || 'de tu inmobiliaria';
    result.project = company ? { id: String(company._id), name: company.name } : null;
    const invited = Boolean(membership.invitedEmail);
    if (invited && membership.invitedEmail !== account.email) {
      result.whatsapp.reason = INVITED_EMAIL_CHANGED;
      result.email.reason = INVITED_EMAIL_CHANGED;
      return result;
    }
    const onlyEmail = invited || await opensAnotherTenant(account._id, membership.tenantId);
    const name = firstName(account.fullName) || 'equipo';
    const phone = whatsappNumber(account.phone);
    const email = emailAddress(account.email);

    if (!notificationsOn()) {
      result.whatsapp.reason = OFF;
      result.email.reason = OFF;
      return result;
    }

    // One link for both channels (a new one replaces the previous one)
    const token = await issuePasswordSetupToken(account._id, { invitation: onlyEmail });
    const path = passwordSetupPath(token);
    const meta = { tenantId: membership.tenantId, kind: 'team_access', trigger: 'manual', sentBy: actor ? { accountId: actor.accountId, name: actor.fullName } : undefined };

    // ---- WhatsApp
    try {
      if (businessType === 'residential_complex') {
        result.whatsapp.reason = 'En un conjunto el acceso se envía solo por correo.';
      } else if (onlyEmail) {
        result.whatsapp.reason = 'Esa persona ya tenía una cuenta en Operix: el enlace va solo a su correo.';
      } else if (!phone) {
        result.whatsapp.reason = 'Esa persona no tiene un celular de WhatsApp.';
      } else if (by === 'operix') {
        const sent = await sendPlatformTemplate({
          to: phone, templateName: TEAM_ACCESS_PLATFORM_TEMPLATE, values: { name, project, agency, link: path }, context: 'team_access', meta,
        });
        result.whatsapp = sent.success ? { sent: true, to: maskPhone(phone) } : { sent: false, to: maskPhone(phone), reason: sent.error };
      } else if (!company || !companyWhatsAppAccount(company)) {
        // Never with Operix's number: the project sends from its own or not at all
        result.whatsapp.reason = 'El proyecto no tiene un número de WhatsApp conectado.';
      } else {
        const sent = await sendCompanyNotice({ company, to: phone, notice: TEAM_ACCESS_NOTICE, values: { name, project, token }, manual: true });
        result.whatsapp = sent.success ? { sent: true, to: maskPhone(phone) } : { sent: false, to: maskPhone(phone), reason: sent.error };
      }
    } catch (error) {
      result.whatsapp = { sent: false, reason: error.message };
    }

    // ---- Email
    try {
      if (by === 'operix') {
        const sent = await sendPlatformEmail({
          to: email, templateName: TEAM_ACCESS_PLATFORM_TEMPLATE, values: { name, project, agency, link: path, email }, context: 'team_access', meta, businessType,
        });
        result.email = sent.success ? { sent: true, to: maskEmail(email) } : { sent: false, to: maskEmail(email), reason: sent.error };
      } else {
        const { subject, html } = teamAccessEmail({ name, project, agency, link: `${appUrl()}/${path}`, email, businessType, invited });
        const sent = await sendEmail(email, subject, html);
        result.email = sent?.success && sent.provider !== 'disabled'
          ? { sent: true, to: maskEmail(email) }
          : { sent: false, to: maskEmail(email), reason: sent?.provider === 'disabled' ? OFF : `El correo no salió: ${sent?.error || 'error del proveedor de correo'}` };
      }
    } catch (error) {
      result.email = { sent: false, reason: error.message };
    }
    return result;
  } catch (error) {
    console.error('[TEAM ACCESS] not sent:', error.message);
    return { ...result, whatsapp: { sent: false, reason: error.message }, email: { sent: false, reason: error.message } };
  }
};
