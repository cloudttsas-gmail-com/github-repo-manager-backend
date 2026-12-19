import mongoose from 'mongoose';

/**
 * What the import wizard remembers about a project besides its profile (import wizard, step D,
 * planes/2026-12-18-normalizacion-en-el-importador.md): whether its data came from anonymized files
 * only, how its copies are anonymized and the key its invented data comes from. The key never leaves
 * the server: with it, the same person gets the same invented data in every file of the project.
 */
const importStateSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, unique: true },
  // anonymized: every file imported here went in anonymized · real: anything else (the default)
  data: { type: String, enum: ['real', 'anonymized'], default: 'real' },
  // The choices of the last anonymized copy (see ANONYMIZE_CHOICES); in an anonymized project, the ones in force
  anonymize: { type: mongoose.Schema.Types.Mixed, default: null },
  key: { type: String, select: false },
  // The last two lists of data to complete given for this project (importTodo.service.js): what each one
  // asked for, to say in the next one how much was corrected. { last, previous }: { hash, file, at, keys }
  todo: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
}, { timestamps: true });

export default mongoose.model('ImportState', importStateSchema);
