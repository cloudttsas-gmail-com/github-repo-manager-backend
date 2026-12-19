import mongoose from 'mongoose';

const companySchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: [true, 'Tenant is required'],
    index: true,
  },
  name: {
    type: String,
    required: [true, 'Company name is required'],
    trim: true,
    maxlength: [150, 'Name cannot exceed 150 characters'],
  },
  slug: {
    type: String,
    trim: true,
    lowercase: true,
    unique: true,
  },
  rfc: {
    type: String,
    trim: true,
    maxlength: [20, 'RFC cannot exceed 20 characters'],
  },
  status: {
    type: String,
    enum: ['active', 'inactive'],
    default: 'active',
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
  bankInfo: {
    banco: String,
    tipoCuenta: String,
    numeroCuenta: String,
  },
  bankAccounts: [{
    banco: { type: String, required: true },
    tipoCuenta: { type: String, required: true },
    numeroCuenta: { type: String, required: true },
    titular: { type: String },
    qrCode: { type: String },
    isActive: { type: Boolean, default: true },
    accountingAccount: { type: String, default: '' }
  }],
  integrations: {
    whatsappEnabled: { type: Boolean, default: false },
    whatsappApiKey: String,
    whatsappWabaId: String,
    whatsappPhoneId: String,
    whatsappAccessToken: String,
    whatsappDisplayPhone: String,
    whatsappVerifiedName: String,
    whatsappConnectedAt: Date,
    // coexistence: the number keeps working in the WhatsApp Business app; cloud: a number only for the API
    whatsappConnectionMode: { type: String, enum: ['coexistence', 'cloud'] },
    // Two-step verification PIN that registered a cloud number
    whatsappPin: String,
    daptaEnabled: { type: Boolean, default: false },
    daptaApiKey: String,
  },
  logo: {
    type: String,
  },
  projectLogo: {
    type: String,
  },
  propertyType: {
    type: String,
    enum: ['lotes', 'casas', 'apartamentos', 'locales'],
    default: 'lotes',
  },
  // Payment plan policy of the project; missing fields use DEFAULT_PAYMENT_PLAN_POLICY
  paymentPlanPolicy: {
    initialDeadlineDays: Number,
    allowedPaymentDays: { type: [Number], default: undefined },
    minDaysBeforeFirstOrdinary: Number,
    allowEarlyStart: Boolean,
    initialQuotaMode: { type: String, enum: ['free', 'fixed'] },
    allowInitialModeOverride: Boolean,
    maxOrdinaryQuotas: Number,
    // payDay | payByFriday | payOnMonday (businessCalendar.service.js)
    saturdayPayment: { type: String, enum: ['payDay', 'payByFriday', 'payOnMonday'] },
  },
  // Interest charged in this project, only the fields that differ from the agency (interestPolicy.service.js)
  interestPolicy: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // When and how often buyers may be contacted, within the limits of Ley 2300 (LEGAL_CONTACT_POLICY); a project can only narrow them
  contactPolicy: {
    weekdayStart: Number,
    weekdayEnd: Number,
    saturdayStart: Number,
    saturdayEnd: Number,
  },
  // Operix plan this project pays (Administración › Plataforma › Planes, superadmin only). Missing = auto:
  // the cheapest plan for its active units (services/pricingRules.js). custom: values negotiated for a fixed plan
  pricing: {
    mode: { type: String, enum: ['auto', 'fixed'] },
    planKey: String,
    custom: {
      base: Number,
      includedUnits: Number,
      extraUnit: Number,
      floor: Number,
    },
    assignedAt: Date,
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
  },
  // WhatsApp notices (operix_*) this project turned off: they are not sent from its number (noticeSwitches.service.js)
  disabledNotices: { type: [String], default: undefined },
  // Who last turned each of those notices on or off, and why (key = notice): { enabled, reason, by, at }
  noticeSwitchChanges: {
    type: Map,
    of: new mongoose.Schema({
      enabled: Boolean,
      reason: String,
      by: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
      at: Date,
    }, { _id: false }),
    default: undefined,
  },
  // Automatic WhatsApp messages are paused while imported data is reviewed (importReview.service.js): `pausedAt` missing =
  // not paused. Activated (`activatedAt`), the contracts whose data is still wrong stay held (importReviewChecks.service.js)
  importReview: {
    pausedAt: Date,
    by: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
    file: String,
    lastImportAt: Date,
    // ready: activated for the contracts that are ready; all: only once nothing is left to fix
    mode: { type: String, enum: ['ready', 'all'] },
    activatedAt: Date,
    activatedBy: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
  },
  // Quota reminders Operix sends on its own by WhatsApp (operix_cuota_por_vencer / operix_cuota_vencida); off until the project turns them on
  reminders: {
    enabled: { type: Boolean, default: false },
    daysBefore: Number,
  },
  // «Alarma: para requerimiento» (legalFollowUp.service.js): missing fields use the defaults there
  legalRequirementRule: {
    enabled: Boolean,
    overdueQuotas: Number,
    // Optional: also fires when the oldest overdue quota is this many days late (whichever comes first)
    overdueDays: Number,
  },
  // Who is told: roles, and per role 'all' or the ids of specific people (User) of that role
  legalRequirementRecipients: {
    roles: { type: [String], default: undefined },
    perRole: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  // Bogotá day of the last daily round of the alarm (claimed once per day and project)
  legalRequirementRunDay: String,
  // Residential complex: monthly billing (billingRuns.service.js). Missing fields use the defaults there
  // (draft on day 25, not issued without review, no month of grace)
  complexBilling: {
    autoDraft: Boolean,
    autoIssue: Boolean,
    // 'YYYY-MM-DD': no late interest inside the month until this day (Decreto 1423)
    monthGraceUntil: String,
    // Month the scheduler last drafted (claimed once per month and complex)
    lastAutoDraftPeriod: String,
    // Concept changes so far: a draft keeps the one it was built from (billingRevision.service.js)
    revision: Number,
    // Written by drafts and issue claims, only to serialize them with concept changes
    locks: Number,
  },
  // Clauses of the project's sale contract (contractClauses.service.js); missing = not applied
  contractClauses: {
    // Kept on a desistimiento or retracto: percentage of the contract value
    withdrawalPenaltyPercent: Number,
    // Penalty clause on a termination for breach: percentage of the contract value
    penaltyClausePercent: Number,
    // Months to pay back the refund, from the «comunicación de incumplimiento» (or the termination)
    refundTermMonths: Number,
    // Days before that deadline when the team is told
    refundAlertDaysBefore: Number,
    // Administrative fee of a lot transfer: percentage of the contract value
    lotTransferFeePercent: Number,
  },
}, {
  timestamps: true,
});

companySchema.index({ tenantId: 1, status: 1 });

// Set only by the Meta connection flow (whatsapp.controller)
export const WHATSAPP_CONNECTION_FIELDS = [
  'whatsappApiKey', 'whatsappAccessToken', 'whatsappWabaId', 'whatsappPhoneId',
  'whatsappDisplayPhone', 'whatsappVerifiedName', 'whatsappConnectionMode', 'whatsappPin',
];
// Never sent to the app
const SECRET_INTEGRATION_FIELDS = ['whatsappApiKey', 'whatsappAccessToken', 'whatsappPin', 'daptaApiKey'];

// A schema transform (not a toJSON method) also applies when a company is populated into another document
companySchema.set('toJSON', {
  transform: (doc, obj) => {
    delete obj.__v;
    if (obj.integrations) {
      obj.integrations.whatsappConnected = Boolean(obj.integrations.whatsappAccessToken);
      SECRET_INTEGRATION_FIELDS.forEach((field) => delete obj.integrations[field]);
    }
    return obj;
  },
});

const Company = mongoose.model('Company', companySchema);

export default Company;
