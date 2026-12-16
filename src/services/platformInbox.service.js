import PlatformConversation from '../models/PlatformConversation.js';
import PlatformChatMessage from '../models/PlatformChatMessage.js';
import PlatformMessage from '../models/PlatformMessage.js';
import { contactKey, isBsuid } from '../utils/whatsappIds.js';
import { templateSendParts } from '../utils/whatsappMessage.js';
import { errorForLog } from '../utils/logPrivacy.js';

/**
 * Inbox of Operix's own WhatsApp numbers (Administración › Plataforma › Conversaciones de Operix).
 * Every send with an Operix account (`own: false`) and every message that reaches an Operix number
 * lands here. Recording never breaks a send: errors are only logged.
 */

// Who a chat is with: a phone in digits, or the BSUID of a user with a username
const keyOf = contactKey;
const validKey = (key) => isBsuid(key) || key.length >= 10;

const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Meta lets a business answer with free text only within 24 hours of the contact's last message. */
export const windowOpen = (conversation, now = Date.now()) => Boolean(conversation?.lastInboundAt && now - new Date(conversation.lastInboundAt).getTime() < WINDOW_MS);

const touch = async (phoneNumberId, waId, update, setOnInsert = {}) => PlatformConversation.findOneAndUpdate(
  { phoneNumberId: String(phoneNumberId), waId },
  { ...update, $setOnInsert: { phoneNumberId: String(phoneNumberId), waId, ...setOnInsert } },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

/**
 * An outbound message sent with an Operix account. `inbox` (optional, on the account) says who sent
 * it from the panel and why.
 */
export const recordPlatformOutbound = async (account, to, { type, body, templateName, templateLanguage, components, waMessageId, error }) => {
  try {
    if (!account?.phoneNumberId) return null;
    const waId = keyOf(to);
    if (!validKey(waId)) return null;
    const preview = type === 'template' ? `Plantilla ${templateName}` : String(body || '').slice(0, 200);
    const conversation = await touch(account.phoneNumberId, waId, { $set: { lastMessage: preview, lastMessageAt: new Date() } });
    return await PlatformChatMessage.create({
      conversationId: conversation._id, waMessageId, direction: 'outbound', type, body,
      templateName, templateLanguage, ...(type === 'template' ? templateSendParts(components) : {}),
      status: error ? 'failed' : 'sent', error, context: account.inbox?.context, sentBy: account.inbox?.sentBy,
    });
  } catch (error) {
    console.error('[PLATFORM INBOX] outbound not recorded:', errorForLog(error));
    return null;
  }
};

/**
 * The chat of an incoming message: by phone, else by BSUID. A chat opened by BSUID takes the phone as
 * soon as Meta shares it, and a chat by phone keeps the BSUID for later messages without phone.
 */
const inboundConversation = async (phoneNumberId, phone, userId, update) => {
  const scope = { phoneNumberId: String(phoneNumberId) };
  let conversation = phone ? await PlatformConversation.findOne({ ...scope, waId: phone }) : null;
  if (!conversation && userId) conversation = await PlatformConversation.findOne({ ...scope, $or: [{ userId }, { waId: userId }] });
  if (!conversation) return touch(phoneNumberId, phone || userId, update, userId ? { userId } : {});
  const set = { ...update.$set, ...(userId ? { userId } : {}), ...(phone && conversation.waId !== phone ? { waId: phone } : {}) };
  return PlatformConversation.findByIdAndUpdate(conversation._id, { ...update, $set: set }, { new: true });
};

/**
 * A message from a contact to an Operix number (webhook). `text` is what the panel shows. `from` is the
 * phone (Meta omits it for some users with a username) and `userId` the BSUID.
 */
export const recordPlatformInbound = async ({ phoneNumberId, from, userId, profileName, waMessageId, type, text, preview, parts = {} }) => {
  try {
    const phone = from && !isBsuid(from) ? keyOf(from) : '';
    const bsuid = isBsuid(userId) ? userId : isBsuid(from) ? from : null;
    if (phone.length < 10 && !bsuid) return null;
    if (waMessageId && await PlatformChatMessage.exists({ waMessageId })) return null;
    const now = new Date();
    const conversation = await inboundConversation(phoneNumberId, phone.length >= 10 ? phone : null, bsuid, {
      $set: { lastMessage: String(preview ?? text ?? '').slice(0, 200), lastMessageAt: now, lastInboundAt: now, ...(profileName ? { profileName } : {}) },
      $inc: { unreadCount: 1 },
    });
    return await PlatformChatMessage.create({ ...parts, conversationId: conversation._id, waMessageId, direction: 'inbound', type, body: text, status: 'received' });
  } catch (error) {
    console.error('[PLATFORM INBOX] inbound not recorded:', errorForLog(error));
    return null;
  }
};

/**
 * A message the business sent from the WhatsApp Business app on the phone (coexistence echo): it goes
 * to the chat as outbound, so the panel shows both sides. `to` is the contact's phone or BSUID.
 */
export const recordPlatformEcho = async ({ phoneNumberId, to, toUserId, waMessageId, type, text, preview, parts = {} }) => {
  try {
    const phone = to && !isBsuid(to) ? keyOf(to) : '';
    const bsuid = isBsuid(toUserId) ? toUserId : isBsuid(to) ? to : null;
    if (phone.length < 10 && !bsuid) return null;
    if (waMessageId && await PlatformChatMessage.exists({ waMessageId })) return null;
    const conversation = await inboundConversation(phoneNumberId, phone.length >= 10 ? phone : null, bsuid, {
      $set: { lastMessage: String(preview ?? text ?? '').slice(0, 200), lastMessageAt: new Date() },
    });
    return await PlatformChatMessage.create({
      ...parts, conversationId: conversation._id, waMessageId, direction: 'outbound', type, body: text, status: 'sent',
      context: 'whatsapp_app', sentBy: { name: 'App de WhatsApp' },
    });
  } catch (error) {
    console.error('[PLATFORM INBOX] echo not recorded:', errorForLog(error));
    return null;
  }
};

/**
 * A reaction to a message of an Operix chat: it is shown on that message (an empty emoji removes it).
 * Returns true when the message is in this inbox.
 */
export const recordPlatformReaction = async ({ messageId, emoji, by }) => {
  try {
    if (!messageId) return false;
    const message = await PlatformChatMessage.findOne({ waMessageId: messageId });
    if (!message) return false;
    const others = (message.reactions || []).filter((r) => r.by !== by);
    message.reactions = emoji ? [...others, { emoji, by, at: new Date() }] : others;
    await message.save();
    return true;
  } catch (error) {
    console.error('[PLATFORM INBOX] reaction not recorded:', errorForLog(error));
    return false;
  }
};

/** Saves the R2 copy (or why there is none) of a message's file. */
export const setPlatformMedia = async (messageId, stored) => {
  const set = Object.fromEntries(Object.entries(stored).map(([k, v]) => [`media.${k}`, v]));
  await PlatformChatMessage.updateOne({ _id: messageId }, { $set: set }).catch((error) => console.error('[PLATFORM INBOX] media not saved:', errorForLog(error)));
};

/** Meta changed a contact's BSUID: the chats with it keep the new one (and reply to it). */
export const renamePlatformUserId = async (previous, next) => {
  try {
    await PlatformConversation.updateMany({ waId: previous }, { $set: { waId: next } });
    await PlatformConversation.updateMany({ userId: previous }, { $set: { userId: next } });
  } catch (error) {
    console.error('[PLATFORM INBOX] BSUID not updated:', errorForLog(error));
  }
};

const STATUS_ORDER = { sent: 1, delivered: 2, read: 3, failed: 4 };
/** Delivery updates from Meta; a status never goes back (read stays read). */
export const recordPlatformStatus = async (status) => {
  try {
    if (!status?.id || !STATUS_ORDER[status.status]) return;
    // The history of Mensajes a inmobiliarias shows what Meta says about each message
    const earlier = Object.keys(STATUS_ORDER).filter((s) => STATUS_ORDER[s] < STATUS_ORDER[status.status]);
    await PlatformMessage.updateOne(
      { waMessageId: status.id, metaStatus: { $in: [null, 'accepted', ...earlier] } },
      { $set: { metaStatus: status.status, ...(status.status === 'failed' ? { reason: status.errors?.[0]?.title || status.errors?.[0]?.message || 'Meta no entregó el mensaje' } : {}) } },
    );
    const message = await PlatformChatMessage.findOne({ waMessageId: status.id });
    if (!message || (STATUS_ORDER[message.status] || 0) >= STATUS_ORDER[status.status]) return;
    message.status = status.status;
    if (status.status === 'failed') message.error = status.errors?.[0]?.title || status.errors?.[0]?.message || 'Meta no entregó el mensaje';
    await message.save();
  } catch (error) {
    console.error('[PLATFORM INBOX] status not recorded:', errorForLog(error));
  }
};
