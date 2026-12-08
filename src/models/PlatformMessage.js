import mongoose from 'mongoose';

/**
 * A template message sent (or not) with Operix's own number, with the reason when it did not go out
 * (the template is missing or not approved in the WABA of the sender number). The phone is masked.
 * Kept 90 days.
 */
const platformMessageSchema = new mongoose.Schema({
  to: String,
  templateName: String,
  numberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformWhatsappNumber' },
  phoneNumberId: String,
  wabaId: String,
  source: { type: String, enum: ['panel', 'env'] },
  status: { type: String, enum: ['sent', 'skipped', 'failed'], required: true },
  reason: String,
  waMessageId: String,
  context: String,
}, { timestamps: true });

platformMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

const PlatformMessage = mongoose.model('PlatformMessage', platformMessageSchema);

export default PlatformMessage;
