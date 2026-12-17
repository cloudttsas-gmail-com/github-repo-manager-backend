import mongoose from 'mongoose';

/**
 * «Está bien así»: someone confirmed that a doubtful figure of an imported contract is right
 * (importReviewChecks.service.js). `fingerprint` is a hash of the data that raised the doubt, its
 * contract or buyers included: when that data changes the mark no longer matches and it is asked again.
 */
const importReviewMarkSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  problem: { type: String, required: true },
  fingerprint: { type: String, required: true },
  note: { type: String, required: true, maxlength: 500 },
  by: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
}, { timestamps: true });

importReviewMarkSchema.index({ companyId: 1, problem: 1, fingerprint: 1 }, { unique: true });

export default mongoose.model('ImportReviewMark', importReviewMarkSchema);
