import mongoose from 'mongoose';

export const UNIT_KINDS = ['apartment', 'house', 'commercial', 'parking', 'storage'];
export const UNIT_STATUSES = ['active', 'inactive'];

/**
 * A unit of a residential complex (apartment, house, shop, parking lot or storage room).
 * Belongs to the complex's only Company. Block and number are stored trimmed and compared
 * without case: '501' of tower A and '501' of tower B may both exist, a second 'a'/'501' may not.
 */
const propertyUnitSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  block: { type: String, trim: true, default: '' },
  number: { type: String, trim: true, required: true },
  kind: { type: String, enum: UNIT_KINDS, default: 'apartment', required: true },
  unitType: { type: String, trim: true, default: '' },
  stage: { type: String, trim: true, default: '' },
  // Percent of the complex, up to 6 decimals
  coefficient: { type: Number, default: null, min: 0, max: 100 },
  privateArea: { type: Number, default: null, min: 0 },
  // Monthly fee of the unit in whole pesos, when the complex charges a fixed amount per unit (filled by the import)
  monthlyAmount: { type: Number, default: null, min: 0 },
  parentUnitId: { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', default: null },
  status: { type: String, enum: UNIT_STATUSES, default: 'active' },
  // Debt the unit brought from before Operix (filled by the import)
  openingBalance: {
    type: new mongoose.Schema({
      amount: { type: Number, required: true },
      dueDate: { type: Date, required: true },
      // Its charge was voided: it is not charged again until an import brings a new balance
      voidedAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  // The charge the opening balance became (billingRuns.service.js); from then on the balance is that charge
  openingBalanceChargeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Charge', default: null },
  // Bumped first by every transaction that pays the unit's charges (unitPayments.service.js): two of
  // them conflict and run one after the other, so a charge is never paid twice
  paymentLock: { type: Number, default: 0 },
}, { timestamps: true });

export const UNIT_COLLATION = { locale: 'en', strength: 2 };

propertyUnitSchema.index({ companyId: 1, kind: 1, block: 1, number: 1 }, { unique: true, collation: UNIT_COLLATION });
propertyUnitSchema.index({ companyId: 1, status: 1 });

export default mongoose.model('PropertyUnit', propertyUnitSchema);
