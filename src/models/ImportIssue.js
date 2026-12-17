import mongoose from 'mongoose';

export const ISSUE_KINDS = {
  SHARED_ID: 'shared_id',
  AVAILABLE_WITH_PAYMENTS: 'available_with_payments',
  RESERVED_WITH_PAYMENTS: 'reserved_with_payments',
  SOLD_WITHOUT_BUYER: 'sold_without_buyer',
  ERROR: 'error',
  WARNING: 'warning',
};

/**
 * Something of an imported Excel file that did not get in, or got in with a doubt only the file shows.
 * It stays until someone solves it by hand (with a note) or a later import of the same row no longer
 * has it. One per `key` and project: importing the file again updates it.
 */
const importIssueSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  key: { type: String, required: true },
  kind: { type: String, enum: Object.values(ISSUE_KINDS), required: true },
  message: { type: String, required: true },
  file: String,
  // Only in older imports, which also read a sheet of terminated contracts: never shown
  sheet: String,
  row: Number,
  lot: String,
  lotId: { type: mongoose.Schema.Types.ObjectId, ref: 'Lot' },
  // Money of the row that is not in the project
  amount: Number,
  // shared_id: the contracts that share the cédula, with the name each row had
  contracts: {
    type: [{ _id: false, contractId: mongoose.Schema.Types.ObjectId, row: Number, name: String }],
    default: undefined,
  },
  // Rows left out: [header, value] pairs as the file has them, to finish the lot here. Removed once solved
  rowData: { type: mongoose.Schema.Types.Mixed, default: undefined },
  status: { type: String, enum: ['open', 'resolved'], default: 'open' },
  note: { type: String, maxlength: 500 },
  resolvedBy: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
  resolvedAt: Date,
}, { timestamps: true });

importIssueSchema.index({ companyId: 1, key: 1 }, { unique: true });
importIssueSchema.index({ companyId: 1, status: 1, kind: 1 });

export default mongoose.model('ImportIssue', importIssueSchema);
