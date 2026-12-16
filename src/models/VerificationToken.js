import mongoose from 'mongoose';

const verificationTokenSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
  },
  clientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Client',
    required: true,
  },
  token: {
    type: String,
    required: true,
    index: true,
  },
  code: {
    type: String,
    required: true,
  },
  type: {
    type: String,
    enum: ['email', 'phone'],
    required: true,
  },
  destination: {
    type: String,
    required: true,
  },
  // What the code was asked for; the message names it, and it is only good for that
  purpose: {
    type: String,
    enum: ['payment', 'login', 'statement', 'password_reset', 'contact_change'],
    default: 'payment',
  },
  isUsed: {
    type: Boolean,
    default: false,
  },
  // The provider could not deliver it: it never reached the buyer, so it does not count toward the limit
  sendFailed: {
    type: Boolean,
    default: false,
  },
  attempts: {
    type: Number,
    default: 0,
  },
  // Set once the code is checked; only verified tokens can report a payment.
  verifiedAt: {
    type: Date,
    default: null,
  },
  expiresAt: {
    type: Date,
    required: true,
    index: true,
  },
}, { timestamps: true });

// TTL Index for automatic expiration after expiresAt
verificationTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('VerificationToken', verificationTokenSchema);
