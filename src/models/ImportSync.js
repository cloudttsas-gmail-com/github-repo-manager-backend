import mongoose from 'mongoose';

/**
 * What one synchronization of a project with its spreadsheet did: who ran it, with which file and every
 * change it found, with the value before and after and what happened to it (import wizard, step C,
 * planes/2026-12-18-normalizacion-en-el-importador.md). Read only inside its project.
 */
const changeSchema = new mongoose.Schema({
  _id: false,
  unit: String,
  row: Number,
  label: String,
  before: String,
  after: String,
  operix: String,
  // applied · kept (Operix stays, by decision) · match (both already said the same) · pending · manual · skipped
  result: { type: String, enum: ['applied', 'kept', 'match', 'pending', 'manual', 'skipped'] },
  note: String,
});

const importSyncSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  // sync: only what changed · all: every row again · baseline: the photo alone, nothing written in the project
  mode: { type: String, enum: ['sync', 'all', 'baseline'], required: true },
  // What went in: the rows of the file (real) or their anonymized copy
  data: { type: String, enum: ['real', 'anonymized'], default: 'real' },
  file: String,
  at: { type: Date, required: true },
  by: { accountId: mongoose.Schema.Types.Mixed, name: String },
  counts: { type: mongoose.Schema.Types.Mixed, default: {} },
  changes: { type: [changeSchema], default: [] },
  // true when the list of changes was cut (MAX_LOGGED_CHANGES)
  cut: { type: Boolean, default: false },
}, { timestamps: true });

importSyncSchema.index({ companyId: 1, at: -1 });

export default mongoose.model('ImportSync', importSyncSchema);
