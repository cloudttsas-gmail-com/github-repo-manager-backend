import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import PlatformMessage from '../models/PlatformMessage.js';
import PlatformConversation from '../models/PlatformConversation.js';
import PlatformChatMessage from '../models/PlatformChatMessage.js';
import PlatformMessagingSetting from '../models/PlatformMessagingSetting.js';
import { PLATFORM_TEMPLATES, STALE_CLAIM_MS, fillTemplateBody, maskPhone, sendPlatformTemplate } from './platformWhatsapp.service.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { bogotaDay } from './statementSummary.service.js';
import { issuePasswordSetupToken, passwordSetupPath } from '../utils/passwordSetup.js';
import { newsUnsubscribeUrl } from '../utils/newsUnsubscribe.js';
import { emailAddress, maskEmail, sendPlatformEmail } from './platformEmail.service.js';

/**
 * Messages from Operix to the inmobiliarias (Administración › Plataforma › Mensajes a inmobiliarias;
 * planes/2026-12-10-plantillas-operix-inmobiliarias.md, part 1). They go to the admin of the
 * inmobiliaria on two independent channels: WhatsApp, always with Operix's sender number
 * (sendPlatformTemplate), never with a project's; and email, with the server's sender
 * (sendPlatformEmail). A channel failing never stops the other. Every attempt stays in
 * PlatformMessage with its channel and reason; nothing here throws to the caller's flow.
 * A residential complex reads its own text by email (platformEmail.service.js) and gets by WhatsApp only
 * the automatic messages whose approved template fits it (COMPLEX_WHATSAPP_KINDS).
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
// The other approved templates talk about properties and buyers: a complex gets those only by email
export const COMPLEX_WHATSAPP_KINDS = ['expired', 'suspended', 'reactivated'];
export const MANUAL_KINDS = ['followup', 'news'];
export const CHANNELS = ['whatsapp', 'email'];
export const CHANNEL_LABELS = { whatsapp: 'WhatsApp', email: 'Correo' };
export const kindOfTemplate = (templateName) => Object.keys(TENANT_TEMPLATES).find((kind) => TENANT_TEMPLATES[kind] === templateName) || null;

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
  if (input.channels !== undefined) {
    if (!input.channels || typeof input.channels !== 'object') throw new Error('Indica los canales de cada mensaje.');
    for (const [kind, channels] of Object.entries(input.channels)) {
      if (!TENANT_TEMPLATES[kind]) throw new Error(`No hay un mensaje «${kind}».`);
      if (!channels || typeof channels !== 'object') throw new Error('Indica los canales de cada mensaje.');
      for (const [channel, value] of Object.entries(channels)) {
        if (!CHANNELS.includes(channel)) throw new Error(`No hay un canal «${channel}».`);
        if (typeof value !== 'boolean') throw new Error('Cada canal se activa o se apaga (sí o no).');
        update[`channels.${kind}.${channel}`] = value;
      }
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

/** The first tenant_admin of each tenant, with its account (phone, email, name, last login). */
const firstAdmins = async (tenantIds) => {
  const memberships = await User.find({ tenantId: { $in: tenantIds }, role: 'tenant_admin' }).sort({ createdAt: 1 }).select('tenantId accountId').lean();
  const firstByTenant = new Map();
  memberships.forEach((m) => { if (!firstByTenant.has(String(m.tenantId))) firstByTenant.set(String(m.tenantId), m); });
  const accounts = await UserAccount.find({ _id: { $in: [...firstByTenant.values()].map((m) => m.accountId) } }).select('fullName phone lastLogin email').lean();
  const accountById = new Map(accounts.map((a) => [String(a._id), a]));
  return new Map([...firstByTenant.entries()].map(([tenantId, m]) => [tenantId, accountById.get(String(m.accountId)) || null]));
};

const emailRecipientOf = (tenant, account) => {
  const adminEmail = emailAddress(account?.email);
  if (adminEmail) return { to: adminEmail, source: 'admin' };
  const tenantEmail = emailAddress(tenant.email);
  if (tenantEmail) return { to: tenantEmail, source: 'tenant' };
  return { to: null, reason: 'Sin correo: el administrador no tiene correo en su cuenta y la inmobiliaria no tiene correo.' };
};

const recipientOf = (tenant, account) => {
  const name = firstName(account?.fullName) || tenant.name;
  const email = emailRecipientOf(tenant, account);
  const adminPhone = whatsappNumber(account?.phone);
  if (adminPhone) return { to: adminPhone, name, source: 'admin', account, email };
  const tenantPhone = whatsappNumber(tenant.phone);
  if (tenantPhone) return { to: tenantPhone, name, source: 'tenant', account, email };
  return {
    to: null, name, account, email,
    reason: 'Sin número de WhatsApp: el administrador no tiene celular en su cuenta y el teléfono de la inmobiliaria no es un celular.',
  };
};

/**
 * Who gets Operix's messages. WhatsApp: the phone of the first tenant_admin's account or, without
 * one, the inmobiliaria's phone ({ to: null, reason } when neither is valid). `email`: that
 * account's email or, without one, the inmobiliaria's email.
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

/** The channels a message goes on: the ones asked for, else the settings (both when unset). */
export const channelsOf = (setting, kind, asked) => {
  const fromSetting = setting?.channels?.[kind] || {};
  return Object.fromEntries(CHANNELS.map((channel) => [channel, asked ? Boolean(asked[channel]) : fromSetting[channel] !== false]));
};

const onlyByEmail = (tenant, kind) => businessTypeOf(tenant) === 'residential_complex'
  && AUTOMATIC_KINDS.includes(kind) && !COMPLEX_WHATSAPP_KINDS.includes(kind);

/** The same for one business: some automatic messages reach a residential complex only by email. */
const tenantChannels = (tenant, setting, kind, asked) => {
  const channels = channelsOf(setting, kind, asked);
  if (onlyByEmail(tenant, kind)) channels.whatsapp = false;
  return channels;
};

/** A message that never reached a sender, kept with its channel and reason. */
const recordSkip = async ({ tenant, kind, trigger, actor, reason, to, channel }) => {
  await PlatformMessage.create({
    channel, to: to ? (channel === 'email' ? maskEmail(to) : maskPhone(to)) : undefined,
    templateName: TENANT_TEMPLATES[kind], status: 'skipped', reason, context: kind,
    tenantId: tenant._id, kind, trigger, ...actorMeta(actor),
  }).catch((error) => console.error('[TENANT MESSAGES] skip not recorded:', error.message));
  return { sent: false, reason };
};

/** A claim of this key that still counts (sent, failed for good, or «sending» for less than STALE_CLAIM_MS). */
const alreadyClaimed = (dedupeKey) => PlatformMessage.exists({
  dedupeKey, $or: [{ status: { $ne: 'sending' } }, { createdAt: { $gte: new Date(Date.now() - STALE_CLAIM_MS) } }],
});

/** Why a channel cannot take this message (no address, no news opt-in, the welcome only to the admin's own). */
const channelBlock = (kind, tenant, recipient, channel) => {
  const target = channel === 'email' ? recipient.email : recipient;
  if (!target?.to) return { reason: target?.reason || 'Sin destinatario.' };
  if (kind === 'news' && !tenant.platformMessages?.marketingOptIn) return { reason: 'La inmobiliaria no acepta recibir novedades de Operix.', to: target.to };
  // The welcome shows the login email: only to the admin's own WhatsApp or email, never the inmobiliaria's
  if (kind === 'welcome' && target.source !== 'admin') {
    return {
      reason: channel === 'email'
        ? 'La bienvenida lleva el correo para entrar: solo se envía al correo del administrador, y la inmobiliaria no tiene administrador con correo.'
        : 'La bienvenida lleva el correo para entrar: solo se envía al WhatsApp del administrador, y el administrador no tiene celular en su cuenta (no se envía al teléfono de la inmobiliaria).',
      to: target.to,
    };
  }
  return null;
};

/** Whether a channel can take the message, for the preview: { canSend, to (masked), reason }. */
export const channelPreview = (kind, tenant, recipient, channel) => {
  const block = channelBlock(kind, tenant, recipient, channel);
  const to = channel === 'email' ? recipient.email?.to : recipient.to;
  const masked = to ? (channel === 'email' ? maskEmail(to) : maskPhone(to)) : null;
  return block ? { canSend: false, to: masked, reason: block.reason } : { canSend: true, to: masked };
};

const sendOnChannel = async ({ channel, tenant, kind, values, trigger, actor, dedupeKey, recipient }) => {
  const templateName = TENANT_TEMPLATES[kind];
  if (!notificationsOn()) {
    return recordSkip({ tenant, kind, trigger, actor, channel, reason: 'Los envíos están apagados en este ambiente (ENABLE_NOTIFICATIONS).' });
  }
  const key = dedupeKey ? `${dedupeKey}:${channel}` : undefined;
  if (key && await alreadyClaimed(key)) return { sent: false, duplicate: true, reason: 'Ya se envió.' };
  const block = channelBlock(kind, tenant, recipient, channel);
  if (block) return recordSkip({ tenant, kind, trigger, actor, channel, to: block.to, reason: block.reason });
  const meta = { tenantId: tenant._id, kind, trigger, ...actorMeta(actor) };
  const allValues = { ...values, name: recipient.name, agency: tenant.name };
  if (channel === 'email') {
    const to = recipient.email.to;
    const result = await sendPlatformEmail({
      to, templateName, values: allValues, context: kind, dedupeKey: key, meta,
      unsubscribeUrl: kind === 'news' ? newsUnsubscribeUrl(tenant._id) : undefined, businessType: businessTypeOf(tenant),
    });
    if (result.duplicate) return { sent: false, duplicate: true, reason: result.error };
    return result.success ? { sent: true, to: maskEmail(to) } : { sent: false, reason: result.error, to: maskEmail(to) };
  }
  const result = await sendPlatformTemplate({ to: recipient.to, templateName, values: allValues, context: kind, dedupeKey: key, meta });
  if (result.duplicate) return { sent: false, duplicate: true, reason: result.error };
  return result.success ? { sent: true, to: maskPhone(recipient.to) } : { sent: false, reason: result.error, to: maskPhone(recipient.to) };
};

/** One line with why each channel did not go out (the panel and the create screen show it). */
const failureLine = (channels) => Object.entries(channels)
  .filter(([, r]) => !r.sent && !r.duplicate && r.reason)
  .map(([channel, r]) => `${CHANNEL_LABELS[channel]}: ${r.reason}`)
  .join(' · ');

/**
 * Sends one message to the admin of an inmobiliaria on its channels. `values` are the template's own
 * values (topic, news, link, date, email); the name and the inmobiliaria are filled here. Each channel
 * goes on its own (a WhatsApp failure never stops the email, and the reverse); with `dedupeKey` each
 * one is claimed as `<dedupeKey>:<channel>`. Returns { sent (any channel), reason, channels: { whatsapp, email } }.
 */
export const sendTenantMessage = async ({ tenant, kind, values = {}, trigger = 'automatic', actor, dedupeKey, recipient: given, channels: asked, setting: givenSetting }) => {
  try {
    const setting = givenSetting || (asked ? null : await loadMessagingSetting());
    const channels = tenantChannels(tenant, setting, kind, asked);
    const recipient = given || await tenantRecipient(tenant);
    const results = {};
    for (const channel of CHANNELS.filter((c) => channels[c])) {
      try {
        results[channel] = await sendOnChannel({ channel, tenant, kind, values, trigger, actor, dedupeKey, recipient });
      } catch (error) {
        console.error(`[TENANT MESSAGES] ${kind} by ${channel} failed:`, error.message);
        results[channel] = { sent: false, reason: error.message };
      }
    }
    if (!Object.keys(results).length) {
      return { sent: false, reason: onlyByEmail(tenant, kind) ? 'A un conjunto ese mensaje solo le llega por correo, y ese canal está apagado.' : 'Ese mensaje no tiene canales activos (WhatsApp ni correo).', channels: {} };
    }
    const sent = Object.values(results).some((r) => r.sent);
    const duplicate = Object.values(results).every((r) => r.duplicate);
    return { sent, duplicate: duplicate || undefined, reason: failureLine(results) || undefined, channels: results };
  } catch (error) {
    console.error(`[TENANT MESSAGES] ${kind} failed:`, error.message);
    return { sent: false, reason: error.message, channels: {} };
  }
};

/**
 * plataforma_bienvenida, by WhatsApp and email: the login email and a button. With
 * passwordLink the button opens a one-time link to create the password (an account Operix created);
 * otherwise the login. Only to the admin's own WhatsApp and email (channelBlock): it shows the login
 * email. `manual` (Reenviar bienvenida) ignores the automatic switch.
 */
export const sendWelcome = async (tenant, { account, passwordLink = false, manual = false, actor } = {}) => {
  try {
    const setting = await loadMessagingSetting();
    if (!manual && !setting.automatic?.welcome) return { sent: false, reason: 'La bienvenida automática está apagada en Mensajes a inmobiliarias.', channels: {} };
    const recipient = await tenantRecipient(tenant);
    const channels = tenantChannels(tenant, setting, 'welcome');
    const ownChannel = (channels.whatsapp && recipient.source === 'admin') || (channels.email && recipient.email?.source === 'admin');
    let link = 'admin/login';
    // One link for both channels (a new one replaces the previous): only when it goes to the admin's own
    if (passwordLink && account?._id && ownChannel && notificationsOn()) {
      link = passwordSetupPath(await issuePasswordSetupToken(account._id));
    }
    const loginEmail = recipient.account?.email || account?.email;
    return await sendTenantMessage({
      tenant, kind: 'welcome', values: { link, email: loginEmail }, trigger: manual ? 'manual' : 'automatic', actor, recipient, setting,
    });
  } catch (error) {
    console.error('[TENANT MESSAGES] welcome failed:', error.message);
    return { sent: false, reason: error.message, channels: {} };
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
    if (!setting.automatic?.[kind]) return { sent: false, reason: 'Ese mensaje automático está apagado en Mensajes a inmobiliarias.', channels: {} };
    return await sendTenantMessage({ tenant, kind, trigger: 'automatic', actor, setting });
  } catch (error) {
    console.error(`[TENANT MESSAGES] ${kind} failed:`, error.message);
    return { sent: false, reason: error.message, channels: {} };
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
    // Once per channel: <tenant>:<template>:<end day>:<channel> (sendTenantMessage adds the channel)
    const dedupeKey = `${tenant._id}:${TENANT_TEMPLATES[kind]}:${utcDay(tenant.subscriptionEnd)}`;
    const result = await sendTenantMessage({
      tenant, kind, trigger: 'automatic', dedupeKey, recipient: recipients.get(String(tenant._id)), setting,
      values: { date: longDate(tenant.subscriptionEnd) },
    });
    if (result.duplicate) continue;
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
    channels: channelsOf(setting, kind),
  };
});
