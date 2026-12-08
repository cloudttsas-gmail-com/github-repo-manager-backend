import mongoose from 'mongoose';

/**
 * Operix-wide settings, one document per key. key 'whatsapp':
 * - senderNumberId: the PlatformWhatsappNumber that sends Operix's templates and messages
 *   (null: the WHATSAPP_* variables of the server are used);
 * - serverProjectIds: projects that send with that number (outside production only). Undefined
 *   until it is saved from the panel; until then WHATSAPP_SERVER_ACCOUNT_SLUGS still applies.
 */
const platformSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  senderNumberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformWhatsappNumber', default: null },
  serverProjectIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Company' }], default: undefined },
}, { timestamps: true });

const PlatformSetting = mongoose.model('PlatformSetting', platformSettingSchema);

export default PlatformSetting;
