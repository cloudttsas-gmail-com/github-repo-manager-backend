import mongoose from 'mongoose';

/**
 * A chat of one of Operix's own WhatsApp numbers with a contact (an inmobiliaria, its team, or a
 * buyer of a demo project that sends with Operix's number). Superadmin only.
 * `lastInboundAt` opens Meta's 24-hour window: inside it the panel may answer with free text.
 */
const platformConversationSchema = new mongoose.Schema({
  phoneNumberId: { type: String, required: true },
  // The contact's phone in digits or, for a WhatsApp user with a username who shares no phone, their BSUID
  waId: { type: String, required: true },
  // Business-scoped user ID (BSUID) of the contact, when Meta sends it
  userId: String,
  profileName: String,
  lastMessage: String,
  lastMessageAt: { type: Date, default: Date.now },
  lastInboundAt: Date,
  unreadCount: { type: Number, default: 0 },
}, { timestamps: true });

platformConversationSchema.index({ phoneNumberId: 1, waId: 1 }, { unique: true });
platformConversationSchema.index({ lastMessageAt: -1 });
platformConversationSchema.index({ phoneNumberId: 1, userId: 1 }, { sparse: true });

const PlatformConversation = mongoose.model('PlatformConversation', platformConversationSchema);

export default PlatformConversation;
