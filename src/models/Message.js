import mongoose from 'mongoose';
import { whatsappMessageParts } from './whatsappMessageParts.js';

const messageSchema = new mongoose.Schema({
  conversationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Conversation',
    required: true,
    index: true
  },
  tenantId: {
    type: String,
    required: true,
    index: true
  },
  waId: { // WhatsApp Message ID from Meta
    type: String,
    unique: true,
    sparse: true
  },
  direction: {
    type: String,
    enum: ['inbound', 'outbound'],
    required: true
  },
  // text, image, video, audio, document, sticker, location, contacts, button, interactive, template,
  // order, system or unsupported (what WhatsApp sent; see utils/whatsappMessage.js)
  type: {
    type: String,
    default: 'text',
  },
  body: {
    type: String,
    required: true
  },
  mediaUrl: {
    type: String
  },
  status: {
    type: String,
    enum: ['sent', 'delivered', 'read', 'failed', 'received'],
    default: 'sent'
  },
  // Meta's reason when status is failed
  error: String,
  senderId: { // Admin user who sent the message, if outbound
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  // Where an outbound message came from: 'panel', 'notice' (an operix_* notice) or 'whatsapp_app' (the phone, coexistence)
  context: String,
  templateName: String,
  templateLanguage: String,
  templateParams: [String],
  ...whatsappMessageParts,
}, {
  timestamps: true
});

const Message = mongoose.model('Message', messageSchema);

export default Message;
