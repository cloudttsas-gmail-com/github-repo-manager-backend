import mongoose from 'mongoose';

/**
 * A template message sent (or not) with Operix's own number, with the reason when it did not go out
 * (no recipient, the template is missing or not approved in the WABA of the sender number, Meta
 * refused it). The phone is masked. Kept 90 days.
 * Messages to an inmobiliaria (Mensajes a inmobiliarias) carry tenantId, kind, trigger and, when a
 * person sent them, sentBy. dedupeKey makes an automatic message go out once (see sendPlatformTemplate).
 */
const platformMessageSchema = new mongoose.Schema({
  // WhatsApp (Operix's number) or email (Operix's sender); each channel is claimed and recorded on its own
  channel: { type: String, enum: ['whatsapp', 'email'], default: 'whatsapp' },
  // Masked: the phone, or the email
  to: String,
  templateName: String,
  numberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformWhatsappNumber' },
  phoneNumberId: String,
  wabaId: String,
  source: { type: String, enum: ['panel', 'env'] },
  status: { type: String, enum: ['sending', 'sent', 'skipped', 'failed'], required: true },
  reason: String,
  waMessageId: { type: String, index: true },
  // What Meta reported after accepting it: accepted, sent, delivered, read or failed
  metaStatus: String,
  context: String,
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', index: true },
  // welcome, expiring, expired, suspended, reactivated, followup, news
  kind: String,
  trigger: { type: String, enum: ['automatic', 'manual'] },
  sentBy: {
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
    name: String,
  },
  dedupeKey: String,
}, { timestamps: true });

platformMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
platformMessageSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });

const PlatformMessage = mongoose.model('PlatformMessage', platformMessageSchema);

export default PlatformMessage;
