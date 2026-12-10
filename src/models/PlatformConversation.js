import mongoose from 'mongoose';

/**
 * A chat of one of Operix's own WhatsApp numbers with a contact (an inmobiliaria, its team, or a
 * buyer of a demo project that sends with Operix's number). Superadmin only.
 * `lastInboundAt` opens Meta's 24-hour window: inside it the panel may answer with free text.
 */
const platformConversationSchema = new mongoose.Schema({
  phoneNumberId: { type: String, required: true },
  waId: { type: String, required: true },
  profileName: String,
  lastMessage: String,
  lastMessageAt: { type: Date, default: Date.now },
  lastInboundAt: Date,
  unreadCount: { type: Number, default: 0 },
}, { timestamps: true });

platformConversationSchema.index({ phoneNumberId: 1, waId: 1 }, { unique: true });
platformConversationSchema.index({ lastMessageAt: -1 });

const PlatformConversation = mongoose.model('PlatformConversation', platformConversationSchema);

export default PlatformConversation;
