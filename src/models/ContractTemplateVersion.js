import mongoose from 'mongoose';
import { templateContentSchema } from './ContractTemplate.js';

/** A published version of a contract template. Never changes: contracts point to it. */
const contractTemplateVersionSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, ref: 'ContractTemplate', required: true },
  version: { type: Number, required: true },
  name: String,
  content: { type: templateContentSchema, required: true },
  note: { type: String, maxlength: 300 },
  publishedAt: { type: Date, default: Date.now },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  publishedByName: String,
});

contractTemplateVersionSchema.index({ templateId: 1, version: 1 }, { unique: true });

export default mongoose.model('ContractTemplateVersion', contractTemplateVersionSchema);
