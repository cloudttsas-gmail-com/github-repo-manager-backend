import Client from '../models/Client.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import { whatsappService } from './whatsapp.service.js';
import { CLIENT_NOTICES } from './clientNoticeExclusions.service.js';
import { switchKeyOf } from './noticeSwitches.service.js';
import { templateSendParts } from '../utils/whatsappMessage.js';
import { errorForLog } from '../utils/logPrivacy.js';

/** What the chat list shows of a notice. */
const CHAT_LABELS = {
  bienvenida: 'Bienvenida',
  validar_datos: 'Confirmar datos',
  plan_pagos: 'Plan de pagos',
  plan_actualizado: 'Plan de pagos actualizado',
  cuota_por_vencer: 'Próxima cuota',
  cuota_vencida: 'Cuota vencida',
  pago_recibido: 'Recibo de pago',
  pago_rechazado: 'Pago rechazado',
  estado_cuenta: 'Estado de cuenta',
};

const DUPLICATE_KEY = 11000;

/** The chat of this number in the project (or the buyer's), created when there is none yet. */
const conversationFor = async ({ company, waId, clientId, preview }) => {
  const tenantId = String(company.tenantId);
  // Conversations saved before they carried a project belong to every project
  const scope = { tenantId, $or: [{ companyId: company._id }, { companyId: { $exists: false } }, { companyId: null }] };
  const found = await Conversation.findOne({ ...scope, waId })
    || (clientId && await Conversation.findOne({ ...scope, clientId }));
  if (found) return found;
  try {
    return await Conversation.create({ tenantId, companyId: company._id, ...(clientId ? { clientId } : {}), waId, lastMessage: preview });
  } catch (error) {
    // One chat per number in the inmobiliaria: another project has it, or two notices went out at once
    if (error?.code !== DUPLICATE_KEY) throw error;
    return Conversation.findOne({ tenantId, waId });
  }
};

/**
 * Keeps a notice Meta accepted in the buyer's chat, as the team sees the rest of the conversation;
 * the webhook then updates its status by `waMessageId`. Only notices to buyers: access codes and
 * notices to the team are never stored, nor the links of the buttons (they may carry a private token).
 * Never throws: the notice already went out.
 */
export const recordNoticeInChat = async ({ company, to, notice, templateName, language, components, clientId, waMessageId }) => {
  const key = switchKeyOf(notice);
  if (!CLIENT_NOTICES.includes(key)) return null;
  try {
    const waId = whatsappService.formatPhoneNumber(to);
    const preview = `Aviso: ${CHAT_LABELS[key]}`;
    const client = clientId
      ? await Client.findOne({ _id: clientId, tenantId: company.tenantId, companyId: company._id }).select('_id').lean()
      : null;
    const conversation = await conversationFor({ company, waId, clientId: client?._id, preview });
    const message = await Message.create({
      conversationId: conversation._id,
      tenantId: String(company.tenantId),
      ...(waMessageId ? { waId: waMessageId } : {}),
      direction: 'outbound',
      type: 'template',
      body: preview,
      templateName,
      templateLanguage: language,
      ...templateSendParts(components),
      context: 'notice',
      status: 'sent',
    });
    if (!conversation.clientId && client) conversation.clientId = client._id;
    conversation.lastMessage = preview;
    conversation.updatedAt = new Date();
    await conversation.save();
    return message;
  } catch (error) {
    console.error(`[WHATSAPP NOTICE] ${notice} went out but was not kept in the chat:`, errorForLog(error));
    return null;
  }
};
