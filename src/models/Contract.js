import mongoose from 'mongoose';

/** Status of a contract ended by desistimiento, breach or mutual agreement (its lot is free again). */
export const CONTRACT_TERMINATED = 'TERMINADO';
/** Filter for the contracts still in force: everything but the terminated ones. */
export const NOT_TERMINATED = { $ne: CONTRACT_TERMINATED };
/** Statuses that close a contract for collection (older imports wrote them by hand). */
export const CLOSED_CONTRACT_STATUS = /cancel|anulad|desist|termin/i;
export const isContractClosed = (contract) => CLOSED_CONTRACT_STATUS.test(contract?.status || '');
/**
 * Kinds of termination: the buyer withdraws, the buyer breached the contract, both parties agree, or
 * the buyer died (what is returned goes to the heirs).
 */
export const TERMINATION_TYPES = ['desistimiento', 'incumplimiento', 'mutuo_acuerdo', 'fallecimiento'];
/** States of the refund to the buyer after a termination (computed, see contractRefund.service.js). */
export const REFUND_STATUSES = ['pendiente', 'parcial', 'devuelto', 'vencido'];

// Plan changes and legal states registered on the contract (approvals happen outside Operix)
const planHistorySchema = new mongoose.Schema({
  kind: { type: String, enum: ['extension', 'otrosi', 'recalculation', 'legal_status', 'deadline_change', 'termination', 'lot_transfer', 'refund_payment', 'import_correction'], required: true },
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
  // Otrosí written in Operix: clauses added to the document generated for it (contractDocs/compose.js)
  documentClauses: {
    type: [{ title: { type: String, maxlength: 200 }, body: { type: String, maxlength: 20000 } }],
    default: undefined,
  },
}, { _id: true });

// A payment of the refund to the buyer (or the heirs), recorded by the team: money moves outside Operix
const refundPaymentSchema = new mongoose.Schema({
  date: { type: Date, required: true },
  amount: { type: Number, required: true, min: 0 },
  method: { type: String, required: true, trim: true },
  note: { type: String, trim: true },
  documentUrl: String,
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  recordedByName: String,
  recordedByRole: String,
  recordedAt: { type: Date, default: Date.now },
  // Corrections (each with its reason and the values before) and the void: a voided payment stays in
  // the history and no longer counts in the paid amount
  corrections: {
    type: [new mongoose.Schema({
      at: { type: Date, default: Date.now },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      byName: String,
      byRole: String,
      reason: { type: String, trim: true },
      before: { date: Date, amount: Number, method: String, note: String, documentUrl: String },
    }, { _id: false })],
    default: undefined,
  },
  voidedAt: Date,
  voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  voidedByName: String,
  voidedByRole: String,
  voidReason: { type: String, trim: true },
}, { _id: true });

// Who was told that a refund deadline is near or passed, and when they saw it in Operix
const refundAlertSchema = new mongoose.Schema({
  kind: { type: String, enum: ['upcoming', 'overdue'], required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  name: String,
  role: String,
  at: { type: Date, default: Date.now },
  seenAt: Date,
}, { _id: false });

/**
 * The refund owed after a termination (contract clause: what was paid minus what is kept, within a
 * term counted from the «comunicación de incumplimiento» or the termination). No interest.
 */
const refundSchema = new mongoose.Schema({
  amount: { type: Number, min: 0, default: 0 },
  // Where the term starts: the date of the «Comunicación de incumplimiento enviada» stage, or the termination
  startFrom: { type: String, enum: ['communication', 'termination'] },
  startDate: Date,
  // Term of the project when it ended (a later change of the settings never rewrites it); none = no deadline
  termMonths: Number,
  deadline: Date,
  paidAmount: { type: Number, min: 0, default: 0 },
  payments: { type: [refundPaymentSchema], default: undefined },
  settledAt: Date,
  upcomingAlertedAt: Date,
  overdueAlertedAt: Date,
  alerts: { type: [refundAlertSchema], default: undefined },
}, { _id: false });

// «Cambio de lote / traslado»: the contract moved to another lot of the project with its payments
const lotTransferSchema = new mongoose.Schema({
  fromLot: { type: mongoose.Schema.Types.ObjectId, ref: 'Lot', required: true },
  toLot: { type: mongoose.Schema.Types.ObjectId, ref: 'Lot', required: true },
  fromLotLabel: String,
  toLotLabel: String,
  date: { type: Date, required: true },
  reason: { type: String, trim: true },
  previousTotalValue: Number,
  newTotalValue: Number,
  // Unpaid ordinary quotas whose value changed with the new price (only when asked)
  recomputedQuotas: { type: Number, default: 0 },
  // Administrative fee (contract clause): proposed from the project percentage, final as charged
  feePercent: Number,
  proposedFee: { type: Number, default: 0 },
  fee: { type: Number, default: 0 },
  feeAdjustmentReason: { type: String, trim: true },
  feeQuotaId: { type: mongoose.Schema.Types.ObjectId, ref: 'Quota' },
  feeDueDate: Date,
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  recordedByName: String,
  recordedByRole: String,
  recordedAt: { type: Date, default: Date.now },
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
  // What the project clauses proposed (percentage of the contract value, never more than paid) and
  // why the final amounts differ, when they do
  retentionPercent: Number,
  retentionBase: Number,
  proposedRetainedAmount: Number,
  proposedRefundAmount: Number,
  adjustmentReason: { type: String, trim: true },
  // «Fallecimiento del comprador»: heirs or succession that receive the refund
  heirsNote: { type: String, trim: true },
  refund: { type: refundSchema, default: undefined },
  observations: { type: String, trim: true },
  documentUrl: String,
  // Unpaid quotas cancelled (status 'anulada') and what they still owed
  cancelledQuotas: { type: Number, default: 0 },
  cancelledAmount: { type: Number, default: 0 },
  previousStatus: String,
  previousLotStatus: String,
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

// A clause written for one contract (clauses of its template are edited with `clauseEdits`)
const contractClauseSchema = new mongoose.Schema({
  id: { type: String, required: true },
  title: { type: String, default: '', maxlength: 200 },
  body: { type: String, default: '', maxlength: 30000 },
  paragraphs: { type: [{ type: String, maxlength: 20000 }], default: [] },
  afterClauseId: String,
}, { _id: false });

// The contract document generated from a template (services/contractDocument.service.js). Values and
// clauses given here belong to this contract only and never change the template.
const contractDocumentSchema = new mongoose.Schema({
  templateId: { type: mongoose.Schema.Types.ObjectId, ref: 'ContractTemplate' },
  templateVersionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ContractTemplateVersion' },
  templateVersion: Number,
  templateName: String,
  // { fieldKey: text } and coBuyers [{ name, documentType, idNumber, expeditionPlace, address, phone, email }]
  fields: { type: mongoose.Schema.Types.Mixed, default: undefined },
  coBuyers: {
    type: [{ name: String, documentType: String, idNumber: String, expeditionPlace: String, address: String, phone: String, email: String }],
    default: undefined,
  },
  extraClauses: { type: [contractClauseSchema], default: undefined },
  clauseEdits: {
    type: [{ clauseId: String, title: String, body: String, paragraphs: [String], removed: Boolean }],
    default: undefined,
  },
  updatedAt: Date,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedByName: String,
  generatedAt: Date,
  generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  generatedByName: String,
  generatedCount: { type: Number, default: 0 },
}, { _id: false });

export const SIGNATURE_STATUSES = ['borrador', 'listo_para_firmar', 'enviado_a_firma', 'firmado_manual', 'firmado_electronico'];

// Signing: by hand (print, sign, upload the scan) now; with an e-signature provider later
// (services/contractDocs/esign.js), without changing this shape
const signatureSchema = new mongoose.Schema({
  status: { type: String, enum: SIGNATURE_STATUSES, default: 'borrador' },
  signers: {
    type: [{
      role: { type: String, enum: ['comprador', 'representante_legal'] },
      name: String,
      documentType: String,
      documentNumber: String,
      email: String,
      phone: String,
      status: { type: String, enum: ['pendiente', 'firmado', 'rechazado'], default: 'pendiente' },
      signedAt: Date,
      providerSignerId: String,
    }],
    default: undefined,
  },
  provider: String,
  envelopeId: String,
  sentAt: Date,
  completedAt: Date,
  signedDocumentUrl: String,
  events: {
    type: [{
      type: { type: String },
      at: { type: Date, default: Date.now },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      byName: String,
      provider: String,
      detail: mongoose.Schema.Types.Mixed,
    }],
    default: undefined,
  },
}, { _id: false });

const planBonusQuotaSchema = new mongoose.Schema({
  type: { type: String, enum: ['inicial', 'normal'] },
  number: Number,
}, { _id: false });

const planBonusSchema = new mongoose.Schema({
  value: Number,
  target: { type: String, enum: ['firstQuota', 'initialBalance', 'quota', 'lastQuotas', 'other'] },
  quota: { type: planBonusQuotaSchema, default: undefined },
  reference: { type: String, trim: true },
  contractValue: Number,
  applied: [new mongoose.Schema({ type: { type: String }, number: Number, amount: Number }, { _id: false })],
  appliedAt: Date,
  appliedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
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
  // The seller bonus applied as a discount on the financing plan («Estructurar plan»): what it reaches,
  // the clause or campaign it comes from, and the contract value before the discount
  planBonus: { type: planBonusSchema, default: undefined },
  commercial: String,
  recaudadoSiigo2024: { type: Number, default: 0 },
  recaudadoSiigo2025: { type: Number, default: 0 },
  revisadoPor: String,
  juridicalRequirement: String,
  observations: String,
  excelRowId: Number,
  // Last Excel import that brought it: the review of imported data checks it against this day
  importedAt: Date,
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
  // Lot transfers (the lot each one left keeps the contract in its history)
  lotTransfers: { type: [lotTransferSchema], default: undefined },
  // Administrative charges added to totalValue (lot transfer fees): the clause percentages use
  // totalValue minus these as their base
  chargesTotal: { type: Number, default: undefined },
  contractDocument: { type: contractDocumentSchema, default: undefined },
  signature: { type: signatureSchema, default: undefined },
}, { timestamps: true });

contractSchema.index({ tenantId: 1, companyId: 1 });
contractSchema.index({ client: 1 });
contractSchema.index({ lot: 1 });
contractSchema.index({ sellerId: 1 });
contractSchema.index({ status: 1 });
contractSchema.index({ companyId: 1, 'legalFollowUp.stage': 1 });
contractSchema.index({ 'legalFollowUp.alerts.userId': 1 });
contractSchema.index({ 'lotTransfers.fromLot': 1 });
contractSchema.index({ companyId: 1, 'termination.refund.deadline': 1 });

export default mongoose.model('Contract', contractSchema);
