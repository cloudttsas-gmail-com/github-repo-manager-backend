import mongoose from 'mongoose';

// Plan changes and legal states registered on the contract (approvals happen outside Operix)
const planHistorySchema = new mongoose.Schema({
  kind: { type: String, enum: ['extension', 'otrosi', 'recalculation', 'legal_status', 'deadline_change'], required: true },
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
  // { fieldKey: text } and coBuyers [{ name, idNumber, expeditionPlace, address, phone, email }]
  fields: { type: mongoose.Schema.Types.Mixed, default: undefined },
  coBuyers: {
    type: [{ name: String, idNumber: String, expeditionPlace: String, address: String, phone: String, email: String }],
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
  status: { type: String, default: 'ACTIVO' }, // Possible values: FIRMADO, PENDIENTE, DISPONIBLE, etc.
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
  planHistory: { type: [planHistorySchema], default: undefined },
  contractDocument: { type: contractDocumentSchema, default: undefined },
  signature: { type: signatureSchema, default: undefined },
}, { timestamps: true });

contractSchema.index({ tenantId: 1, companyId: 1 });
contractSchema.index({ client: 1 });
contractSchema.index({ lot: 1 });
contractSchema.index({ sellerId: 1 });
contractSchema.index({ status: 1 });

export default mongoose.model('Contract', contractSchema);
