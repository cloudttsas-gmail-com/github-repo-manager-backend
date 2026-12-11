import mongoose from 'mongoose';

/** Status of a contract ended by desistimiento, breach or mutual agreement (its lot is free again). */
export const CONTRACT_TERMINATED = 'TERMINADO';
/** Filter for the contracts still in force: everything but the terminated ones. */
export const NOT_TERMINATED = { $ne: CONTRACT_TERMINATED };
/** Statuses that close a contract for collection (older imports wrote them by hand). */
export const CLOSED_CONTRACT_STATUS = /cancel|anulad|desist|termin/i;
export const isContractClosed = (contract) => CLOSED_CONTRACT_STATUS.test(contract?.status || '');
/** Kinds of termination: the buyer withdraws, the buyer breached the contract, or both parties agree. */
export const TERMINATION_TYPES = ['desistimiento', 'incumplimiento', 'mutuo_acuerdo'];

// Plan changes and legal states registered on the contract (approvals happen outside Operix)
const planHistorySchema = new mongoose.Schema({
  kind: { type: String, enum: ['extension', 'otrosi', 'recalculation', 'legal_status', 'deadline_change', 'termination'], required: true },
  summary: String,
  changes: mongoose.Schema.Types.Mixed,
  reason: String,
  approvedByName: String,
  approvedAt: Date,
  documentUrl: String,
  contractSigned: Boolean,
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  recordedByName: String,
  recordedByRole: String,
  recordedAt: { type: Date, default: Date.now },
  // «Cambiar plazo de la inicial»: who authorized it and which option was chosen
  authorizedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  authorizedByName: String,
  authorizedByRole: String,
  deadlineOption: { type: String, enum: ['15', '30', 'more'] },
  extraDays: Number,
  authorizerSeenAt: Date,
}, { _id: true });

// «Terminar contrato»: the amounts are data only (no money moves in Operix)
const terminationSchema = new mongoose.Schema({
  type: { type: String, enum: TERMINATION_TYPES, required: true },
  date: { type: Date, required: true },
  reason: { type: String, required: true, trim: true },
  // What the buyer had paid when it ended (from the quotas), what is returned and what is kept
  paidAmount: { type: Number, default: 0 },
  refundAmount: { type: Number, min: 0, default: 0 },
  retainedAmount: { type: Number, min: 0, default: 0 },
  observations: { type: String, trim: true },
  documentUrl: String,
  // Unpaid quotas cancelled (status 'anulada') and what they still owed
  cancelledQuotas: { type: Number, default: 0 },
  cancelledAmount: { type: Number, default: 0 },
  previousStatus: String,
  previousLotStatus: String,
  // Loaded from a historical file (DESISTIMIENTOS): the lot was not touched
  historical: { type: Boolean, default: undefined },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  recordedByName: String,
  recordedByRole: String,
  recordedAt: { type: Date, default: Date.now },
}, { _id: false });

// «Paz y salvo»: the certificate that the buyer owes nothing, issued outside Operix (only registered here)
const pazYSalvoSchema = new mongoose.Schema({
  issued: { type: Boolean, default: false },
  date: Date,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedByName: String,
  updatedAt: Date,
}, { _id: false });

/**
 * «Alarma: para requerimiento»: the legal follow-up of a contract that fell behind. The daily round
 * (legalFollowUp.service.js) sets para_requerimiento when it meets the project rule; the later stages
 * are moved by the team and end with «Terminar contrato».
 */
export const LEGAL_STAGES = ['para_requerimiento', 'requerimiento_enviado', 'plazo_vencido', 'terminacion_pendiente'];

const legalHistorySchema = new mongoose.Schema({
  // null: the stage was cleared (the contract got current, or someone cleared it)
  stage: { type: String, enum: [...LEGAL_STAGES, null], default: null },
  from: { type: String, enum: [...LEGAL_STAGES, null], default: null },
  at: { type: Date, default: Date.now },
  auto: { type: Boolean, default: false },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  byName: String,
  byRole: String,
  note: { type: String, trim: true },
  documentUrl: String,
  overdueQuotas: Number,
  recordedAt: { type: Date, default: Date.now },
}, { _id: true });

// Who was told when the contract went to para_requerimiento, by which channel, and when they saw it in Operix
const legalAlertSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  name: String,
  role: String,
  whatsapp: { type: String, enum: ['sent', 'failed', 'missing', 'disabled'] },
  error: String,
  seenAt: Date,
}, { _id: false });

const legalFollowUpSchema = new mongoose.Schema({
  stage: { type: String, enum: [...LEGAL_STAGES, null], default: null },
  since: Date,
  triggeredBy: { type: String, enum: ['auto', 'manual', null], default: null },
  overdueQuotasAtTrigger: Number,
  // Cleared by hand while still behind: the round does not set it again until the contract gets current
  holdUntilCurrent: { type: Boolean, default: undefined },
  alertedAt: Date,
  alerts: { type: [legalAlertSchema], default: undefined },
  history: { type: [legalHistorySchema], default: undefined },
}, { _id: false });

const contractSchema = new mongoose.Schema({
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
  client: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: 'Client', 
    required: true,
  },
  lot: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: 'Lot', 
    required: true,
  },
  sellerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false,
  },
  contractDate: Date,
  negotiation: String, 
  appendix: String,
  totalValue: Number,
  initialQuotaPercentage: Number,
  initialQuotasCount: Number,
  installmentsCount: Number,
  installmentValue: Number,
  paymentDay: Number,
  startDate: Date,
  bonus: String,
  bonusValue: Number,
  bonusId: { type: mongoose.Schema.Types.ObjectId, ref: 'Bonus', required: false },
  commercial: String,
  recaudadoSiigo2024: { type: Number, default: 0 },
  recaudadoSiigo2025: { type: Number, default: 0 },
  revisadoPor: String,
  juridicalRequirement: String,
  observations: String,
  excelRowId: Number,
  status: { type: String, default: 'ACTIVO' }, // ACTIVO (sold in Operix), FIRMADO (imported), TERMINADO, etc.
  termination: { type: terminationSchema, default: undefined },
  // Payment plan rules: 'v2' for contracts sold under the project policy; older contracts have none
  // and are never recalculated automatically
  planRules: { type: String },
  planPolicy: {
    initialDeadlineDays: Number,
    minDaysBeforeFirstOrdinary: Number,
    earlyStart: Boolean,
    initialQuotaMode: { type: String, enum: ['free', 'fixed'] },
  },
  initialDeadline: Date,
  // Interest policy in force when it was sold (resolveInterestPolicy); a later change of the policy never rewrites it
  interestPolicy: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // Legal state registered by the company; no default so older contracts stay unregistered
  legalStatus: { type: String, enum: ['sin_firmar', 'firmado', 'con_otrosi'] },
  signedAt: Date,
  contractDocumentUrl: String,
  pazYSalvo: { type: pazYSalvoSchema, default: undefined },
  planHistory: { type: [planHistorySchema], default: undefined },
  legalFollowUp: { type: legalFollowUpSchema, default: undefined },
}, { timestamps: true });

contractSchema.index({ tenantId: 1, companyId: 1 });
contractSchema.index({ client: 1 });
contractSchema.index({ lot: 1 });
contractSchema.index({ sellerId: 1 });
contractSchema.index({ status: 1 });
contractSchema.index({ companyId: 1, 'legalFollowUp.stage': 1 });
contractSchema.index({ 'legalFollowUp.alerts.userId': 1 });

export default mongoose.model('Contract', contractSchema);
