import PlatformConversation from '../models/PlatformConversation.js';
import PlatformChatMessage from '../models/PlatformChatMessage.js';
import PlatformMessage from '../models/PlatformMessage.js';

/**
 * Inbox of Operix's own WhatsApp numbers (Administración › Plataforma › Conversaciones de Operix).
 * Every send with an Operix account (`own: false`) and every message that reaches an Operix number
 * lands here. Recording never breaks a send: errors are only logged.
 */

const digitsOf = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 && digits.startsWith('3') ? `57${digits}` : digits;
};

const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Meta lets a business answer with free text only within 24 hours of the contact's last message. */
export const windowOpen = (conversation, now = Date.now()) => Boolean(conversation?.lastInboundAt && now - new Date(conversation.lastInboundAt).getTime() < WINDOW_MS);

const touch = async (phoneNumberId, waId, update, setOnInsert = {}) => PlatformConversation.findOneAndUpdate(
  { phoneNumberId: String(phoneNumberId), waId },
  { ...update, $setOnInsert: { phoneNumberId: String(phoneNumberId), waId, ...setOnInsert } },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

/** Body parameters of a template send, as text, in order. */
const bodyParams = (components = []) => (components.find((c) => String(c.type).toLowerCase() === 'body')?.parameters || [])
  .map((p) => (p.type === 'text' ? String(p.text ?? '') : p.type === 'currency' ? String(p.currency?.fallback_value ?? '') : p.type === 'date_time' ? String(p.date_time?.fallback_value ?? '') : ''));

/**
 * An outbound message sent with an Operix account. `inbox` (optional, on the account) says who sent
 * it from the panel and why.
 */
export const recordPlatformOutbound = async (account, to, { type, body, templateName, templateLanguage, components, waMessageId, error }) => {
  try {
    if (!account?.phoneNumberId) return null;
    const waId = digitsOf(to);
    if (waId.length < 10) return null;
    const preview = type === 'template' ? `Plantilla ${templateName}` : String(body || '').slice(0, 200);
    const conversation = await touch(account.phoneNumberId, waId, { $set: { lastMessage: preview, lastMessageAt: new Date() } });
    return await PlatformChatMessage.create({
      conversationId: conversation._id, waMessageId, direction: 'outbound', type, body,
      templateName, templateLanguage, templateParams: type === 'template' ? bodyParams(components) : undefined,
      status: error ? 'failed' : 'sent', error, context: account.inbox?.context, sentBy: account.inbox?.sentBy,
    });
  } catch (error) {
    console.error('[PLATFORM INBOX] outbound not recorded:', error.message);
    return null;
  }
};

/** A message from a contact to an Operix number (webhook). `text` is what the panel shows. */
export const recordPlatformInbound = async ({ phoneNumberId, from, profileName, waMessageId, type, text }) => {
  try {
    const waId = digitsOf(from);
    if (waId.length < 10) return null;
    if (waMessageId && await PlatformChatMessage.exists({ waMessageId })) return null;
    const now = new Date();
    const conversation = await touch(phoneNumberId, waId, {
      $set: { lastMessage: String(text || '').slice(0, 200), lastMessageAt: now, lastInboundAt: now, ...(profileName ? { profileName } : {}) },
      $inc: { unreadCount: 1 },
    });
    return await PlatformChatMessage.create({ conversationId: conversation._id, waMessageId, direction: 'inbound', type, body: text, status: 'received' });
  } catch (error) {
    console.error('[PLATFORM INBOX] inbound not recorded:', error.message);
    return null;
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
    console.error('[PLATFORM INBOX] status not recorded:', error.message);
  }
};
