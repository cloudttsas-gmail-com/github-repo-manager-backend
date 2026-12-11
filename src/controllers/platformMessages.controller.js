import mongoose from 'mongoose';
import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import PlatformMessage from '../models/PlatformMessage.js';
import PlatformMessagingSetting from '../models/PlatformMessagingSetting.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { getServerWhatsAppAccount, maskPhone, reviewTemplates } from '../services/platformWhatsapp.service.js';
import {
  TENANT_TEMPLATES, MANUAL_KINDS, PLAN_LABELS, kindOfTemplate, loadMessagingSetting, validateMessagingSetting,
  tenantRecipients, sendTenantMessage, sendWelcome, fillTemplateBody, tenantTemplateList,
} from '../services/tenantMessages.service.js';
import { PLATFORM_TEMPLATES } from '../services/platformWhatsapp.service.js';

/**
 * Administración › Plataforma › Mensajes a inmobiliarias (superadmin only, see platformMessages.routes.js):
 * the automatic messages Operix sends to the admin of each inmobiliaria, the review of their
 * templates in the WABA of Operix's sender number, manual sends (seguimiento and novedades) and the history.
 */

const MODULE = 'PLATFORM_MESSAGES';
const MAX_TENANTS = 100;

const audit = (req, action, targetId, details) => logAudit(req, { action: `PLATFORM_MESSAGES_${action}`, module: MODULE, targetId: targetId ? String(targetId) : undefined, details });
const settingJson = (setting) => ({
  automatic: setting.automatic, expiringDaysBefore: setting.expiringDaysBefore, updatedBy: setting.updatedBy, updatedAt: setting.updatedAt,
});

/** GET /: settings, templates (with their trigger and fields), their review in the sender's WABA. */
export const getOverview = async (req, res, next) => {
  try {
    const setting = await loadMessagingSetting();
    const account = await getServerWhatsAppAccount();
    const review = account ? await reviewTemplates(account, Object.values(TENANT_TEMPLATES)) : null;
    res.json({
      success: true,
      data: {
        setting: settingJson(setting),
        templates: tenantTemplateList(setting),
        review,
        sender: account ? { source: account.source, phoneNumberId: account.phoneNumberId, wabaId: account.wabaId || null } : null,
        notificationsEnabled: process.env.ENABLE_NOTIFICATIONS === 'true',
      },
    });
  } catch (error) { next(error); }
};

/** PUT /settings { automatic: { welcome, expiring, expired, suspended, reactivated }, expiringDaysBefore } */
export const updateSettings = async (req, res, next) => {
  try {
    let update;
    try {
      update = validateMessagingSetting(req.body || {});
    } catch (error) {
      return next(new AppError(error.message, 400));
    }
    const before = await loadMessagingSetting();
    const setting = await PlatformMessagingSetting.findOneAndUpdate(
      { key: before.key },
      { $set: { ...update, updatedBy: { accountId: req.user.accountId, name: req.user.fullName } } },
      { new: true },
    );
    await audit(req, 'SETTINGS', setting._id, {
      before: { automatic: before.automatic, expiringDaysBefore: before.expiringDaysBefore },
      after: { automatic: setting.automatic, expiringDaysBefore: setting.expiringDaysBefore },
    });
    res.json({ success: true, data: { setting: settingJson(setting) } });
  } catch (error) { next(error); }
};

/** GET /tenants: every inmobiliaria with who gets its messages (masked) and whether it accepts news. */
export const listTenants = async (req, res, next) => {
  try {
    const tenants = await Tenant.find({}).sort({ name: 1 }).select('name status plan subscriptionEnd phone platformMessages').lean();
    const recipients = await tenantRecipients(tenants);
    res.json({
      success: true,
      data: tenants.map((t) => {
        const recipient = recipients.get(String(t._id));
        return {
          _id: t._id, name: t.name, status: t.status, plan: t.plan, planLabel: PLAN_LABELS[t.plan] || t.plan, subscriptionEnd: t.subscriptionEnd,
          marketingOptIn: Boolean(t.platformMessages?.marketingOptIn),
          recipient: recipient.to ? { to: maskPhone(recipient.to), source: recipient.source, name: recipient.name } : null,
          recipientReason: recipient.to ? undefined : recipient.reason,
        };
      }),
    });
  } catch (error) { next(error); }
};

/** Checks a manual send: template, inmobiliarias and values. Throws AppError(400). */
const manualInput = async (body = {}) => {
  const kind = kindOfTemplate(body.templateName);
  if (!kind || !MANUAL_KINDS.includes(kind)) throw new AppError('A mano solo se envían plataforma_seguimiento y plataforma_novedades.', 400);
  const ids = [...new Set((Array.isArray(body.tenantIds) ? body.tenantIds : []).map(String))];
  if (!ids.length) throw new AppError('Elige al menos una inmobiliaria.', 400);
  if (ids.length > MAX_TENANTS) throw new AppError(`Máximo ${MAX_TENANTS} inmobiliarias por envío.`, 400);
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('Hay una inmobiliaria que no es válida.', 400);
  const definition = PLATFORM_TEMPLATES[TENANT_TEMPLATES[kind]];
  const values = {};
  for (const field of definition.fields.filter((f) => f.manual)) {
    const value = String(body.values?.[field.key] ?? '').replace(/\s+/g, ' ').trim();
    if (!value) throw new AppError(`Escribe ${field.label.toLowerCase()}.`, 400);
    if (value.length > field.max) throw new AppError(`${field.label} admite hasta ${field.max} caracteres.`, 400);
    values[field.key] = value;
  }
  if (definition.button?.key) {
    const link = String(body.values?.link ?? '').trim().replace(/^\/+/, '');
    if (link && !/^[\w\-./?=&%#]{1,200}$/.test(link)) throw new AppError('El enlace de «Ver novedades» es una ruta de la app, como ayuda o ayuda/empresas.', 400);
    if (link) values.link = link;
  }
  const tenants = await Tenant.find({ _id: { $in: ids } });
  if (tenants.length !== ids.length) throw new AppError('Hay una inmobiliaria que no existe.', 400);
  return { kind, templateName: TENANT_TEMPLATES[kind], values, tenants };
};

/** Why one inmobiliaria will not get a manual message, or null. */
const blockReason = (kind, tenant, recipient) => {
  if (!recipient.to) return recipient.reason;
  if (kind === 'news' && !tenant.platformMessages?.marketingOptIn) return 'La inmobiliaria no acepta recibir novedades de Operix.';
  return null;
};

/** POST /preview { templateName, tenantIds, values }: the text each admin gets, or why not. Sends nothing. */
export const previewManual = async (req, res, next) => {
  try {
    const { kind, templateName, values, tenants } = await manualInput(req.body);
    const recipients = await tenantRecipients(tenants);
    const rows = tenants.map((tenant) => {
      const recipient = recipients.get(String(tenant._id));
      const reason = blockReason(kind, tenant, recipient);
      return {
        tenantId: String(tenant._id), tenantName: tenant.name, canSend: !reason, reason: reason || undefined,
        to: recipient.to ? maskPhone(recipient.to) : null,
        text: fillTemplateBody(templateName, { ...values, name: recipient.name, agency: tenant.name }),
      };
    });
    res.json({ success: true, data: { templateName, rows, counts: { sendable: rows.filter((r) => r.canSend).length, blocked: rows.filter((r) => !r.canSend).length } } });
  } catch (error) { next(error); }
};

/** POST /send { templateName, tenantIds, values, confirm: true }: sends one by one; AuditLog with the counts. */
export const sendManual = async (req, res, next) => {
  try {
    if (process.env.ENABLE_NOTIFICATIONS !== 'true') return next(new AppError('Los envíos de WhatsApp están apagados en este ambiente.', 503));
    const { kind, templateName, values, tenants } = await manualInput(req.body);
    if (req.body?.confirm !== true) return next(new AppError('Revisa la vista previa y confirma el envío.', 400));
    const recipients = await tenantRecipients(tenants);
    const results = [];
    for (const tenant of tenants) {
      const result = await sendTenantMessage({ tenant, kind, values, trigger: 'manual', actor: req.user, recipient: recipients.get(String(tenant._id)) });
      results.push({ tenantId: String(tenant._id), tenantName: tenant.name, status: result.sent ? 'sent' : 'not_sent', reason: result.reason });
    }
    const counts = { sent: results.filter((r) => r.status === 'sent').length, skipped: results.filter((r) => r.status !== 'sent').length };
    await audit(req, 'SEND', null, { templateName, values, tenantIds: tenants.map((t) => String(t._id)), ...counts });
    res.json({ success: true, data: { templateName, results, counts } });
  } catch (error) { next(error); }
};

const findTenant = async (id) => (mongoose.isValidObjectId(id) ? Tenant.findById(id) : null);

/** POST /tenants/:id/welcome: sends the welcome again (a new password link while the admin never entered). */
export const resendWelcome = async (req, res, next) => {
  try {
    const tenant = await findTenant(req.params.id);
    if (!tenant) return next(new AppError('Inmobiliaria no encontrada', 404));
    const admin = await User.findOne({ tenantId: tenant._id, role: 'tenant_admin' }).sort({ createdAt: 1 }).lean();
    const account = admin ? await UserAccount.findById(admin.accountId).lean() : null;
    const result = await sendWelcome(tenant, { account, passwordLink: Boolean(account && !account.lastLogin), manual: true, actor: req.user });
    await audit(req, 'WELCOME', tenant._id, { tenantName: tenant.name, result: result.sent ? 'sent' : 'not_sent', reason: result.reason });
    res.json({ success: true, data: result, message: result.sent ? 'Bienvenida enviada' : `La bienvenida no salió: ${result.reason}` });
  } catch (error) { next(error); }
};

/** PUT /tenants/:id/marketing { optIn }: turns Operix's news on or off for an inmobiliaria. */
export const setMarketingOptIn = async (req, res, next) => {
  try {
    if (typeof req.body?.optIn !== 'boolean') return next(new AppError('Indica si la inmobiliaria acepta recibir novedades.', 400));
    const tenant = await findTenant(req.params.id);
    if (!tenant) return next(new AppError('Inmobiliaria no encontrada', 404));
    const optIn = req.body.optIn;
    tenant.platformMessages = {
      ...(tenant.platformMessages?.toObject?.() || tenant.platformMessages || {}),
      marketingOptIn: optIn,
      ...(optIn ? { marketingOptInAt: new Date() } : { marketingOptOutAt: new Date(), marketingOptOutSource: 'superadmin' }),
    };
    await tenant.save();
    await audit(req, 'MARKETING', tenant._id, { tenantName: tenant.name, optIn });
    res.json({ success: true, data: { marketingOptIn: optIn } });
  } catch (error) { next(error); }
};

/** GET /history?tenantId=&kind=&status=: messages to inmobiliarias, newest first (90 days). */
export const getHistory = async (req, res, next) => {
  try {
    const filter = { tenantId: { $exists: true } };
    if (req.query.tenantId && mongoose.isValidObjectId(req.query.tenantId)) filter.tenantId = req.query.tenantId;
    if (req.query.kind && TENANT_TEMPLATES[req.query.kind]) filter.kind = String(req.query.kind);
    if (['sent', 'skipped', 'failed'].includes(req.query.status)) filter.status = req.query.status;
    const rows = await PlatformMessage.find(filter).sort({ createdAt: -1 }).limit(200)
      .select('tenantId templateName kind trigger status reason metaStatus to sentBy createdAt').lean();
    const tenants = await Tenant.find({ _id: { $in: [...new Set(rows.map((r) => String(r.tenantId)))] } }).select('name').lean();
    const nameOf = new Map(tenants.map((t) => [String(t._id), t.name]));
    res.json({ success: true, data: rows.map((r) => ({ ...r, tenantName: nameOf.get(String(r.tenantId)) || 'Inmobiliaria borrada' })) });
  } catch (error) { next(error); }
};
