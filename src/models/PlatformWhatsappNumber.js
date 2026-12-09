import mongoose from 'mongoose';

/**
 * A WhatsApp number connected to Operix's own Meta app (not to a project): Operix writes to the
 * inmobiliarias with it and, outside production, the demo projects send with it. The access
 * token (and the PIN of a cloud number) are kept encrypted with PLATFORM_SECRETS_KEY and never
 * leave the API.
 */
const platformWhatsappNumberSchema = new mongoose.Schema({
  wabaId: { type: String, required: true, index: true },
  wabaName: String,
  phoneNumberId: { type: String, required: true, unique: true },
  displayPhone: String,
  verifiedName: String,
  nameStatus: String,
  mode: { type: String, enum: ['cloud', 'coexistence'], required: true },
  // signup: Meta's Embedded Signup; manual: ids and a system user token typed by the superadmin
  source: { type: String, enum: ['signup', 'manual'], default: 'signup' },
  // What Meta says about the number: CONNECTED, PENDING, FLAGGED… (empty until it is read)
  status: String,
  qualityRating: String,
  messagingLimit: String,
  accessTokenEncrypted: { type: String, required: true },
  pinEncrypted: String,
  connectedAt: { type: Date, default: Date.now },
  connectedBy: {
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
    name: String,
    email: String,
  },
  lastCheckedAt: Date,
  lastCheckError: String,
}, { timestamps: true });

platformWhatsappNumberSchema.set('toJSON', {
  transform: (doc, obj) => {
    delete obj.__v;
    delete obj.accessTokenEncrypted;
    delete obj.pinEncrypted;
    return obj;
  },
});

const PlatformWhatsappNumber = mongoose.model('PlatformWhatsappNumber', platformWhatsappNumberSchema);

export default PlatformWhatsappNumber;
