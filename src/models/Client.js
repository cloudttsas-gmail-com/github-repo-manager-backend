import mongoose from 'mongoose';

const clientSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
    index: true,
  },
  name: { 
    type: String, 
    trim: true,
    default: 'Cliente sin nombre',
  },
  idNumber: { 
    type: String, 
    trim: true,
  },
  phone: {
    type: String,
    trim: true,
  },
  phones: [String],
  address: {
    type: String,
    trim: true,
  },
  expeditionPlace: {
    type: String,
    trim: true,
  },
  email: {
    type: String,
    trim: true,
    lowercase: true,
  },
  behavior: {
    type: String,
    trim: true,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false,
  },
  // The link that confirms the contact data (utils/validationLink.js). It is secret: no query brings it
  // unless it asks for it, and it only travels in the message to the buyer
  validationToken: {
    type: String,
    unique: true,
    sparse: true,
    select: false,
  },
  validationTokenExpiresAt: {
    type: Date,
    select: false,
  },
  isEmailVerified: {
    type: Boolean,
    default: false,
  },
  isPhoneVerified: {
    type: Boolean,
    default: false,
  },
  // Whether the buyer accepts messages: autorizado, sin_registro (never asked) or baja (opted out)
  contactConsent: {
    status: { type: String, enum: ['autorizado', 'sin_registro', 'baja'], default: 'sin_registro' },
    updatedAt: Date,
    source: { type: String, enum: ['panel', 'whatsapp', 'portal', 'importacion'] },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  // Notices the team decided this buyer does not get (clientNoticeExclusions.service.js). Not an
  // opt-out: the buyer did not ask for it and it can be removed without CONFIG_TENANT
  noticeExclusions: {
    type: [{
      _id: false,
      notice: String,
      mode: { type: String, enum: ['auto', 'manual', 'both'] },
      reason: String,
      by: { accountId: mongoose.Schema.Types.ObjectId, name: String, email: String, role: String, ip: String },
      at: Date,
    }],
    default: undefined,
  },
  excelRowId: Number,
}, { timestamps: true });

clientSchema.index({ tenantId: 1, companyId: 1 });
clientSchema.index({ companyId: 1, idNumber: 1 });
clientSchema.index({ name: 'text' });

export default mongoose.model('Client', clientSchema);
