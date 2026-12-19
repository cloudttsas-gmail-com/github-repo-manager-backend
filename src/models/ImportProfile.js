import mongoose from 'mongoose';

/**
 * How a project's own spreadsheet is read into the Operix template: its sheet, the row of its titles and
 * which of its columns is each column of the template (import wizard,
 * planes/2026-12-18-normalizacion-en-el-importador.md).
 *
 * Every save is a new document with the next `version`: the profile in force is the highest one, and
 * the older ones stay to go back to. A column is remembered by its title and by which one it is among
 * the columns with that title (`occurrence`); `index` is only where it was the last time.
 */
const columnRef = {
  _id: false, header: { type: String, default: '' }, occurrence: { type: Number, default: 1 }, index: Number,
};

const importProfileSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  template: { type: String, enum: ['portfolio'], required: true },
  version: { type: Number, required: true },
  sheet: { _id: false, name: String, headerRow: Number },
  // Field of the template (its key in data/portfolioFields.js) → column of the file
  fields: { type: Map, of: new mongoose.Schema(columnRef, { _id: false }), default: {} },
  // Payments: key of the block → the first column of its first group, how wide a group is and what is where
  repeated: {
    type: Map,
    of: new mongoose.Schema({
      _id: false, start: columnRef, size: Number, count: Number, parts: { _id: false, paid: Number, method: Number },
    }, { _id: false }),
    default: {},
  },
  // Columns of the file without a column in the template: kept in OBSERVACIONES, or left out on purpose
  notes: { type: [columnRef], default: [] },
  ignored: { type: [columnRef], default: [] },
  // Step «Valores»: what a word of the file's list columns means in Operix (`to` empty = left empty on purpose).
  // A list and not a map: a word of the file may hold dots or be empty, which a map key cannot
  values: { type: [{ _id: false, field: String, key: { type: String, default: '' }, to: { type: String, default: '' } }], default: [] },
  // A note a value of a list column adds to the sale, in OBSERVACIONES or in Proceso Juridico: what the value
  // said that its value in Operix does not («LIBRE/VENDIDO» is sold, with a termination pending)
  valueNotes: {
    type: [{ _id: false, field: String, key: { type: String, default: '' }, target: String, text: String }],
    default: [],
  },
  // How the file writes its text dates: day first ('dmy') or month first ('mdy')
  dates: { _id: false, order: { type: String, enum: ['dmy', 'mdy'], default: 'dmy' } },
  savedBy: { accountId: mongoose.Schema.Types.Mixed, name: String, email: String, role: String, ip: String },
}, { timestamps: true });

importProfileSchema.index({ companyId: 1, template: 1, version: 1 }, { unique: true });

export default mongoose.model('ImportProfile', importProfileSchema);
