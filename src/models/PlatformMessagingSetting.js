import mongoose from 'mongoose';

/**
 * Administración › Plataforma › Mensajes a inmobiliarias: one document (key 'default') with the
 * automatic messages Operix sends to the admin of each inmobiliaria and how many days before the
 * end of the subscription the warning goes out, and the channels (WhatsApp, email) of each message. subscriptionRunDay is the Bogotá day the daily
 * subscription round already ran (claimed atomically, so two processes never run it twice).
 */
const platformMessagingSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'default' },
  automatic: {
    // All off until the superadmin turns them on in the panel
    welcome: { type: Boolean, default: false },
    expiring: { type: Boolean, default: false },
    expired: { type: Boolean, default: false },
    suspended: { type: Boolean, default: false },
    reactivated: { type: Boolean, default: false },
  },
  // The channels of each message (automatic or manual): Operix's WhatsApp and email, both on by default
  channels: {
    welcome: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    expiring: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    expired: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    suspended: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    reactivated: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    followup: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
    news: { whatsapp: { type: Boolean, default: true }, email: { type: Boolean, default: true } },
  },
  expiringDaysBefore: { type: Number, default: 7, min: 1, max: 60 },
  subscriptionRunDay: String,
  updatedBy: {
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
    name: String,
  },
}, { timestamps: true });

const PlatformMessagingSetting = mongoose.model('PlatformMessagingSetting', platformMessagingSettingSchema);

export default PlatformMessagingSetting;
