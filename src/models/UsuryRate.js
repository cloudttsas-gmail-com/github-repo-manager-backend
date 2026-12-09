import mongoose from 'mongoose';

/**
 * Monthly usury rate in Colombia: 1.5 × the interés bancario corriente (IBC) of «consumo y
 * ordinario» that the Superintendencia Financiera certifies. Global (not per tenant): one record
 * per period, never overwritten, so arrears of past months use the rate of those months.
 */
const usuryRateSchema = new mongoose.Schema({
  // Noon in Bogotá of the first and last day of the period (parseBusinessDate)
  validFrom: { type: Date, required: true, unique: true },
  validTo: { type: Date, required: true },
  // Effective annual rates, in percent (19.51 = 19,51 % E.A.)
  ibcEA: { type: Number, required: true },
  usuryEA: { type: Number, required: true },
  resolution: { type: String, trim: true, default: '' },
  source: { type: String, enum: ['datos.gov.co', 'manual'], required: true },
  fetchedAt: { type: Date, default: Date.now },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
}, { timestamps: true });

export default mongoose.model('UsuryRate', usuryRateSchema);
