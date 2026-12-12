import mongoose from 'mongoose';

/**
 * Fields a WhatsApp chat message may carry besides its text (project chats in Message, Operix's
 * chats in PlatformChatMessage). `body` stays the readable fallback; these let the chat draw the
 * message as it is (utils/whatsappMessage.js fills them).
 */
const media = new mongoose.Schema({
  id: String, // Meta's media id (valid 30 days)
  url: String, // copy in R2
  mimeType: String,
  sha256: String,
  filename: String,
  caption: String,
  size: Number,
  voice: Boolean,
  animated: Boolean,
  unavailable: Boolean,
  error: String,
}, { _id: false });

const location = new mongoose.Schema({
  latitude: Number, longitude: Number, name: String, address: String, url: String,
}, { _id: false });

const contact = new mongoose.Schema({
  name: String, phones: [String], emails: [String], org: String,
}, { _id: false });

const interactive = new mongoose.Schema({
  kind: String, title: String, description: String, payload: String,
}, { _id: false });

const reaction = new mongoose.Schema({
  emoji: String, by: { type: String, enum: ['contact', 'business'] }, at: Date,
}, { _id: false });

export const whatsappMessageParts = {
  media: { type: media, default: undefined },
  location: { type: location, default: undefined },
  contacts: { type: [contact], default: undefined },
  interactive: { type: interactive, default: undefined },
  // waMessageId of the message this one answers (WhatsApp «reply»)
  replyTo: String,
  forwarded: Boolean,
  reactions: { type: [reaction], default: undefined },
};
