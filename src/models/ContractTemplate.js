import mongoose from 'mongoose';

/**
 * Contract template of a project: title, preamble, clauses (with their parágrafos), closing and
 * settings, in the text format of services/contractDocs/markup.js. `draft` is what the editor
 * saves; publishing copies it into a ContractTemplateVersion, and contracts are generated only from
 * published versions (each contract keeps the version it used).
 */

export const clauseSchema = new mongoose.Schema({
  id: { type: String, required: true },
  title: { type: String, default: '', maxlength: 200 },
  body: { type: String, default: '', maxlength: 30000 },
  paragraphs: { type: [{ type: String, maxlength: 20000 }], default: [] },
}, { _id: false });

export const templateContentSchema = new mongoose.Schema({
  title: { type: String, default: '', maxlength: 200 },
  preamble: { type: String, default: '', maxlength: 20000 },
  clausesHeading: { type: String, default: 'CLÁUSULAS:', maxlength: 100 },
  clauses: { type: [clauseSchema], default: [] },
  closing: { type: String, default: '', maxlength: 10000 },
  afterSignatures: { type: String, default: '', maxlength: 5000 },
  settings: {
    sellerLabel: { type: String, maxlength: 120 },
    buyerLabel: { type: String, maxlength: 120 },
    buyerShort: { type: String, maxlength: 120 },
    signingCity: { type: String, maxlength: 120 },
    amortization: {
      variant: { type: String, enum: ['simple', 'interest'] },
      yearTotals: { type: String, enum: ['year_end', 'running', 'none'] },
    },
    showLogo: Boolean,
  },
}, { _id: false });

const contractTemplateSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 150 },
  // The model it was created from (marbella, blank)
  model: String,
  status: { type: String, enum: ['active', 'archived'], default: 'active' },
  // The template new contracts of the project use when none is chosen
  isDefault: { type: Boolean, default: false },
  draft: { type: templateContentSchema, default: () => ({}) },
  draftUpdatedAt: Date,
  draftUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  draftUpdatedByName: String,
  // Last published version (0: never published)
  version: { type: Number, default: 0 },
  currentVersionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ContractTemplateVersion' },
  publishedAt: Date,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

contractTemplateSchema.index({ tenantId: 1, companyId: 1, status: 1 });

export default mongoose.model('ContractTemplate', contractTemplateSchema);
