import mongoose from 'mongoose';
import PlatformConversation from '../models/PlatformConversation.js';
import PlatformChatMessage from '../models/PlatformChatMessage.js';
import PlatformWhatsappNumber from '../models/PlatformWhatsappNumber.js';
import UserAccount from '../models/UserAccount.js';
import Tenant from '../models/Tenant.js';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { escapeRegex } from '../utils/regex.js';
import { logAudit } from '../utils/auditLogger.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { accountOfNumber, envWhatsAppAccount, getServerWhatsAppAccount } from '../services/platformWhatsapp.service.js';
import { windowOpen } from '../services/platformInbox.service.js';
import { isBsuid } from '../utils/whatsappIds.js';

/**
 * Administración › Plataforma › Conversaciones de Operix (superadmin only): the chats of Operix's own
 * numbers, the templates they sent (panel, demo notices) and the answers of the contacts.
 */

const LANGUAGE = 'es';
const digits = (value) => String(value || '').replace(/\D/g, '');
const last10 = (value) => digits(value).slice(-10);
const phonePattern = (value) => new RegExp(last10(value).split('').join('\\D*') + '$');
const validId = (id) => mongoose.isValidObjectId(id);
const sentByOf = (req) => ({ accountId: req.user.accountId, name: req.user.fullName || req.user.email || '' });

/** The decrypted account of the Operix number with that phone_number_id (panel or variables). */
const accountForPhone = async (phoneNumberId) => {
  const number = await PlatformWhatsappNumber.findOne({ phoneNumberId: String(phoneNumberId) });
  if (number) return accountOfNumber(number);
  const env = envWhatsAppAccount();
  return env && String(env.phoneNumberId) === String(phoneNumberId) ? env : null;
};

/**
 * Who a number is, as far as Operix knows: an inmobiliaria (its phone), a team member (their account
 * and inmobiliarias) or a buyer (client of a project). Best effort, by the last 10 digits.
 */
const contactOf = async (waId) => {
  // A BSUID (user with a username who shares no phone) says nothing about who it is
  if (isBsuid(waId) || last10(waId).length < 10) return null;
  const pattern = phonePattern(waId);
  const tenant = await Tenant.findOne({ phone: pattern }).select('name').lean();
  if (tenant) return { kind: 'inmobiliaria', name: tenant.name };
  const account = await UserAccount.findOne({ phone: pattern }).select('fullName').lean();
  if (account) return { kind: 'equipo', name: account.fullName };
  const client = await Client.findOne({ phone: pattern }).select('name companyId').lean();
  if (client) {
    const company = client.companyId ? await Company.findById(client.companyId).select('name').lean() : null;
    return { kind: 'comprador', name: client.name, detail: company?.name };
  }
  return null;
};

const numbersByPhone = async () => {
  const numbers = await PlatformWhatsappNumber.find().select('phoneNumberId displayPhone verifiedName').lean();
  const map = new Map(numbers.map((n) => [n.phoneNumberId, n.displayPhone || n.phoneNumberId]));
  const env = envWhatsAppAccount();
  if (env && !map.has(String(env.phoneNumberId))) map.set(String(env.phoneNumberId), 'Variables del servidor');
  return map;
};

/** GET /conversations?search=&phoneNumberId= */
export const listConversations = async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.phoneNumberId) filter.phoneNumberId = String(req.query.phoneNumberId);
    const search = String(req.query.search || '').trim().slice(0, 60);
    if (search) {
      const or = [{ profileName: { $regex: escapeRegex(search), $options: 'i' } }];
      if (digits(search).length >= 3) or.push({ waId: { $regex: escapeRegex(digits(search)) } });
      filter.$or = or;
    }
    const conversations = await PlatformConversation.find(filter).sort({ lastMessageAt: -1 }).limit(100).lean();
    const numbers = await numbersByPhone();
    const data = [];
    for (const c of conversations) {
      data.push({ ...c, contact: await contactOf(c.waId), number: numbers.get(c.phoneNumberId) || c.phoneNumberId, windowOpen: windowOpen(c) });
    }
    res.json({ success: true, data });
  } catch (error) { next(error); }
};

/** Text of a template send: its body with the parameters, plus what else it carries. */
const renderTemplate = (message, templates) => {
  const template = templates.find((t) => t.name === message.templateName && t.language === (message.templateLanguage || LANGUAGE))
    || templates.find((t) => t.name === message.templateName);
  if (!template) return { text: null };
  const part = (type) => (template.components || []).find((c) => c.type === type);
  const params = message.templateParams || [];
  const text = String(part('BODY')?.text || '').replace(/\{\{(\d+)\}\}/g, (match, n) => params[Number(n) - 1] ?? match);
  return {
    text,
    header: part('HEADER') ? { format: part('HEADER').format, text: part('HEADER').text } : null,
    footer: part('FOOTER')?.text || null,
    buttons: (part('BUTTONS')?.buttons || []).map((b) => b.text),
  };
};

/** GET /conversations/:id: the chat with its messages (oldest first); marks it read. */
export const getConversation = async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return next(new AppError('Conversación no encontrada', 404));
    const conversation = await PlatformConversation.findByIdAndUpdate(req.params.id, { $set: { unreadCount: 0 } }, { new: true }).lean();
    if (!conversation) return next(new AppError('Conversación no encontrada', 404));
    const messages = (await PlatformChatMessage.find({ conversationId: conversation._id }).sort({ createdAt: -1 }).limit(300).lean()).reverse();
    let templates = [];
    let approved = [];
    let templatesError = null;
    const account = await accountForPhone(conversation.phoneNumberId);
    if (account) {
      try {
        templates = await whatsappService.getTemplates(account);
        approved = templates.filter((t) => t.status === 'APPROVED').map((t) => ({
          name: t.name, language: t.language, category: t.category,
          variables: new Set((((t.components || []).find((c) => c.type === 'BODY')?.text) || '').match(/\{\{\d+\}\}/g) || []).size,
          header: (t.components || []).find((c) => c.type === 'HEADER')?.format || null,
          body: (t.components || []).find((c) => c.type === 'BODY')?.text || '',
        }));
      } catch (error) { templatesError = error.message; }
    }
    const numbers = await numbersByPhone();
    res.json({
      success: true,
      data: {
        conversation: { ...conversation, contact: await contactOf(conversation.waId), number: numbers.get(conversation.phoneNumberId) || conversation.phoneNumberId, windowOpen: windowOpen(conversation), canSend: Boolean(account) },
        messages: messages.map((m) => (m.type === 'template' ? { ...m, rendered: renderTemplate(m, templates) } : m)),
        templates: approved,
        templatesError,
      },
    });
  } catch (error) { next(error); }
};

const sendingOn = () => process.env.ENABLE_NOTIFICATIONS === 'true';

/** POST /conversations/:id/messages { text }: free text, only inside the 24-hour window. */
export const sendText = async (req, res, next) => {
  try {
    if (!sendingOn()) return next(new AppError('Los envíos de WhatsApp están apagados en este ambiente.', 503));
    const text = String(req.body?.text || '').trim();
    if (!text) return next(new AppError('Escribe el mensaje.', 400));
    if (text.length > 4096) return next(new AppError('El mensaje es muy largo (máximo 4.096 caracteres).', 400));
    if (!validId(req.params.id)) return next(new AppError('Conversación no encontrada', 404));
    const conversation = await PlatformConversation.findById(req.params.id);
    if (!conversation) return next(new AppError('Conversación no encontrada', 404));
    if (!windowOpen(conversation)) {
      return next(new AppError('Pasaron más de 24 horas desde su último mensaje: WhatsApp solo deja escribirle con una plantilla aprobada.', 409));
    }
    const account = await accountForPhone(conversation.phoneNumberId);
    if (!account) return next(new AppError('Ese número de Operix ya no está conectado.', 409));
    try {
      await whatsappService.sendTextMessage({ ...account, inbox: { sentBy: sentByOf(req), context: 'panel' } }, conversation.waId, text);
    } catch (error) {
      return next(new AppError(`Meta no envió el mensaje: ${error.message}`, 502));
    }
    await logAudit(req, { action: 'PLATFORM_WHATSAPP_CHAT_TEXT', module: 'PLATFORM_WHATSAPP', targetId: String(conversation._id) });
    res.status(201).json({ success: true });
  } catch (error) { next(error); }
};

/**
 * POST /conversations/send-template { conversationId? | (numberId?, to), templateName, params[], headerLink? }
 * Starts or continues a chat with an approved template of the number's WABA. Without conversation or
 * number it uses the sender number.
 */
export const sendTemplate = async (req, res, next) => {
  try {
    if (!sendingOn()) return next(new AppError('Los envíos de WhatsApp están apagados en este ambiente.', 503));
    const { conversationId, numberId, templateName } = req.body || {};
    if (!templateName) return next(new AppError('Elige una plantilla aprobada.', 400));
    let to;
    let account;
    if (conversationId) {
      if (!validId(conversationId)) return next(new AppError('Conversación no encontrada', 404));
      const conversation = await PlatformConversation.findById(conversationId);
      if (!conversation) return next(new AppError('Conversación no encontrada', 404));
      to = conversation.waId;
      account = await accountForPhone(conversation.phoneNumberId);
    } else {
      to = digits(req.body?.to);
      if (to.length < 10 || to.length > 15) return next(new AppError('Escribe un celular con indicativo (o uno colombiano de 10 dígitos).', 400));
      if (numberId) {
        if (!validId(numberId)) return next(new AppError('Número no encontrado', 404));
        const number = await PlatformWhatsappNumber.findById(numberId);
        if (!number) return next(new AppError('Número no encontrado', 404));
        account = accountOfNumber(number);
      } else {
        account = await getServerWhatsAppAccount();
      }
    }
    if (!account) return next(new AppError('Operix no tiene un número de WhatsApp para enviar.', 409));

    const named = (await whatsappService.getTemplates(account)).filter((t) => t.name === templateName && t.status === 'APPROVED');
    const template = named.find((t) => t.language === LANGUAGE) || named[0];
    if (!template) return next(new AppError(`La plantilla ${templateName} no está aprobada en la cuenta de ese número.`, 400));
    const bodyText = (template.components || []).find((c) => c.type === 'BODY')?.text || '';
    const count = new Set(bodyText.match(/\{\{\d+\}\}/g) || []).size;
    const params = (Array.isArray(req.body?.params) ? req.body.params : []).map((p) => String(p ?? '').trim());
    if (params.length < count || params.slice(0, count).some((p) => !p)) return next(new AppError(`La plantilla pide ${count} dato(s): llénalos todos.`, 400));
    const components = [];
    const header = (template.components || []).find((c) => c.type === 'HEADER');
    if (header && ['DOCUMENT', 'IMAGE', 'VIDEO'].includes(header.format)) {
      const link = String(req.body?.headerLink || '').trim();
      if (!/^https:\/\//.test(link)) return next(new AppError('Esta plantilla lleva un archivo en la cabecera: pega el enlace https del archivo.', 400));
      const kind = header.format.toLowerCase();
      components.push({ type: 'header', parameters: [{ type: kind, [kind]: { link, ...(kind === 'document' ? { filename: 'documento.pdf' } : {}) } }] });
    }
    if (count) components.push({ type: 'body', parameters: params.slice(0, count).map((text) => ({ type: 'text', text })) });
    try {
      await whatsappService.sendTemplateMessage({ ...account, inbox: { sentBy: sentByOf(req), context: 'panel' } }, to, template.name, template.language, components);
    } catch (error) {
      return next(new AppError(`Meta no envió la plantilla: ${error.message}`, 502));
    }
    const conversation = await PlatformConversation.findOne({ phoneNumberId: String(account.phoneNumberId), waId: whatsappService.formatPhoneNumber(to) }).select('_id').lean();
    await logAudit(req, { action: 'PLATFORM_WHATSAPP_CHAT_TEMPLATE', module: 'PLATFORM_WHATSAPP', targetId: conversation ? String(conversation._id) : undefined, details: { templateName: template.name } });
    res.status(201).json({ success: true, data: { conversationId: conversation?._id || null } });
  } catch (error) { next(error); }
};
