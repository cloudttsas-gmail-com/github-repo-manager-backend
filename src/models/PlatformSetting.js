import mongoose from 'mongoose';

/**
 * Operix-wide settings, one document per key. key 'whatsapp':
 * - senderNumberId: the PlatformWhatsappNumber that sends Operix's templates and messages
 *   (null: the WHATSAPP_* variables of the server are used).
 * The projects never send with it (an old serverProjectIds list may still be stored; it is ignored).
 */
const platformSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  senderNumberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformWhatsappNumber', default: null },
}, { timestamps: true });

const PlatformSetting = mongoose.model('PlatformSetting', platformSettingSchema);

export default PlatformSetting;
