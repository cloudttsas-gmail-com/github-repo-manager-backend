import mongoose from 'mongoose';
import { whatsappService } from '../services/whatsapp.service.js';
import CampaignRecipient from '../models/CampaignRecipient.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import {
  companyWhatsAppAccount, ensureDefaultTemplates, buildCompanyTemplate, buildTemplateEdit, buildRestoreEdit, templateFieldsFor,
  prepareHeaderSample, DOCUMENT_SOURCES, projectSamples,
} from '../services/whatsappTemplates.service.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Client from '../models/Client.js';
import User from '../models/User.js';
import Company from '../models/Company.js';
import TemplateMedia from '../models/TemplateMedia.js';
import { actorOf, assertEditAllowed, ensureBaseline, findVersion, listVersions, recordVersion } from '../services/templateHistory.service.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { uploadToR2, deleteFromR2 } from '../utils/storage.js';
import AppError from '../utils/AppError.js';
import { GRAPH_API_VERSION } from '../config/meta.js';
import { connectMetaNumber, verifyManualNumber } from '../services/metaNumbers.service.js';
import { accountForPlatformPhone, assertNumberIsFree, isPlatformPhoneNumberId } from '../services/platformWhatsapp.service.js';
import { recordPlatformEcho, recordPlatformInbound, recordPlatformReaction, recordPlatformStatus, renamePlatformUserId, setPlatformMedia } from '../services/platformInbox.service.js';
import { messageLabel, parseWhatsappMessage, renderTemplateMessage, templateSendParts, withQuotedReplies } from '../utils/whatsappMessage.js';
import { storeWhatsappMedia } from '../services/whatsappMedia.service.js';
import { changedUserId, inboundSender, isBsuid } from '../utils/whatsappIds.js';
import { applyMarketingOptOut } from '../services/tenantMessages.service.js';
import crypto from 'crypto';
import { listNoticeSwitches, setNoticeEnabled } from '../services/noticeSwitches.service.js';
import { assertHeldConfirmed } from '../services/importReviewChecks.service.js';
import { heldCounts, heldNoticeScope, listHeldNotices, sendHeldNotices } from '../services/noticeManual.service.js';
import { CLIENT_NOTICES, exclusionOptions, setAutoExclusion, setClientExclusion } from '../services/clientNoticeExclusions.service.js';
import { listNoticeRecipients, sellerRecipientClientIds } from '../services/noticeRecipients.service.js';
import { sendNoticeBatch } from '../services/noticeBatch.service.js';
import { SELLER_ROLES } from '../services/collectionActions.service.js';
import AuditLog from '../models/AuditLog.js';
import { logAudit } from '../utils/auditLogger.js';
import { assertPlatformSecretsKey, encryptSecret } from '../utils/secretBox.js';
import { actorOf as fullActorOf, authorIdOf } from '../utils/actor.js';
import { errorForLog } from '../utils/logPrivacy.js';

/**
 * The active project (`?companyId=`, checked by companyMiddleware) owns the WhatsApp number:
 * a tenant with several projects has one number per project.
 */
const activeCompany = (req) => Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId });

// Each project sends and keeps its templates in its own WhatsApp account, never in Operix's
const NOT_CONNECTED = 'Conecta el número de WhatsApp del proyecto en Configuración › WhatsApp e integraciones.';
const accountOf = async (req) => companyWhatsAppAccount(await activeCompany(req));

/**
 * Meta Webhook Verification
 * Answers the challenge as plain text when the verify token matches. Never logs the tokens.
 */
export const verifyWebhook = (req, res) => {
  // Read the raw query string: express-mongo-sanitize drops keys with dots, like hub.mode, from req.query.
  const params = new URLSearchParams(req.originalUrl.split('?')[1] || '');
  const mode = params.get('hub.mode') || params.get('hub_mode');
  const token = params.get('hub.verify_token') || params.get('hub_verify_token');
  const challenge = params.get('hub.challenge') || params.get('hub_challenge');

  if (!mode || !token) {
    return res.status(400).send('Verification failed');
  }
  if (mode === 'subscribe' && isSameSecret(token, process.env.WHATSAPP_VERIFY_TOKEN)) {
    console.log('[WHATSAPP WEBHOOK] verified');
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }
  // Lengths only, never the values: tells a missing or mistyped variable apart from a wrong token.
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  console.warn(`[WHATSAPP WEBHOOK] verification failed: WHATSAPP_VERIFY_TOKEN ${expected ? `set (${expected.length} chars)` : 'NOT set'}, received ${String(token).length} chars, mode ${mode}`);
  return res.sendStatus(403);
};

/** Constant-time comparison; false when either value is missing. */
const isSameSecret = (received, expected) => {
  if (!received || !expected) return false;
  const a = Buffer.from(String(received));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * True when X-Hub-Signature-256 is the HMAC-SHA256 of the raw body with the app secret.
 * Exported for tests.
 */
export const hasValidSignature = (req) => {
  const secret = process.env.META_APP_SECRET;
  const header = req.get('x-hub-signature-256') || '';
  if (!secret || !req.rawBody || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  return isSameSecret(header, expected);
};

/**
 * Meta Webhook events (messages and statuses).
 * Rejects unsigned calls, answers 200 right away and processes the event afterwards.
 */
export const handleWebhook = async (req, res) => {
  if (!hasValidSignature(req)) {
    console.warn('[WHATSAPP WEBHOOK] rejected: missing or invalid signature');
    return res.sendStatus(401);
  }
  if (!req.body?.object) {
    return res.sendStatus(404);
  }

  res.status(200).send('EVENT_RECEIVED');
  processWebhookEvent(req.body).catch((error) => {
    console.error('[WHATSAPP WEBHOOK] processing error:', errorForLog(error));
  });
};

// Meta may group several events in one call: every entry and change is processed
const processWebhookEvent = async (body) => {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change?.value) await processWebhookChange(change.value);
    }
  }
};

const processWebhookChange = async (value) => {
  // Meta may group several messages of one buyer in a change («hola» and then «BAJA»): each one counts
  for (const messageData of value.messages || []) {
    await processInboundMessage(value, messageData);
  }

  // What the business wrote from the WhatsApp Business app on the phone (coexistence, field smb_message_echoes)
  for (const echo of value.message_echoes || []) {
    await processEchoMessage(value, echo);
  }

  // Status updates (sent, delivered, read, failed)
  for (const status of value.statuses || []) {
    await recordChatStatus(status);
    await recordCampaignStatus(status);
    await recordPlatformStatus(status);
    console.log(describeWebhookStatus(status));
  }
};

/** The log line of a Meta status; a failure carries Meta's code and reason (never the buyer's number). */
export const describeWebhookStatus = (status = {}) => {
  const line = `[WHATSAPP WEBHOOK] status ${status.status}`;
  if (status.status !== 'failed') return line;
  const error = status.errors?.[0];
  if (!error) return `${line} ${status.id}: Meta did not say why`;
  const reason = [error.title || error.message, error.error_data?.details]
    .filter(Boolean)
    .map((part) => String(part).replace(/\.$/, ''))
    .join('. ');
  return `${line} ${status.id}: (#${error.code}) ${reason}.`;
};

// A chat message never steps back (a late «delivered» after «read»)
const CHAT_STATUS_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
const recordChatStatus = async (status) => {
  const rank = CHAT_STATUS_RANK[status?.status];
  if (!status?.id || !rank) return;
  const earlier = Object.keys(CHAT_STATUS_RANK).filter((s) => CHAT_STATUS_RANK[s] < rank);
  const error = status.status === 'failed' ? (status.errors?.[0]?.title || status.errors?.[0]?.message || 'Meta no entregó el mensaje') : undefined;
  await Message.updateOne(
    { waId: status.id, status: { $in: [null, ...earlier] } },
    { $set: { status: status.status, ...(error ? { error: String(error).slice(0, 300) } : {}) } },
  );
};

/** What a chat list shows of a message: «📷 Foto: comprobante», the text, the pressed button… */
const previewOf = (parsed) => {
  if (parsed.media) {
    const label = messageLabel(parsed.type, parsed.media);
    return parsed.media.caption ? `${label}: ${parsed.media.caption}` : label;
  }
  return parsed.body || '';
};

/** The parts kept on a chat message (everything but type, body and the reaction). */
const NOT_PARTS = new Set(['type', 'body', 'reaction', 'templateName', 'templateLanguage']);
const partsOf = (parsed) => Object.fromEntries(Object.entries(parsed).filter(([k, v]) => !NOT_PARTS.has(k) && v !== undefined));

/** A reaction to a project chat message: shown on that message; an empty emoji removes it. */
const recordChatReaction = async ({ messageId, emoji, by }) => {
  if (!messageId) return false;
  const message = await Message.findOne({ waId: messageId });
  if (!message) return false;
  const others = (message.reactions || []).filter((r) => r.by !== by);
  message.reactions = emoji ? [...others, { emoji, by, at: new Date() }] : others;
  await message.save();
  return true;
};

/** Copies the file of a project chat message to R2 (after the message is saved: the chat never waits). */
const storeChatMedia = async (company, message) => {
  if (!message?.media || message.media.url) return;
  const stored = await storeWhatsappMedia(companyWhatsAppAccount(company), message.media);
  const set = Object.fromEntries(Object.entries(stored).map(([k, v]) => [`media.${k}`, v]));
  await Message.updateOne({ _id: message._id }, { $set: set }).catch((error) => console.error('[WHATSAPP WEBHOOK] media not saved:', errorForLog(error)));
};

const processInboundMessage = async (value, messageData) => {
  const phoneId = value.metadata?.phone_number_id;
  // A person's BSUID changed (new phone, or Meta rotated it): their chats keep it up to date
  const changed = changedUserId(messageData);
  if (changed) {
    await Conversation.updateMany({ waId: changed.previous }, { $set: { waId: changed.next } });
    await Conversation.updateMany({ userId: changed.previous }, { $set: { userId: changed.next } });
    await renamePlatformUserId(changed.previous, changed.next);
    console.log('[WHATSAPP WEBHOOK] contact BSUID updated');
    return;
  }

  const parsed = parseWhatsappMessage(messageData);
  // A reaction belongs to the message it reacts to, not to a new bubble
  if (parsed.type === 'reaction') {
    const found = await recordPlatformReaction({ ...parsed.reaction, by: 'contact' }) || await recordChatReaction({ ...parsed.reaction, by: 'contact' });
    console.log(`[WHATSAPP WEBHOOK] reaction ${found ? 'stored' : 'to an unknown message'}`);
    return;
  }

  // The phone when Meta shares it ("573001234567") and the BSUID ("CO.1349…") of a user with a username
  const { phone, userId, profileName } = inboundSender(value, messageData);
  if (!phone && !userId) {
    // No content: the payload is personal data
    console.warn(`[WHATSAPP WEBHOOK] ${messageData.type || 'unknown'} message without sender (no phone, no BSUID) to phone_number_id ${phoneId || 'missing'}`);
    return;
  }
  const text = parsed.body;
  const preview = previewOf(parsed);

  // Find company by phone ID
  const company = await Company.findOne({ 'integrations.whatsappPhoneId': phoneId });
  // Operix's own numbers have no project: their chats go to the superadmin inbox
  if (!company && await isPlatformPhoneNumberId(phoneId)) {
    const stored = await recordPlatformInbound({
      phoneNumberId: phoneId, from: phone, userId, profileName,
      waMessageId: messageData.id, type: parsed.type, text, preview, parts: partsOf(parsed),
    });
    // «NO» to Operix's news (plataforma_novedades) turns them off for that inmobiliaria (found by its phone)
    if (phone && parsed.type === 'text') {
      await applyMarketingOptOut({ from: phone, text })
        .catch((error) => console.error('[WHATSAPP WEBHOOK] opt-out not applied:', errorForLog(error)));
    }
    console.log(`[WHATSAPP WEBHOOK] ${messageData.type} message to an Operix number stored in its inbox${phone ? '' : ' (sender by BSUID)'}`);
    if (stored?.media && !stored.media.url) {
      await setPlatformMedia(stored._id, await storeWhatsappMedia(await accountForPlatformPhone(phoneId), stored.media));
    }
    return;
  }
  if (!company) {
    console.warn('[WHATSAPP WEBHOOK] message for an unknown phone number ID');
    return;
  }
  const tenantId = company.tenantId;
  const scope = { tenantId: String(tenantId), companyId: company._id };

  // Match the client by the last 10 digits, whatever separators the stored number has
  let client = phone
    ? await Client.findOne({ tenantId, companyId: company._id, phone: { $regex: phoneDigitsPattern(phone) } })
    : null;
  // A number that is not a buyer only has a chat if the team wrote to it first: its replies go there
  let conv = client
    ? await Conversation.findOne({ clientId: client._id })
    : phone ? await Conversation.findOne({ ...scope, waId: phone }) : null;
  // Without the phone, the chat where that BSUID wrote before (with its buyer, if it had one)
  if (!conv && userId) {
    conv = await Conversation.findOne({ ...scope, userId });
    if (conv?.clientId && !client) client = await Client.findOne({ _id: conv.clientId, tenantId });
  }
  if (!conv) {
    // A number that is not a buyer gets its own chat too, so the team sees who wrote
    const key = phone || userId;
    try {
      conv = await Conversation.create({
        ...scope,
        ...(client ? { clientId: client._id } : {}),
        waId: key,
        ...(userId ? { userId } : {}),
        lastMessage: preview,
        unreadCount: 1,
      });
    } catch (error) {
      // One chat per number in the inmobiliaria: it may already exist (another project, or a race)
      if (error?.code !== 11000) throw error;
      conv = await Conversation.findOne({ tenantId: String(tenantId), waId: key });
      if (!conv) throw error;
      conv.lastMessage = preview;
      conv.unreadCount += 1;
      if (userId && !conv.userId) conv.userId = userId;
      await conv.save();
    }
  } else {
    conv.lastMessage = preview;
    conv.unreadCount += 1;
    conv.updatedAt = new Date();
    // Kept so a later message with the BSUID alone finds this chat
    if (userId && conv.userId !== userId) conv.userId = userId;
    await conv.save();
  }

  // Meta repeats events: the same message is kept once
  if (messageData.id && await Message.exists({ waId: messageData.id })) return;
  const saved = await Message.create({
    ...partsOf(parsed),
    conversationId: conv._id,
    tenantId: String(tenantId),
    waId: messageData.id,
    direction: 'inbound',
    type: parsed.type,
    body: text || preview || '—',
    status: 'received',
  });
  console.log(`[WHATSAPP WEBHOOK] inbound ${messageData.type} message stored${phone ? '' : ' (sender by BSUID)'}`);
  const clientPhone = phone || client?.phone || client?.whatsapp;
  if (client && clientPhone) {
    await recordCampaignReply({ tenantId, companyId: company._id, phonePattern: phoneDigitsPattern(clientPhone) }, parsed.type === 'text' || parsed.interactive ? text : '');
  }
  await storeChatMedia(company, saved);
};

/**
 * An echo: a message the business sent from the WhatsApp Business app (coexistence). It goes to the
 * chat of that contact as outbound so the team sees the whole conversation; it opens no chat in a
 * project (the team decides who it writes to there) and changes no unread count.
 */
const processEchoMessage = async (value, echo) => {
  const phoneId = value.metadata?.phone_number_id;
  const parsed = parseWhatsappMessage(echo);
  if (parsed.type === 'reaction') {
    await recordPlatformReaction({ ...parsed.reaction, by: 'business' }) || await recordChatReaction({ ...parsed.reaction, by: 'business' });
    return;
  }
  const to = echo.to;
  const toUserId = echo.to_user_id;
  const preview = previewOf(parsed);
  const company = await Company.findOne({ 'integrations.whatsappPhoneId': phoneId });
  if (!company && await isPlatformPhoneNumberId(phoneId)) {
    const stored = await recordPlatformEcho({
      phoneNumberId: phoneId, to, toUserId, waMessageId: echo.id, type: parsed.type, text: parsed.body, preview,
      parts: { ...partsOf(parsed), ...(parsed.templateName ? { templateName: parsed.templateName, templateLanguage: parsed.templateLanguage } : {}) },
    });
    if (stored?.media && !stored.media.url) {
      await setPlatformMedia(stored._id, await storeWhatsappMedia(await accountForPlatformPhone(phoneId), stored.media));
    }
    console.log(`[WHATSAPP WEBHOOK] ${echo.type} echo from the WhatsApp Business app ${stored ? 'stored' : 'skipped'}`);
    return;
  }
  if (!company) return;
  const phone = to && !isBsuid(to) ? whatsappService.formatPhoneNumber(to) : null;
  const bsuid = isBsuid(toUserId) ? toUserId : isBsuid(to) ? to : null;
  const scope = { tenantId: String(company.tenantId), companyId: company._id };
  const conv = (phone && await Conversation.findOne({ ...scope, waId: phone }))
    || (bsuid && await Conversation.findOne({ ...scope, userId: bsuid }))
    || (phone && await (async () => {
      const client = await Client.findOne({ tenantId: company.tenantId, companyId: company._id, phone: { $regex: phoneDigitsPattern(phone) } });
      return client ? Conversation.findOne({ clientId: client._id }) : null;
    })());
  if (!conv) return;
  if (echo.id && await Message.exists({ waId: echo.id })) return;
  const saved = await Message.create({
    ...partsOf(parsed),
    ...(parsed.templateName ? { templateName: parsed.templateName, templateLanguage: parsed.templateLanguage } : {}),
    conversationId: conv._id,
    tenantId: String(company.tenantId),
    waId: echo.id,
    direction: 'outbound',
    type: parsed.type,
    body: parsed.body || preview || '—',
    status: 'sent',
    context: 'whatsapp_app',
  });
  conv.lastMessage = preview;
  conv.updatedAt = new Date();
  await conv.save();
  console.log(`[WHATSAPP WEBHOOK] ${echo.type} echo from the WhatsApp Business app stored`);
  await storeChatMedia(company, saved);
};

const MEDIA_LABELS = {
  image: 'Foto', audio: 'Audio', voice: 'Nota de voz', video: 'Video', document: 'Documento', sticker: 'Sticker',
  location: 'Ubicación', contacts: 'Contacto', reaction: 'Reacción',
};

/**
 * What a chat shows for a message that is not text: «📎 Foto: <caption>». The file stays in
 * WhatsApp: the team sees it in the WhatsApp Business app.
 */
export const mediaMessageText = (messageData = {}) => {
  const type = messageData.type === 'audio' && messageData.audio?.voice ? 'voice' : messageData.type;
  const label = MEDIA_LABELS[type] || 'Mensaje';
  const media = messageData[messageData.type] || {};
  if (type === 'reaction') return `${label}: ${media.emoji || ''}`.trim();
  if (type === 'location') return `${label}${media.name ? `: ${media.name}` : ''}`;
  const detail = media.caption || media.filename || '';
  const known = MEDIA_LABELS[type] ? '' : ' que Operix no muestra';
  return `📎 ${label}${known}${detail ? `: ${detail}` : ''} (ábrelo en la app de WhatsApp Business)`;
};

/** Regex for the last 10 digits of a number, allowing spaces, dashes or dots between them as stored. */
export const phoneDigitsPattern = (number) => String(number || '').replace(/\D/g, '').slice(-10).split('').join('\\D*');

const REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// A short reply asking to stop opts the buyer out: «BAJA», «Baja por favor», «darme de baja», «STOP»…
const OPT_OUT_KEYWORDS = new Set(['baja', 'stop', 'parar']);
// Words that may come with the keyword: «Baja por favor», «quiero la baja», «darme de baja ya»
const OPT_OUT_COURTESY = new Set(['por', 'favor', 'porfa', 'porfavor', 'gracias', 'quiero', 'solicito', 'pido', 'la', 'de', 'me', 'dar', 'darme', 'deme', 'dame', 'denme', 'dan', 'den', 'ya', 'una', 'el', 'a', 'y', 'ok', 'buenas', 'hola']);
// «Deme de baja», «me dan de baja», «no me envíen más mensajes», «no quiero que me escriban», «no enviar más mensajes»
const OPT_OUT_PHRASE = /((dar|de|da|den)me de baja|me (dan|den|da|dar) de baja|cancelar suscripci[oó]n|no (quiero|deseo) (recibir )?(m[aá]s )?mensajes|no (quiero|deseo) que me (escriban|env[ií]en)|no me (escriban|env[ií]en)|no (enviar|env[ií]en|manden|mandar) m[aá]s|no m[aá]s mensajes)/i;
export const isOptOut = (text) => {
  const clean = String(text || '').normalize('NFC').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 60) return false;
  if (OPT_OUT_PHRASE.test(clean)) return true;
  const words = clean.toLowerCase().split(' ');
  return words.some((w) => OPT_OUT_KEYWORDS.has(w)) && words.every((w) => OPT_OUT_KEYWORDS.has(w) || OPT_OUT_COURTESY.has(w));
};

/**
 * A buyer answered: the send that reached them in the last week gets the reply, and an opt-out
 * applies to every buyer of the project with that number (a couple may share one).
 */
const recordCampaignReply = async ({ tenantId, companyId, phonePattern }, text) => {
  const optOut = isOptOut(text);
  const now = new Date();
  const clients = await Client.find({ tenantId, companyId, phone: { $regex: phonePattern } }).select('_id contactConsent').lean();
  if (!clients.length) return;
  const ids = clients.map((c) => c._id);
  const latest = await CampaignRecipient.findOne({ clientId: { $in: ids }, sentAt: { $gte: new Date(now.getTime() - REPLY_WINDOW_MS) } }).sort({ sentAt: -1 });
  if (latest) {
    if (!latest.repliedAt) latest.repliedAt = now;
    if (optOut && !latest.optedOutAt) latest.optedOutAt = now;
    await latest.save();
  }
  if (optOut) {
    const { modifiedCount } = await Client.updateMany(
      { _id: { $in: ids }, 'contactConsent.status': { $ne: 'baja' } },
      { contactConsent: { status: 'baja', updatedAt: now, source: 'whatsapp' } },
    );
    if (modifiedCount) console.log('[WHATSAPP WEBHOOK] buyers opted out of messages:', modifiedCount);
  }
};

// Later states never step back (a late «delivered» after «read»)
const STATUS_ORDER = { sent: 1, delivered: 2, read: 3 };

/** Meta's delivery report for a message of a send. */
const recordCampaignStatus = async (status) => {
  const at = status.timestamp ? new Date(Number(status.timestamp) * 1000) : new Date();
  if (status.status === 'failed') {
    const error = status.errors?.[0];
    // A failure report never undoes a read one (they can arrive out of order)
    await CampaignRecipient.updateOne({ waMessageId: status.id, status: { $ne: 'read' } }, {
      status: 'failed',
      error: error ? `${error.title || error.message || 'Error'}${error.code ? ` (${error.code})` : ''}` : 'Meta no entregó el mensaje',
    });
    // An automatic notice that never arrived does not count for the weekly limit either
    await ScheduledNotice.updateOne({ waMessageId: status.id, status: 'sent' }, {
      status: 'failed', sentAt: null,
      error: error ? `${error.title || error.message || 'Error'}${error.code ? ` (${error.code})` : ''}` : 'Meta no entregó el mensaje',
    });
    return;
  }
  const rank = STATUS_ORDER[status.status];
  if (!rank || rank < 2) return;
  const earlier = Object.keys(STATUS_ORDER).filter((s) => STATUS_ORDER[s] < rank);
  const update = { status: status.status, [`${status.status}At`]: at };
  await CampaignRecipient.updateOne({ waMessageId: status.id, status: { $in: earlier } }, update);
  if (status.status === 'read') await CampaignRecipient.updateOne({ waMessageId: status.id, deliveredAt: null }, { deliveredAt: at });
};

/**
 * Send manual message to client
 */
export const sendMessage = async (req, res, next) => {
  try {
    // Same switch as the automatic notifications: environments with notifications off never send.
    if (process.env.ENABLE_NOTIFICATIONS !== 'true') {
      return next(new AppError('Los envíos de WhatsApp están apagados en este ambiente.', 503));
    }

    const { clientId, phone: directPhone, text, templateName, components, language } = req.body;
    const { tenantId, companyId } = req.user;
    const senderId = authorIdOf(req.user);

    let client = null;
    let phone = directPhone;

    if (clientId) {
      client = await Client.findOne({ _id: clientId, tenantId, companyId });
      if (!client) return next(new AppError('Cliente no encontrado', 404));
      phone = client.whatsapp || client.phone;
    }

    if (!phone) return next(new AppError('Se requiere un número de teléfono o ID de cliente', 400));

    // If no client provided but we have phone, try to find one (by its last 10 digits, as stored)
    if (!client && !isBsuid(phone) && String(phone).replace(/\D/g, '').length >= 10) {
      client = await Client.findOne({ tenantId, companyId, phone: { $regex: phoneDigitsPattern(phone) } });
    }

    // A buyer who asked not to be written to gets no templates; answering inside their own chat stays possible
    if (templateName && client?.contactConsent?.status === 'baja') {
      return next(new AppError('Este comprador pidió no recibir mensajes. Solo puedes responderle si te escribe.', 403));
    }

    const waConfig = await accountOf(req);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));

    let result;
    if (templateName) {
      // Templates exist per language; Spanish unless the caller names another one (e.g. hello_world is en_US).
      result = await whatsappService.sendTemplateMessage(waConfig, phone, templateName, language || 'es', components);
    } else {
      result = await whatsappService.sendTextMessage(waConfig, phone, text);
    }

    const waId = whatsappService.formatPhoneNumber(phone);

    // Update conversation and store message
    // The chat of this project's number: the same number may have another chat in another project
    let conv = await Conversation.findOne({ waId, tenantId, ...projectScope(companyId) });
    if (!conv) {
      conv = await Conversation.create({
        tenantId,
        companyId,
        clientId: client?._id,
        waId: waId,
        lastMessage: text || `Plantilla: ${templateName}`
      });
    } else {
      // Link client if not linked yet
      if (!conv.clientId && client?._id) {
        conv.clientId = client._id;
      }
      if (!conv.companyId) conv.companyId = companyId;
      conv.lastMessage = text || `Plantilla: ${templateName}`;
      await conv.save();
    }

    const message = await Message.create({
      conversationId: conv._id,
      tenantId,
      waId: result.messages?.[0]?.id,
      direction: 'outbound',
      type: templateName ? 'template' : 'text',
      body: text || `Enviado plantilla: ${templateName}`,
      ...(templateName ? { templateName, templateLanguage: language || 'es', ...templateSendParts(components) } : {}),
      senderId,
      context: 'panel',
      status: 'sent',
    });

    res.status(200).json({ success: true, data: message });
  } catch (error) {
    next(error);
  }
};

/**
 * Get chat history
 */
// Conversations saved before they carried a project belong to every project, as in the list
const projectScope = (companyId) => ({ $or: [{ companyId }, { companyId: { $exists: false } }, { companyId: null }] });

/**
 * Messages of a chat, by buyer (`/history/:clientId`) or by conversation
 * (`/history/conversation/:conversationId`, for numbers that are not a buyer). Opening it marks it read.
 */
export const getChatHistory = async (req, res, next) => {
  try {
    const { clientId, conversationId } = req.params;
    const { tenantId, companyId } = req.user;
    const byId = conversationId || clientId;
    if (!mongoose.isValidObjectId(byId)) return res.status(200).json({ success: true, data: [] });

    const conv = await Conversation.findOne({
      tenantId,
      ...(conversationId ? { _id: conversationId } : { clientId }),
      ...projectScope(companyId),
    }).sort({ updatedAt: -1 });
    if (!conv) {
      return res.status(200).json({ success: true, data: [] });
    }

    if (conv.unreadCount) {
      conv.unreadCount = 0;
      await conv.save();
    }

    // The latest 100, oldest first
    const latest = (await Message.find({ conversationId: conv._id, tenantId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean()).reverse();

    // The message each reply quotes, and templates as the buyer read them
    const replyIds = [...new Set(latest.map((m) => m.replyTo).filter(Boolean))];
    const quoted = replyIds.length
      ? await Message.find({ conversationId: conv._id, tenantId, waId: { $in: replyIds } }).select('waId body type direction media.caption').lean()
      : [];
    let messages = withQuotedReplies(latest, quoted, 'waId');
    // Who of the team sent each outbound message, as the Operix inbox shows it
    const senderIds = [...new Set(messages.map((m) => m.senderId && String(m.senderId)).filter(Boolean))];
    if (senderIds.length) {
      const senders = await User.find({ _id: { $in: senderIds } }).select('accountId').populate('accountId', 'fullName').lean();
      const names = new Map(senders.map((u) => [String(u._id), u.accountId?.fullName]));
      messages = messages.map((m) => (m.senderId && names.get(String(m.senderId)) ? { ...m, sentBy: { name: names.get(String(m.senderId)) } } : m));
    }
    if (messages.some((m) => m.type === 'template' && m.templateName)) {
      const account = companyWhatsAppAccount(await Company.findOne({ _id: conv.companyId || companyId, tenantId }));
      const templates = account ? await whatsappService.getTemplates(account).catch(() => []) : [];
      messages = messages.map((m) => (m.type === 'template' && m.templateName ? { ...m, rendered: renderTemplateMessage(m, templates) } : m));
    }

    res.status(200).json({ success: true, data: messages });
  } catch (error) {
    next(error);
  }
};

/**
 * Get all active conversations for the tenant
 */
export const getConversations = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;

    // Conversations saved before they carried a project show in every project, as before
    const conversations = await Conversation.find({ tenantId, ...projectScope(companyId) })
      .populate('clientId', 'name fullName email phone whatsapp')
      .sort({ updatedAt: -1 });

    res.status(200).json({ success: true, data: conversations });
  } catch (error) {
    next(error);
  }
};

export const getConfig = async (req, res, next) => {
  try {
    // Public values for the Embedded Signup popup; the app secret never leaves the server.
    res.status(200).json({
      success: true,
      data: {
        appId: process.env.META_APP_ID,
        configId: process.env.META_CONFIG_ID,
        graphApiVersion: GRAPH_API_VERSION,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getTemplates = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const waConfig = companyWhatsAppAccount(company);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    const templates = await whatsappService.getTemplates(waConfig);
    // Senders get the approved ones; the templates page asks for all with their status
    let data = templates.filter((t) => t.status === 'APPROVED');
    if (req.query.all === 'true') {
      // What each media header attaches, so the edit form starts from it
      const media = await TemplateMedia.find({ companyId: company._id }).lean();
      data = templates.map((t) => {
        const own = media.find((m) => m.name === t.name && m.language === t.language);
        return own ? { ...t, headerMedia: { source: own.source, fileUrl: own.fileUrl, fileName: own.fileName } } : t;
      });
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
/** The template's media header, or null when it has none or it is text */
const mediaHeaderOf = ({ components }) => (components || []).find((c) => c.type === 'HEADER' && c.format && c.format !== 'TEXT') || null;

/** Meta keeps only the sample of a media header: Operix keeps what to attach when sending */
const saveTemplateMedia = async (company, template, media) => {
  const header = mediaHeaderOf(template);
  if (!header || !media?.source) return;
  await TemplateMedia.findOneAndUpdate(
    { companyId: company._id, name: template.name, language: template.language },
    {
      tenantId: company.tenantId, format: header.format,
      source: media.source,
      // Only a file Operix stored itself (header-sample), never an outside link
      fileUrl: media.source === 'file' && String(media.fileUrl || '').startsWith(`${process.env.R2_PUBLIC_URL}/whatsapp-templates/`) ? media.fileUrl : undefined,
      fileName: String(media.fileName || '').slice(0, 120),
    },
    { upsert: true, runValidators: true },
  );
};

/**
 * Create a new template
 */
export const createTemplate = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const waConfig = companyWhatsAppAccount(company);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    // Built here from the form fields, so only Operix data reaches Meta as variables
    const template = buildCompanyTemplate(company, req.body, templateFieldsFor(company, await projectSamples(company)));
    const result = await whatsappService.createTemplate(waConfig, template);
    await saveTemplateMedia(company, template, req.body.headerMedia);
    await recordVersion(company, { ...template, id: result?.id }, { action: 'created', actor: actorOf(req.user) });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * Edit a template of the project's account; Meta reviews it again
 */
export const editTemplate = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const waConfig = companyWhatsAppAccount(company);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    // Looked up in the project's own account: an id of another one is never edited
    const current = (await whatsappService.getTemplates(waConfig)).find((t) => String(t.id) === req.params.id);
    if (!current) return next(new AppError('Esta plantilla no existe en la cuenta del proyecto.', 404));
    // The automatic notices are configuration, as creating them is
    if (current.name.startsWith('operix_') && !hasPermission(req.user.role, PERMISSIONS.CONFIG_TENANT, req.user.businessType)) {
      return next(new AppError('Solo la administración puede editar las plantillas de los avisos.', 403));
    }
    const payload = await buildTemplateEdit(company, current, req.body, templateFieldsFor(company, await projectSamples(company)));
    await assertEditAllowed(company, current);
    // The version Meta has now stays in the history before it changes
    await ensureBaseline(company, current);
    const result = await whatsappService.editTemplate(waConfig, current.id, payload);

    if (!current.name.startsWith('operix_')) {
      const edited = { name: current.name, language: current.language, components: payload.components };
      const key = { companyId: company._id, name: current.name, language: current.language };
      // The previous header file stays in storage: an earlier version may be restored with it
      if (mediaHeaderOf(edited)) await saveTemplateMedia(company, edited, req.body.headerMedia);
      else await TemplateMedia.deleteOne(key);
    }
    await recordVersion(company, { ...current, ...payload, category: payload.category || current.category }, {
      action: 'edited', actor: actorOf(req.user), fromStatus: current.status,
    });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/** The template of the project's account with this Meta id, or null. */
const templateInAccount = async (waConfig, id) => (await whatsappService.getTemplates(waConfig)).find((t) => String(t.id) === String(id)) || null;

/**
 * GET /api/whatsapp/templates/:id/history: the template as Meta has it now and every version
 * Operix recorded (newest first), with who made each change and under which role.
 */
export const getTemplateHistory = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const waConfig = companyWhatsAppAccount(company);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    const current = await templateInAccount(waConfig, req.params.id);
    if (!current) return next(new AppError('Esta plantilla no existe en la cuenta del proyecto.', 404));
    await ensureBaseline(company, current);
    const versions = await listVersions(company, current);
    const created = versions.find((v) => v.action === 'created');
    const changed = versions.find((v) => v.action !== 'found');
    res.status(200).json({
      success: true,
      data: {
        template: current,
        versions,
        createdAt: created?.createdAt || null,
        createdBy: created?.by || null,
        // Before Operix kept history: the first time it saw the template
        firstSeenAt: versions.at(-1)?.createdAt || null,
        lastChange: changed ? { at: changed.createdAt, by: changed.by, action: changed.action } : null,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/whatsapp/templates/:id/restore { versionId }: sends Meta an edit that brings the
 * template back to that version; Meta reviews it again.
 */
export const restoreTemplateVersion = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const waConfig = companyWhatsAppAccount(company);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    const current = await templateInAccount(waConfig, req.params.id);
    if (!current) return next(new AppError('Esta plantilla no existe en la cuenta del proyecto.', 404));
    if (current.name.startsWith('operix_') && !hasPermission(req.user.role, PERMISSIONS.CONFIG_TENANT, req.user.businessType)) {
      return next(new AppError('Solo la administración puede editar las plantillas de los avisos.', 403));
    }
    if (!mongoose.isValidObjectId(req.body?.versionId)) return next(new AppError('Elige la versión a la que quieres volver.', 400));
    const version = await findVersion(company, current, req.body.versionId);
    if (!version) return next(new AppError('Esa versión no es de esta plantilla.', 404));

    const payload = await buildRestoreEdit(company, current, version);
    await assertEditAllowed(company, current);
    await ensureBaseline(company, current);
    const result = await whatsappService.editTemplate(waConfig, current.id, payload);
    // What the header attaches goes back to that version too
    if (!current.name.startsWith('operix_') && version.media?.source) {
      await saveTemplateMedia(company, { ...current, components: payload.components }, version.media);
    }
    await recordVersion(company, { ...current, ...payload, category: payload.category || current.category }, {
      action: 'restored', actor: actorOf(req.user), restoredFrom: version._id, fromStatus: current.status,
    });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * The data a template can insert, with this project's samples for Meta's review
 */
export const getTemplateFields = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const fields = templateFieldsFor(company, await projectSamples(company));
    res.status(200).json({ success: true, data: fields, documentSources: DOCUMENT_SOURCES });
  } catch (error) {
    next(error);
  }
};

/**
 * Uploads the sample of a template's media header to Meta (and the company's file to
 * storage), before the template is created with that sample.
 */
export const prepareTemplateHeader = async (req, res, next) => {
  try {
    const sample = await prepareHeaderSample(
      await activeCompany(req),
      { format: req.body.format, source: req.body.source, file: req.file },
      { saveFile: (file) => uploadToR2(file, 'whatsapp-templates') },
    );
    res.status(200).json({ success: true, data: sample });
  } catch (error) {
    next(error);
  }
};

/**
 * Delete a template
 */
export const deleteTemplate = async (req, res, next) => {
  try {
    const { name } = req.params;
    // Deleting a notice's template turns that notice off, and Meta keeps the name blocked for 30 days:
    // a rejected one is fixed with «Editar» or «Crear plantillas de los avisos»
    if (String(name).startsWith('operix_')) {
      return next(new AppError('Las plantillas de los avisos automáticos no se borran: si Meta rechazó una, edítala o usa «Crear plantillas de los avisos».', 403));
    }
    const waConfig = await accountOf(req);
    if (!waConfig) return next(new AppError(NOT_CONNECTED, 400));
    const result = await whatsappService.deleteTemplate(waConfig, name);
    // Meta deletes every language of the name; its header file goes too
    const media = await TemplateMedia.find({ companyId: req.user.companyId, name });
    await Promise.all(media.filter((m) => m.fileUrl).map((m) => deleteFromR2(m.fileUrl).catch(() => null)));
    await TemplateMedia.deleteMany({ companyId: req.user.companyId, name });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * Creates in the project's account the default templates it does not have yet
 * (for numbers connected before they existed, or after deleting one).
 */
/** GET /notices: which WhatsApp notices the active project sends on its own. */
export const getNoticeSwitches = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const held = await heldCounts(company);
    res.json({ success: true, data: { projectName: company.name, switches: listNoticeSwitches(company).map((s) => ({ ...s, held: held[s.notice] || 0, clientExcludable: CLIENT_NOTICES.includes(s.notice) })) } });
  } catch (error) {
    next(error);
  }
};

/** PUT /notices/:notice { enabled, reason }: turns a notice of the active project on or off; the reason is required to turn it off. Audited. */
export const updateNoticeSwitch = async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') return next(new AppError('Indica si el aviso queda encendido o apagado.', 400));
    const company = await activeCompany(req);
    const result = await setNoticeEnabled(company, req.params.notice, req.body.enabled, { reason: req.body.reason, actor: fullActorOf(req) })
      .catch((error) => { throw error.statusCode ? new AppError(error.message, error.statusCode) : error; });
    await logAudit(req, {
      action: req.body.enabled ? 'WHATSAPP_NOTICE_ON' : 'WHATSAPP_NOTICE_OFF',
      module: 'WHATSAPP',
      targetId: String(company._id),
      details: { notice: result.notice, template: result.template, label: result.label, reason: result.change?.reason || undefined, project: company.name },
    });
    res.json({ success: true, message: req.body.enabled ? 'Aviso encendido en este proyecto' : 'Aviso apagado en este proyecto', data: result });
  } catch (error) {
    next(error);
  }
};

/** GET /client-exclusions/options: the notices a buyer can be left out of, with their labels. */
export const getClientExclusionOptions = async (req, res) => {
  res.json({ success: true, data: { options: exclusionOptions(), modes: { auto: 'No le sale solo', manual: 'No aparece en Enviar manualmente', both: 'Ni automático ni manual' } } });
};

/**
 * PUT /client-exclusions { clientIds, notice, mode, reason }: leaves buyers of the project out of a
 * notice (mode auto | manual | both) or puts them back (mode null). One buyer or many. Audited.
 */
export const updateClientExclusion = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const { clientIds, notice, reason } = req.body || {};
    const mode = req.body?.mode ?? null;
    const actor = fullActorOf(req);
    const result = await setClientExclusion({ tenantId: company.tenantId, companyId: company._id, clientIds, notice, mode, reason, actor });
    await logAudit(req, {
      action: mode ? 'WHATSAPP_CLIENT_EXCLUDED' : 'WHATSAPP_CLIENT_INCLUDED',
      module: 'WHATSAPP',
      targetId: String(company._id),
      details: { notice, mode, reason: mode ? String(reason).trim() : undefined, clients: result.changed, clientIds: (clientIds || []).slice(0, 50), project: company.name },
    });
    res.json({ success: true, message: mode ? `${result.changed} ${result.changed === 1 ? 'comprador excluido' : 'compradores excluidos'}` : `${result.changed} ${result.changed === 1 ? 'comprador vuelve' : 'compradores vuelven'} a recibir el aviso`, data: result });
  } catch (error) {
    next(error);
  }
};

/** Sellers only reach the contracts they sold (the same rule as the statement panel and the follow-up list). */
const sellerScopeOf = (req) => (SELLER_ROLES.includes(req.user.role) ? req.user.userId : null);

/** GET /recipients/:notice?days=&mora=&search=&page=: who a notice goes to, buyer by buyer. */
export const getNoticeRecipients = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const { days, mora, search, page } = req.query;
    const data = await listNoticeRecipients(company, req.params.notice, {
      days: days === undefined ? undefined : parseInt(days, 10),
      mora,
      search,
      page: page === undefined ? undefined : parseInt(page, 10),
      sellerId: sellerScopeOf(req),
    });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /recipients/:notice/auto { clientIds, off, reason }: stops the automatic send of a notice for
 * buyers of the project, or puts them back. Sellers only change buyers of contracts they sold. Audited.
 */
export const updateRecipientsAuto = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const { off, reason } = req.body || {};
    if (typeof off !== 'boolean') return next(new AppError('Indica si el aviso automático se apaga o se enciende.', 400));
    let clientIds = Array.isArray(req.body.clientIds) ? req.body.clientIds : [];
    if (sellerScopeOf(req)) {
      const own = new Set(await sellerRecipientClientIds(company, sellerScopeOf(req)));
      clientIds = clientIds.filter((id) => own.has(String(id)));
    }
    const { notice } = req.params;
    const result = await setAutoExclusion({ tenantId: company.tenantId, companyId: company._id, clientIds, notice, off, reason, actor: fullActorOf(req) });
    await logAudit(req, {
      action: off ? 'WHATSAPP_CLIENT_AUTO_OFF' : 'WHATSAPP_CLIENT_AUTO_ON',
      module: 'WHATSAPP',
      targetId: String(company._id),
      details: { notice, off, reason: off ? String(reason).trim() : undefined, clients: result.changed, locked: result.locked.length, clientIds: clientIds.map(String).slice(0, 50), project: company.name },
    });
    res.json({ success: true, message: off ? `${result.changed} ${result.changed === 1 ? 'comprador sin aviso automático' : 'compradores sin aviso automático'}` : `${result.changed} ${result.changed === 1 ? 'comprador vuelve' : 'compradores vuelven'} a recibir el aviso automático`, data: result });
  } catch (error) {
    next(error);
  }
};

/** POST /recipients/:notice/send { contractIds, nextReminder, force, days, unchecked, uncheckedContractIds }: sends the notice by hand to the contracts picked. Audited. */
export const sendRecipientsNotice = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const { contractIds, nextReminder, force, days, unchecked, uncheckedContractIds } = req.body || {};
    await assertHeldConfirmed(company._id, { contractIds }, req.body?.confirmReview);
    const result = await sendNoticeBatch(company, req.params.notice, {
      contractIds,
      nextReminder,
      force: force === true,
      days: days === undefined ? undefined : parseInt(days, 10),
      unchecked: Number.isFinite(Number(unchecked)) ? Number(unchecked) : 0,
      uncheckedContractIds: Array.isArray(uncheckedContractIds) ? uncheckedContractIds : undefined,
      apiUrl: process.env.API_URL || `${req.protocol}://${req.get('host')}`,
      sellerId: sellerScopeOf(req),
    }, fullActorOf(req));
    await logAudit(req, {
      action: result.audit.action,
      module: result.audit.module,
      targetId: String(company._id),
      details: { ...result.audit.details, project: company.name },
    });
    const { rows, counts, nextWindow } = result;
    res.json({ success: true, data: { rows, counts, nextWindow } });
  } catch (error) {
    next(error);
  }
};

/** GET /client-exclusions/:clientId/history: the last 50 WhatsApp changes that name the buyer, with who made them and from where. Sellers only see buyers of contracts they sold. */
export const getClientNoticeHistory = async (req, res, next) => {
  try {
    const { clientId } = req.params;
    if (!mongoose.isValidObjectId(clientId)) return next(new AppError('Comprador no válido.', 400));
    const company = await activeCompany(req);
    const scope = { _id: clientId, tenantId: company.tenantId, companyId: company._id };
    if (sellerScopeOf(req)) {
      const own = await sellerRecipientClientIds(company, sellerScopeOf(req));
      if (!own.includes(String(clientId))) return next(new AppError('Comprador no encontrado', 404));
    }
    if (!(await Client.exists(scope))) return next(new AppError('Comprador no encontrado', 404));
    const entries = await AuditLog.find({
      tenantId: company.tenantId,
      companyId: company._id,
      module: 'WHATSAPP',
      $or: [{ targetId: String(clientId) }, { 'details.clientIds': String(clientId) }],
    }).sort({ createdAt: -1 }).limit(50).select('action details userFullName userEmail role ip createdAt').lean();
    res.json({ success: true, data: entries.map(({ action, details, userFullName, userEmail, role, ip, createdAt }) => ({ action, details, userFullName, userEmail, role, ip, createdAt })) });
  } catch (error) {
    next(error);
  }
};

/** GET /notices/:notice/held: what the project would have sent of a notice it turned off, message by message. */
export const getHeldNotices = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    res.json({ success: true, data: await listHeldNotices(company, req.params.notice) });
  } catch (error) {
    next(error);
  }
};

/** POST /notices/:notice/held/send { ids }: sends by hand the held notices picked. Audited. */
export const sendHeldNoticesNow = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    const actor = { accountId: req.user.accountId, name: req.user.fullName || req.user.name || req.user.email };
    await assertHeldConfirmed(company._id, await heldNoticeScope(company, req.body?.ids), req.body?.confirmReview);
    const results = await sendHeldNotices(company, req.params.notice, req.body?.ids, actor);
    const count = (result) => results.filter((r) => r.result === result).length;
    await logAudit(req, {
      action: 'WHATSAPP_NOTICE_MANUAL_SEND',
      module: 'WHATSAPP',
      targetId: String(company._id),
      details: { notice: req.params.notice, project: company.name, asked: results.length, sent: count('sent'), failed: count('failed'), skipped: count('skipped') },
    });
    res.json({ success: true, message: `${count('sent')} de ${results.length} enviados`, data: { results } });
  } catch (error) {
    next(error);
  }
};

export const createDefaultTemplates = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    if (!companyWhatsAppAccount(company)) return next(new AppError(NOT_CONNECTED, 400));
    const results = await ensureDefaultTemplates(company, { actor: actorOf(req.user) });
    res.status(200).json({ success: true, data: results });
  } catch (error) {
    next(error);
  }
};

// Default templates being created after a connection; tests wait for them with settleTemplateJobs
const templateJobs = new Set();

const startDefaultTemplates = (company) => {
  const job = ensureDefaultTemplates(company)
    .then((results) => {
      const failed = results.filter((r) => r.result === 'error').length;
      console.log(`[WHATSAPP CONNECT] Default templates for project ${company._id}: ${results.length - failed} ok, ${failed} failed`);
    })
    .catch((error) => console.error(`[WHATSAPP CONNECT] Default templates not created for project ${company._id}:`, errorForLog(error)))
    .finally(() => templateJobs.delete(job));
  templateJobs.add(job);
};

export const settleTemplateJobs = () => Promise.allSettled([...templateJobs]);

// Keeps a number checked by Meta in the active project, its credentials encrypted, and starts its
// default templates
const saveProjectNumber = async (company, { accessToken, wabaId, phoneNumberId, displayPhoneNumber, verifiedName, pin }, mode) => {
  // Again: another project may have connected it while Meta answered
  await assertNumberIsFree(phoneNumberId, company._id);
  company.integrations = {
    ...(company.integrations || {}),
    whatsappEnabled: true,
    whatsappWabaId: wabaId,
    whatsappPhoneId: phoneNumberId,
    whatsappAccessToken: encryptSecret(accessToken),
    whatsappDisplayPhone: displayPhoneNumber,
    whatsappVerifiedName: verifiedName,
    whatsappConnectionMode: mode,
    whatsappPin: encryptSecret(pin),
    whatsappConnectedAt: new Date(),
  };
  await company.save();

  // The number is saved: answer now. The default templates take one Meta call each (more than the
  // app's 30-second wait), so they are created in the background; Meta reviews them (up to 24 hours)
  startDefaultTemplates(company);
  return { wabaId, phoneNumberId, displayPhoneNumber, verifiedName, mode, templates: 'creating' };
};

export const connect = async (req, res, next) => {
  try {
    const { code, wabaId: passedWabaId, phoneNumberId: passedPhoneNumberId } = req.body;
    // Coexistence (the default) keeps the number in the WhatsApp Business app; cloud connects a new number
    const mode = req.body.mode === 'cloud' ? 'cloud' : 'coexistence';

    // The number is connected to the active project
    const company = await activeCompany(req);
    if (!company) return next(new AppError('Empresa no encontrada', 404));
    assertPlatformSecretsKey();

    // Code exchange, subscription and (cloud) registration with a random PIN; nothing is saved if Meta fails
    const connected = await connectMetaNumber({
      code, wabaId: passedWabaId, phoneNumberId: passedPhoneNumberId, mode,
      checkNumber: (phoneNumberId) => assertNumberIsFree(phoneNumberId, company._id),
    });

    res.status(200).json({ success: true, data: await saveProjectNumber(company, connected, mode) });
  } catch (error) {
    next(error);
  }
};

const digitsOf = (value) => String(value || '').replace(/\D/g, '');

/**
 * POST /connect/manual { phoneNumberId, wabaId, accessToken, mode?, pin? }: connects the project's
 * number typed by hand, when Meta's signup window fails. The WABA is shared with Operix's
 * portfolio and the token is a permanent system user token with both WhatsApp permissions.
 * Meta checks the token, the WABA and the number and subscribes Operix's app before anything is
 * saved (verifyManualNumber); nothing changes when a check fails.
 */
export const connectManual = async (req, res, next) => {
  try {
    const phoneNumberId = digitsOf(req.body?.phoneNumberId);
    const wabaId = digitsOf(req.body?.wabaId);
    const accessToken = String(req.body?.accessToken || '').trim();
    // Coexistence (the default) keeps the number in the WhatsApp Business app
    const mode = req.body?.mode === 'cloud' ? 'cloud' : 'coexistence';
    const pin = req.body?.pin ? String(req.body.pin) : undefined;
    if (!phoneNumberId || !wabaId || !accessToken) {
      return next(new AppError('Escribe el identificador del número, el de la cuenta de WhatsApp (WABA) y el token.', 400));
    }
    if (pin && (mode !== 'cloud' || !/^\d{6}$/.test(pin))) {
      return next(new AppError('El PIN es de 6 dígitos y solo sirve para registrar un número nuevo (solo Cloud API).', 400));
    }

    const company = await activeCompany(req);
    if (!company) return next(new AppError('Empresa no encontrada', 404));

    assertPlatformSecretsKey();
    await assertNumberIsFree(phoneNumberId, company._id);

    const verified = await verifyManualNumber({ accessToken, wabaId, phoneNumberId, mode, pin });
    console.log(`[WHATSAPP CONNECT] Number ${phoneNumberId} (WABA ${wabaId}, ${mode}) connected by hand to project ${company._id}`);
    res.status(200).json({ success: true, data: await saveProjectNumber(company, verified, mode) });
  } catch (error) {
    next(error);
  }
};

export const disconnect = async (req, res, next) => {
  try {
    const company = await activeCompany(req);
    if (!company) return next(new AppError('Empresa no encontrada', 404));

    company.integrations = {
      ...(company.integrations || {}),
      whatsappEnabled: false,
      whatsappWabaId: undefined,
      whatsappPhoneId: undefined,
      whatsappAccessToken: undefined,
      whatsappDisplayPhone: undefined,
      whatsappVerifiedName: undefined,
      whatsappConnectionMode: undefined,
      whatsappPin: undefined,
      whatsappConnectedAt: undefined,
    };
    await company.save();

    res.status(200).json({ success: true, message: 'Desconectado exitosamente' });
  } catch (error) {
    next(error);
  }
};
