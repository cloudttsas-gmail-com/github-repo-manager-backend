import mongoose from 'mongoose';

/**
 * Administración › Plataforma › Mensajes a inmobiliarias: one document (key 'default') with the
 * automatic messages Operix sends to the admin of each inmobiliaria and how many days before the
 * end of the subscription the warning goes out. subscriptionRunDay is the Bogotá day the daily
 * subscription round already ran (claimed atomically, so two processes never run it twice).
 */
const platformMessagingSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'default' },
  automatic: {
    welcome: { type: Boolean, default: true },
    expiring: { type: Boolean, default: true },
    expired: { type: Boolean, default: true },
    suspended: { type: Boolean, default: true },
    reactivated: { type: Boolean, default: true },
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
