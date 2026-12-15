import mongoose from 'mongoose';
import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE } from '../config/businessTypes.js';

const tenantSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Tenant name is required'],
    trim: true,
    maxlength: [150, 'Name cannot exceed 150 characters'],
  },
  subscriptionStart: {
    type: Date,
    default: Date.now,
  },
  subscriptionEnd: {
    type: Date,
  },
  activeModules: {
    type: [String],
    default: ['cobranzas'],
  },
  // What the tenant runs (real estate or residential complex); fixed at creation
  businessType: {
    type: String,
    enum: BUSINESS_TYPES,
    default: DEFAULT_BUSINESS_TYPE,
    immutable: true,
  },
  status: {
    type: String,
    enum: ['active', 'suspended', 'trial'],
    default: 'trial',
  },
  nit: {
    type: String,
    trim: true,
  },
  address: {
    type: String,
    trim: true,
  },
  phone: {
    type: String,
    trim: true,
  },
  email: {
    type: String,
    trim: true,
    lowercase: true,
  },
  // City of its legal domicile and its legal representative, written in the contracts it signs
  city: { type: String, trim: true, maxlength: 120 },
  legalRepresentative: {
    name: { type: String, trim: true, maxlength: 150 },
    idType: { type: String, trim: true, maxlength: 60 },
    idNumber: { type: String, trim: true, maxlength: 40 },
    idIssuedIn: { type: String, trim: true, maxlength: 120 },
  },
  // Interest the agency charges by default in its projects, only the fields it set (interestPolicy.service.js)
  interestPolicy: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // Messages from Operix to the inmobiliaria (tenantMessages.service.js): Operix's news by WhatsApp
  // only with marketingOptIn, set when it is created and turned off by the superadmin or a NO reply
  platformMessages: {
    marketingOptIn: { type: Boolean, default: false },
    marketingOptInAt: Date,
    marketingOptOutAt: Date,
    // superadmin | reply
    marketingOptOutSource: String,
  },
}, {
  timestamps: true,
});

tenantSchema.index({ status: 1 });

tenantSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

const Tenant = mongoose.model('Tenant', tenantSchema);

export default Tenant;
