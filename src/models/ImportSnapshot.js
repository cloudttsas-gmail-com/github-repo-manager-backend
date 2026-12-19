import mongoose from 'mongoose';

/**
 * The photo of what was imported for a unit: its row as the importer read it, the last time a file
 * brought it. It is the base the next file of the project is compared with («what changed in the
 * spreadsheet since the last import»), unit by unit (import wizard,
 * planes/2026-12-18-normalizacion-en-el-importador.md).
 *
 * One document per unit of a project, replaced by each import that brings the unit again. It holds the
 * same buyer data the import saved in clients and contracts, and is read only inside its project.
 */
const importSnapshotSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  // The identity of the unit, as the importer builds it (utils/propertyIdentifier.js)
  unitKey: { type: String, required: true },
  // The row as [title, value] pairs, without its empty cells
  cells: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // Fingerprint of the cells: two imports of the same row give the same one
  hash: { type: String, required: true },
  file: String,
  row: Number,
  importedAt: { type: Date, required: true },
  importedBy: { accountId: mongoose.Schema.Types.Mixed, name: String },
}, { timestamps: true });

importSnapshotSchema.index({ companyId: 1, unitKey: 1 }, { unique: true });

export default mongoose.model('ImportSnapshot', importSnapshotSchema);
