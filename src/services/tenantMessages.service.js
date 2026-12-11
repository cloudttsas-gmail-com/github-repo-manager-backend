import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import PlatformMessage from '../models/PlatformMessage.js';
import PlatformConversation from '../models/PlatformConversation.js';
import PlatformChatMessage from '../models/PlatformChatMessage.js';
import PlatformMessagingSetting from '../models/PlatformMessagingSetting.js';
import { PLATFORM_TEMPLATES, STALE_CLAIM_MS, fillTemplateBody, maskPhone, sendPlatformTemplate } from './platformWhatsapp.service.js';
import { bogotaDay } from './statementSummary.service.js';
import { issuePasswordSetupToken, passwordSetupPath } from '../utils/passwordSetup.js';

/**
 * Messages from Operix to the inmobiliarias (Administración › Plataforma › Mensajes a inmobiliarias;
 * planes/2026-12-10-plantillas-operix-inmobiliarias.md, part 1). They go to the admin of the
 * inmobiliaria, always with Operix's sender number (sendPlatformTemplate), never with a project's.
 * Every attempt stays in PlatformMessage with its reason; nothing here throws to the caller's flow.
 */

export { fillTemplateBody };

/** Template of each message. */
export const TENANT_TEMPLATES = {
  welcome: 'plataforma_bienvenida',
  expiring: 'plataforma_suscripcion_por_vencer',
  expired: 'plataforma_suscripcion_vencida',
  suspended: 'plataforma_cuenta_suspendida',
  reactivated: 'plataforma_cuenta_reactivada',
  followup: 'plataforma_seguimiento',
  news: 'plataforma_novedades',
};
export const AUTOMATIC_KINDS = ['welcome', 'expiring', 'expired', 'suspended', 'reactivated'];
export const MANUAL_KINDS = ['followup', 'news'];
export const kindOfTemplate = (templateName) => Object.keys(TENANT_TEMPLATES).find((kind) => TENANT_TEMPLATES[kind] === templateName) || null;

export const PLAN_LABELS = { basic: 'Básico', premium: 'Premium', enterprise: 'Enterprise' };
const DAY_MS = 24 * 60 * 60 * 1000;
// The expired notice is still sent up to a week late (the API was down that day); older ends are never warned
const EXPIRED_WINDOW_DAYS = 7;
// The daily round sends from 9:00 in Bogotá, never at night
const ROUND_FROM_HOUR = 9;
const ROUND_INTERVAL_MS = 60 * 60 * 1000;

const SETTING_KEY = 'default';

/** The single settings document, created with its defaults the first time. */
export const loadMessagingSetting = async () => PlatformMessagingSetting.findOneAndUpdate(
  { key: SETTING_KEY },
  { $setOnInsert: { key: SETTING_KEY } },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

/** Checks the settings sent by the panel; throws a message for the first wrong field. */
export const validateMessagingSetting = (input = {}) => {
  const update = {};
  if (input.automatic !== undefined) {
    if (!input.automatic || typeof input.automatic !== 'object') throw new Error('Indica qué mensajes automáticos están activos.');
    for (const [kind, value] of Object.entries(input.automatic)) {
      if (!AUTOMATIC_KINDS.includes(kind)) throw new Error(`No hay un mensaje automático «${kind}».`);
      if (typeof value !== 'boolean') throw new Error('Cada mensaje automático se activa o se apaga (sí o no).');
      update[`automatic.${kind}`] = value;
    }
  }
  if (input.expiringDaysBefore !== undefined) {
    const days = Number(input.expiringDaysBefore);
    if (!Number.isInteger(days) || days < 1 || days > 60) throw new Error('El aviso de «por vencer» sale entre 1 y 60 días antes.');
    update.expiringDaysBefore = days;
  }
  return update;
};

/**
 * A WhatsApp number (+ and digits) from what was typed: Colombian mobiles get +57; other countries
 * need their code (11 to 15 digits, with or without +). Colombian landlines (57 + 60x) are not WhatsApp.
 */
export const whatsappNumber = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^573\d{9}$/.test(digits)) return `+${digits}`;
  if (/^3\d{9}$/.test(digits)) return `+57${digits}`;
  if (!digits.startsWith('57') && digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
};

const firstName = (fullName) => String(fullName || '').trim().split(/\s+/)[0] || '';

/** The first tenant_admin of each tenant, with its account (phone, name, last login). */
const firstAdmins = async (tenantIds) => {
  const memberships = await User.find({ tenantId: { $in: tenantIds }, role: 'tenant_admin' }).sort({ createdAt: 1 }).select('tenantId accountId').lean();
  const firstByTenant = new Map();
  memberships.forEach((m) => { if (!firstByTenant.has(String(m.tenantId))) firstByTenant.set(String(m.tenantId), m); });
  const accounts = await UserAccount.find({ _id: { $in: [...firstByTenant.values()].map((m) => m.accountId) } }).select('fullName phone lastLogin email').lean();
  const accountById = new Map(accounts.map((a) => [String(a._id), a]));
  return new Map([...firstByTenant.entries()].map(([tenantId, m]) => [tenantId, accountById.get(String(m.accountId)) || null]));
};

const recipientOf = (tenant, account) => {
  const name = firstName(account?.fullName) || tenant.name;
  const adminPhone = whatsappNumber(account?.phone);
  if (adminPhone) return { to: adminPhone, name, source: 'admin', account };
  const tenantPhone = whatsappNumber(tenant.phone);
  if (tenantPhone) return { to: tenantPhone, name, source: 'tenant', account };
  return {
    to: null, name, account,
    reason: 'Sin número de WhatsApp: el administrador no tiene celular en su cuenta y el teléfono de la inmobiliaria no es un celular.',
  };
};

/**
 * Who gets Operix's messages: the WhatsApp of the first tenant_admin's account or, without one, the
 * inmobiliaria's phone. { to: null, reason } when neither is a valid WhatsApp number.
 */
export const tenantRecipient = async (tenant) => {
  const admins = await firstAdmins([tenant._id]);
  return recipientOf(tenant, admins.get(String(tenant._id)));
};

/** Recipients of many tenants at once (the panel's list). */
export const tenantRecipients = async (tenants) => {
  const admins = await firstAdmins(tenants.map((t) => t._id));
  return new Map(tenants.map((t) => [String(t._id), recipientOf(t, admins.get(String(t._id)))]));
};

const notificationsOn = () => process.env.ENABLE_NOTIFICATIONS === 'true';

const actorMeta = (actor) => (actor ? { sentBy: { accountId: actor.accountId, name: actor.fullName } } : {});

/** A message that never reached sendPlatformTemplate, kept with its reason. */
const recordSkip = async ({ tenant, kind, trigger, actor, reason, to }) => {
  await PlatformMessage.create({
    to: to ? maskPhone(to) : undefined, templateName: TENANT_TEMPLATES[kind], status: 'skipped', reason, context: kind,
    tenantId: tenant._id, kind, trigger, ...actorMeta(actor),
  }).catch((error) => console.error('[TENANT MESSAGES] skip not recorded:', error.message));
  return { sent: false, reason };
};

/**
 * Sends one message to the admin of an inmobiliaria. `values` are the template's own values (topic,
 * news, link, plan, date); the name and the inmobiliaria are filled here. Returns { sent, reason }.
 */
export const sendTenantMessage = async ({ tenant, kind, values = {}, trigger = 'automatic', actor, dedupeKey, recipient: given }) => {
  try {
    const templateName = TENANT_TEMPLATES[kind];
    if (!notificationsOn()) return recordSkip({ tenant, kind, trigger, actor, reason: 'Los envíos de WhatsApp están apagados en este ambiente (ENABLE_NOTIFICATIONS).' });
    const recipient = given || await tenantRecipient(tenant);
    if (!recipient.to) return recordSkip({ tenant, kind, trigger, actor, reason: recipient.reason });
    if (kind === 'news' && !tenant.platformMessages?.marketingOptIn) {
      return recordSkip({ tenant, kind, trigger, actor, to: recipient.to, reason: 'La inmobiliaria no acepta recibir novedades de Operix.' });
    }
    const result = await sendPlatformTemplate({
      to: recipient.to, templateName, values: { ...values, name: recipient.name, agency: tenant.name },
      context: kind, dedupeKey, meta: { tenantId: tenant._id, kind, trigger, ...actorMeta(actor) },
    });
    if (result.duplicate) return { sent: false, duplicate: true, reason: result.error };
    return result.success ? { sent: true, to: maskPhone(recipient.to) } : { sent: false, reason: result.error, to: maskPhone(recipient.to) };
  } catch (error) {
    console.error(`[TENANT MESSAGES] ${kind} failed:`, error.message);
    return { sent: false, reason: error.message };
  }
};

/**
 * plataforma_bienvenida. With passwordLink the button opens a one-time link to create the password
 * (an account Operix created); otherwise it opens the login. `manual` (Reenviar bienvenida) ignores
 * the automatic switch.
 */
export const sendWelcome = async (tenant, { account, passwordLink = false, manual = false, actor } = {}) => {
  try {
    if (!manual) {
      const setting = await loadMessagingSetting();
      if (!setting.automatic?.welcome) return { sent: false, reason: 'La bienvenida automática está apagada en Mensajes a inmobiliarias.' };
    }
    const recipient = await tenantRecipient(tenant);
    let link = 'admin/login';
    // The password link only goes to the admin's own WhatsApp, never to the inmobiliaria's phone
    if (passwordLink && account?._id && recipient.source === 'admin' && notificationsOn()) {
      link = passwordSetupPath(await issuePasswordSetupToken(account._id));
    }
    return await sendTenantMessage({ tenant, kind: 'welcome', values: { link }, trigger: manual ? 'manual' : 'automatic', actor, recipient });
  } catch (error) {
    console.error('[TENANT MESSAGES] welcome failed:', error.message);
    return { sent: false, reason: error.message };
  }
};

/** plataforma_cuenta_suspendida or _reactivada when the status of an inmobiliaria changed. */
export const notifyStatusChange = async (tenant, from, to, actor) => {
  let kind = null;
  if (to === 'suspended' && from !== 'suspended') kind = 'suspended';
  if (from === 'suspended' && ['active', 'trial'].includes(to)) kind = 'reactivated';
  if (!kind) return null;
  try {
    const setting = await loadMessagingSetting();
    if (!setting.automatic?.[kind]) return { sent: false, reason: 'Ese mensaje automático está apagado en Mensajes a inmobiliarias.' };
    return await sendTenantMessage({ tenant, kind, trigger: 'automatic', actor });
  } catch (error) {
    console.error(`[TENANT MESSAGES] ${kind} failed:`, error.message);
    return { sent: false, reason: error.message };
  }
};

/**
 * subscriptionEnd comes from a date input and is stored as UTC midnight: its calendar day is the UTC
 * one (in Bogotá it would read as the day before).
 */
const utcDay = (date) => new Date(date).toISOString().slice(0, 10);

/** «15 de diciembre de 2026», the calendar day of a date stored as UTC midnight. */
export const longDate = (date) => new Date(date).toLocaleDateString('es-CO', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

/** Days from today in Bogotá to the calendar day of the subscription end (negative once it passed). */
const daysUntilEnd = (now, end) => Math.round((Date.parse(utcDay(end)) - Date.parse(bogotaDay(now))) / DAY_MS);

/**
 * The daily round of the subscription: plataforma_suscripcion_por_vencer when the end is 0 to N days
 * away, plataforma_suscripcion_vencida 1 to 7 days after it. Once per {tenant, template,
 * subscriptionEnd} (dedupeKey); a suspended inmobiliaria gets neither. It runs once per Bogotá day
 * from 9:00; `force` (tests) skips the hour and the day claim.
 */
export const runSubscriptionNotices = async (now = new Date(), { force = false } = {}) => {
  const results = { expiring: 0, expired: 0, skipped: 0 };
  if (!force) {
    const hour = Number(new Date(now).toLocaleString('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hour12: false }));
    if (hour < ROUND_FROM_HOUR) return results;
    const today = bogotaDay(now);
    await loadMessagingSetting();
    const claimed = await PlatformMessagingSetting.findOneAndUpdate({ key: SETTING_KEY, subscriptionRunDay: { $ne: today } }, { $set: { subscriptionRunDay: today } });
    if (!claimed) return results;
  }
  const setting = await loadMessagingSetting();
  const daysBefore = setting.expiringDaysBefore || 7;
  if (!setting.automatic?.expiring && !setting.automatic?.expired) return results;
  if (!notificationsOn()) return results;

  const tenants = await Tenant.find({
    status: { $ne: 'suspended' },
    subscriptionEnd: { $gte: new Date(now.getTime() - (EXPIRED_WINDOW_DAYS + 1) * DAY_MS), $lte: new Date(now.getTime() + (daysBefore + 1) * DAY_MS) },
  });
  const recipients = await tenantRecipients(tenants);
  for (const tenant of tenants) {
    const daysLeft = daysUntilEnd(now, tenant.subscriptionEnd);
    let kind = null;
    if (daysLeft >= 0 && daysLeft <= daysBefore && setting.automatic?.expiring) kind = 'expiring';
    if (daysLeft <= -1 && daysLeft >= -EXPIRED_WINDOW_DAYS && setting.automatic?.expired) kind = 'expired';
    if (!kind) continue;
    const dedupeKey = `${tenant._id}:${TENANT_TEMPLATES[kind]}:${utcDay(tenant.subscriptionEnd)}`;
    // Already claimed, unless the claim was left «sending» for hours (sendPlatformTemplate frees it)
    const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
    if (await PlatformMessage.exists({ dedupeKey, $or: [{ status: { $ne: 'sending' } }, { createdAt: { $gte: staleBefore } }] })) continue;
    const result = await sendTenantMessage({
      tenant, kind, trigger: 'automatic', dedupeKey, recipient: recipients.get(String(tenant._id)),
      values: { date: longDate(tenant.subscriptionEnd) },
    });
    if (result.sent) results[kind] += 1;
    else results.skipped += 1;
  }
  return results;
};

let timer = null;
/** Starts the daily round (checked every hour). Never in tests. */
export const startTenantMessagesWorker = () => {
  if (process.env.NODE_ENV === 'test' || timer) return null;
  const tick = () => runSubscriptionNotices().catch((error) => console.error('[TENANT MESSAGES] round failed:', error.message));
  tick();
  timer = setInterval(tick, ROUND_INTERVAL_MS);
  timer.unref?.();
  return timer;
};

const OPT_OUT = /^\s*(no|no gracias|no más|no mas|baja|stop)[\s.!]*$/i;

/** True when the last template Operix's numbers sent to this WhatsApp was the news. */
const lastTemplateWasNews = async (waId) => {
  const conversations = await PlatformConversation.find({ waId }).select('_id').lean();
  if (!conversations.length) return false;
  const last = await PlatformChatMessage.findOne({
    conversationId: { $in: conversations.map((c) => c._id) }, direction: 'outbound', type: 'template', status: { $ne: 'failed' },
  }).sort({ createdAt: -1, _id: -1 }).select('templateName').lean();
  return last?.templateName === TENANT_TEMPLATES.news;
};

/**
 * A reply to Operix's number: «NO» (or «baja», «stop») turns off the news for the inmobiliarias whose
 * admin or inmobiliaria phone sent it, only when it answers the news (the last template to that
 * number was plataforma_novedades): a «no» to a follow-up is a conversation. Returns how many changed.
 */
export const applyMarketingOptOut = async ({ from, text }) => {
  if (!OPT_OUT.test(String(text || ''))) return 0;
  const digits = String(from || '').replace(/\D/g, '');
  const last10 = digits.slice(-10);
  if (last10.length < 10) return 0;
  if (!(await lastTemplateWasNews(digits))) return 0;
  const pattern = new RegExp(`${last10.split('').join('\\D*')}$`);
  const accounts = await UserAccount.find({ phone: { $regex: pattern } }).select('_id').lean();
  const memberships = await User.find({ accountId: { $in: accounts.map((a) => a._id) }, role: 'tenant_admin' }).select('tenantId').lean();
  const result = await Tenant.updateMany(
    { 'platformMessages.marketingOptIn': true, $or: [{ _id: { $in: memberships.map((m) => m.tenantId) } }, { phone: { $regex: pattern } }] },
    { $set: { 'platformMessages.marketingOptIn': false, 'platformMessages.marketingOptOutAt': new Date(), 'platformMessages.marketingOptOutSource': 'reply' } },
  );
  return result.modifiedCount || 0;
};

/** The template list the panel shows: each Operix message with its kind, trigger, fields and button. */
export const tenantTemplateList = (setting) => Object.entries(TENANT_TEMPLATES).map(([kind, name]) => {
  const definition = PLATFORM_TEMPLATES[name];
  return {
    name, kind, category: definition.category, trigger: definition.trigger, body: definition.body,
    fields: definition.fields.map(({ key, label, sample, manual, max }) => ({ key, label, sample, manual: Boolean(manual), max })),
    button: definition.button || null,
    automatic: AUTOMATIC_KINDS.includes(kind),
    manual: MANUAL_KINDS.includes(kind),
    enabled: AUTOMATIC_KINDS.includes(kind) ? Boolean(setting?.automatic?.[kind]) : undefined,
  };
});
