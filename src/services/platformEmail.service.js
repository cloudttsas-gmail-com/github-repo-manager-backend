import PlatformMessage from '../models/PlatformMessage.js';
import { sendEmail } from '../utils/notifications.js';
import { fillTemplateBody, freeStaleClaim, templateButton } from './platformWhatsapp.service.js';

/**
 * The email side of Operix's messages to the inmobiliarias (Mensajes a inmobiliarias): the same text
 * as the WhatsApp template (fillTemplateBody), its button as a link, sent with the server's email
 * sender (sendEmail, Resend) and kept in PlatformMessage with channel 'email', like the WhatsApp ones.
 */

const SUBJECTS = {
  plataforma_bienvenida: (v) => `${v.agency || 'Tu inmobiliaria'} ya tiene su cuenta en Operix`,
  plataforma_acceso_equipo: (v) => `Tu acceso a Operix para el proyecto ${v.project || 'de tu inmobiliaria'}`,
  plataforma_invitacion_superadmin: () => 'Tu acceso como superadministrador de Operix',
  plataforma_suscripcion_por_vencer: (v) => `El plan de ${v.agency || 'tu inmobiliaria'} en Operix vence el ${v.date}`,
  plataforma_suscripcion_vencida: (v) => `El plan de ${v.agency || 'tu inmobiliaria'} en Operix venció`,
  plataforma_cuenta_suspendida: (v) => `La cuenta de ${v.agency || 'tu inmobiliaria'} en Operix está suspendida`,
  plataforma_cuenta_reactivada: (v) => `La cuenta de ${v.agency || 'tu inmobiliaria'} en Operix está activa otra vez`,
  plataforma_seguimiento: () => 'Te escribimos de Operix',
  plataforma_novedades: () => 'Novedades de Operix',
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** user@example.com → u•••@example.com, for the history and the panel. */
export const maskEmail = (email) => {
  const [user, domain] = String(email || '').split('@');
  if (!domain) return '';
  return `${user.slice(0, 1)}•••@${domain}`;
};

/** A valid email address, lowercased, or null. */
export const emailAddress = (value) => {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
};

/**
 * Subject and HTML of one of Operix's messages. `unsubscribeUrl` adds the line to stop the news.
 * The welcome also shows the email to sign in with.
 */
export const platformEmail = (templateName, values = {}, { unsubscribeUrl } = {}) => {
  const text = fillTemplateBody(templateName, values);
  const button = templateButton(templateName, values);
  const subject = (SUBJECTS[templateName] || (() => 'Mensaje de Operix'))(values);
  const html = `
    <div style="font-family: Arial, sans-serif; color: #333; max-width: 560px; margin: 0 auto; border: 1px solid #eee; padding: 24px; border-radius: 8px;">
      <p style="margin: 0 0 16px; font-size: 20px; font-weight: bold; color: #0f172a;">Operix</p>
      <p style="font-size: 15px; line-height: 1.5;">${escapeHtml(text)}</p>
      ${values.email ? `<p style="font-size: 14px; color: #0f172a;">Tu correo para entrar: <strong>${escapeHtml(values.email)}</strong></p>` : ''}
      ${button ? `<div style="text-align: center; margin: 24px 0;"><a href="${escapeHtml(button.url)}" style="background: #111827; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">${escapeHtml(button.text)}</a></div>
      <p style="font-size: 12px; color: #64748b;">Si el botón no abre, copia este enlace: <a href="${escapeHtml(button.url)}" style="color: #0284c7; word-break: break-all;">${escapeHtml(button.url)}</a></p>` : ''}
      <p style="font-size: 12px; color: #64748b; margin-top: 24px;">Operix · Cobranza de lotes a plazos</p>
      ${unsubscribeUrl ? `<p style="font-size: 12px; color: #64748b;">Si no quieres recibir más novedades de Operix, <a href="${escapeHtml(unsubscribeUrl)}" style="color: #64748b;">date de baja aquí</a>.</p>` : ''}
    </div>`;
  return { subject, html };
};

/**
 * Sends one of Operix's messages by email. Same contract as sendPlatformTemplate: never throws,
 * returns { success, error }, keeps the row in PlatformMessage. With `dedupeKey` the message is
 * claimed first; a duplicate sends nothing ({ duplicate: true }); a failed or skipped send frees the
 * key so a later round tries again (an email failure is the provider's, worth retrying).
 */
export const sendPlatformEmail = async ({ to, templateName, values = {}, context, meta = {}, dedupeKey, unsubscribeUrl } = {}) => {
  const base = { channel: 'email', to: maskEmail(to), templateName, context, ...meta };
  let claim = null;
  if (dedupeKey) {
    const claimKey = () => PlatformMessage.create({ ...base, status: 'sending', dedupeKey });
    try {
      claim = await claimKey();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      if (!(await freeStaleClaim(dedupeKey))) return { success: false, duplicate: true, error: 'Ese correo ya se envió.' };
      try {
        claim = await claimKey();
      } catch (again) {
        if (again?.code === 11000) return { success: false, duplicate: true, error: 'Ese correo ya se envió.' };
        throw again;
      }
    }
  }
  const record = (status, extra = {}) => {
    const free = status !== 'sent';
    const write = claim
      ? PlatformMessage.updateOne({ _id: claim._id }, { $set: { status, ...extra }, ...(free ? { $unset: { dedupeKey: 1 } } : {}) })
      : PlatformMessage.create({ ...base, status, ...extra });
    return write.catch((error) => console.error('[PLATFORM EMAIL] message not recorded:', error.message));
  };
  try {
    const { subject, html } = platformEmail(templateName, values, { unsubscribeUrl });
    const result = await sendEmail(to, subject, html);
    if (result?.provider === 'disabled') {
      const reason = 'Los envíos de correo están apagados en este ambiente (ENABLE_NOTIFICATIONS).';
      await record('skipped', { reason });
      return { success: false, error: reason };
    }
    if (!result?.success) {
      const reason = `El correo no salió: ${result?.error || 'error del proveedor de correo'}`;
      await record('failed', { reason });
      return { success: false, error: reason };
    }
    await record('sent', {});
    return { success: true };
  } catch (error) {
    await record('failed', { reason: error.message });
    return { success: false, error: error.message };
  }
};
