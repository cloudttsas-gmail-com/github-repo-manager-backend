import mongoose from 'mongoose';
import { whatsappMessageParts } from './whatsappMessageParts.js';

/**
 * A message of a PlatformConversation: what came in, and every template or text that went out with an
 * Operix number (panel test, answers from the panel, demo project notices). Templates keep their name
 * and body parameters; the text is rendered from the template when the chat is read.
 */
const platformChatMessageSchema = new mongoose.Schema({
  conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformConversation', required: true, index: true },
  waMessageId: { type: String, unique: true, sparse: true },
  direction: { type: String, enum: ['inbound', 'outbound'], required: true },
  type: { type: String, default: 'text' },
  body: String,
  templateName: String,
  templateLanguage: String,
  templateParams: [String],
  status: { type: String, enum: ['sent', 'delivered', 'read', 'failed', 'received'], default: 'sent' },
  error: String,
  context: String,
  sentBy: { accountId: mongoose.Schema.Types.ObjectId, name: String },
  ...whatsappMessageParts,
}, { timestamps: true });

const PlatformChatMessage = mongoose.model('PlatformChatMessage', platformChatMessageSchema);

export default PlatformChatMessage;
