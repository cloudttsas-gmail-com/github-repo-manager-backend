import Company from '../models/Company.js';
import Client from '../models/Client.js';
import Lot from '../models/Lot.js';
import User from '../models/User.js';
import { sendEmail } from '../utils/notifications.js';
import { agencyName, inProject } from '../utils/agency.js';
import { companyWhatsAppAccount, sendCompanyNotice, propertyName } from './whatsappTemplates.service.js';

/**
 * Notice to the person picked as authorizer of a change of the initial quota's deadline:
 * an email and, from the project's WhatsApp number, the `operix_cambio_plazo` template.
 * Who registers the change in their own name gets no notice.
 */

export const ROLE_NAMES = {
  superadmin: 'Superadministrador',
  tenant_admin: 'Dueño de la inmobiliaria',
  company_admin: 'Administrador del proyecto',
  administrador: 'Administrador',
  gerente: 'Gerente',
  jefe_cartera: 'Jefe de cartera',
  auxiliar_cartera: 'Auxiliar de cartera',
  contador: 'Contador',
  auxiliar_contable: 'Auxiliar contable',
  ejecutivo_comercial: 'Ejecutivo comercial',
  vendedor: 'Asesor comercial',
  agent: 'Asesor',
};
export const roleName = (role) => ROLE_NAMES[role] || role || '';

// Meta refuses template values with line breaks, tabs or more than four spaces in a row
const WHATSAPP_REASON_MAX = 300;
export const whatsappText = (value, max = WHATSAPP_REASON_MAX) => {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const frontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3002').replace(/\/$/, '');
export const contractLink = ({ clientId, contractId }) => `${frontendUrl()}/admin/clients/${clientId}/contracts/${contractId}`;

/** Email of the notice: subject and HTML, with every value escaped. */
export const deadlineNoticeEmail = (v) => {
  const row = (label, value) => `<tr><td style="padding:6px 12px 6px 0;color:#666;vertical-align:top;white-space:nowrap">${label}</td><td style="padding:6px 0;color:#111">${value}</td></tr>`;
  const reason = escapeHtml(v.reason).replace(/\r?\n/g, '<br>');
  return {
    subject: `Cambio de plazo de la cuota inicial: ${v.clientName}`,
    html: `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111;max-width:560px">
        <p>Hola ${escapeHtml(v.name)},</p>
        <p>${escapeHtml(v.recordedByName)} (${escapeHtml(v.recordedByRole)}) cambió el plazo de la cuota inicial de <strong>${escapeHtml(v.clientName)}</strong> y te registró como quien autoriza el cambio.</p>
        <table style="border-collapse:collapse;margin:12px 0">
          ${row('Inmueble', escapeHtml(v.property))}
          ${row('Plazo anterior', escapeHtml(v.from))}
          ${row('Plazo nuevo', `${escapeHtml(v.to)} (${escapeHtml(v.option)})`)}
          ${row('Observación', reason)}
          ${row('Registró', `${escapeHtml(v.recordedByName)} (${escapeHtml(v.recordedByRole)}), ${escapeHtml(v.recordedAt)}`)}
          ${row('Autoriza', `${escapeHtml(v.name)} (${escapeHtml(v.authorizerRole)})`)}
        </table>
        <p><a href="${escapeHtml(v.link)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#fff;text-decoration:none;border-radius:8px">Ver el contrato</a></p>
        <p style="color:#666">Si no estás de acuerdo, ábrelo en Operix y usa «Cambiar plazo de la inicial».<br>${escapeHtml(v.agency)}</p>
      </div>`,
  };
};

const bogotaDateTime = (date) => new Date(date).toLocaleString('es-CO', {
  timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * Sends the notice and says what went out: { email, whatsapp }, each 'sent', 'disabled' (the
 * server does not send notifications), 'paused' (the project's messages are paused while imported data is reviewed), 'missing' (no email or phone, or no WhatsApp number in the
 * project) or 'failed'. Never throws: the change is already saved.
 */
export const notifyDeadlineAuthorizer = async ({
  contract, tenantId, companyId, authorizerId, recordedBy, from, to, option, reason, recordedAt = new Date(),
}) => {
  const outcome = { email: 'missing', whatsapp: 'missing' };
  try {
    const [authorizer, company, client, lot] = await Promise.all([
      User.findOne({ _id: authorizerId, tenantId }).populate('accountId', 'fullName email phone').lean(),
      Company.findById(companyId),
      Client.findOne({ _id: contract.client, tenantId }).select('name').lean(),
      contract.lot ? Lot.findOne({ _id: contract.lot, tenantId }).select('lotNumber manzana propertyType').lean() : null,
    ]);
    const account = authorizer?.accountId;
    if (!account || !company) return outcome;
    const agency = await agencyName(company);
    const property = propertyName(lot, company.propertyType);
    const values = {
      name: account.fullName || 'equipo',
      authorizerRole: roleName(authorizer.role),
      recordedByName: recordedBy.name || 'Alguien del equipo',
      recordedByRole: roleName(recordedBy.role),
      clientName: client?.name || 'el comprador',
      clientId: String(contract.client),
      contractId: String(contract._id),
      from, to, option, reason,
      agency,
      recordedAt: bogotaDateTime(recordedAt),
    };

    if (account.email) {
      const { subject, html } = deadlineNoticeEmail({
        ...values, property: `${property} ${inProject(company, agency)}`.trim(), link: contractLink(values),
      });
      const sent = await sendEmail(account.email, subject, html).catch(() => ({ success: false }));
      outcome.email = sent?.provider === 'disabled' ? 'disabled' : sent?.success ? 'sent' : 'failed';
    }
    if (account.phone && companyWhatsAppAccount(company)) {
      const sent = await sendCompanyNotice({
        company, to: account.phone, notice: 'cambio_plazo',
        values: { ...values, property, reason: whatsappText(reason) },
      });
      outcome.whatsapp = ['disabled', 'paused'].includes(sent?.provider) ? sent.provider : sent?.success ? 'sent' : 'failed';
    }
  } catch (error) {
    console.error('[DEADLINE_NOTICE] The notice to the authorizer was not sent:', error.message);
  }
  return outcome;
};

/** By which channels an authorizer can be told, for the list and the confirmation. */
export const noticeChannels = (account, company) => ({
  email: Boolean(account?.email),
  whatsapp: Boolean(account?.phone && companyWhatsAppAccount(company)),
  // Why there is no WhatsApp: no mobile, or no number connected in the project
  phone: Boolean(account?.phone),
  projectWhatsapp: Boolean(companyWhatsAppAccount(company)),
});
