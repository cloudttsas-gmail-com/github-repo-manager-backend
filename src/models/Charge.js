import mongoose from 'mongoose';
import { CONCEPT_KINDS } from './ChargeConcept.js';

export const CHARGE_KINDS = [...CONCEPT_KINDS, 'fine'];
export const CHARGE_ORIGINS = ['run', 'manual', 'opening_balance'];
export const CHARGE_STATUSES = ['pending', 'partial', 'paid', 'voided'];
// What a unit still owes: the charges in these statuses
export const OPEN_CHARGE_STATUSES = ['pending', 'partial'];

const isPesos = { validator: (value) => Number.isInteger(value) && value >= 0, message: 'El valor debe ser en pesos enteros' };
const pesos = (fields = {}) => ({ type: Number, default: 0, validate: isPesos, ...fields });

/**
 * What a unit of a residential complex owes for one concept in one month. Its values are frozen when
 * it is issued: changing the concept later never changes it. It comes from a monthly run, by hand (an
 * occasional charge or a fine) or from the debt the unit brought from before Operix (opening balance).
 * A charge is never deleted; it is voided with a reason, and only while nothing was paid on it.
 */
const chargeSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  unitId: { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', required: true },
  // The billing contact when it was issued; null when the unit had none
  clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  conceptId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChargeConcept', default: null },
  conceptName: { type: String, trim: true, required: true, maxlength: 120 },
  kind: { type: String, enum: CHARGE_KINDS, required: true },
  // 'YYYY-MM' of Bogotá
  period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
  amount: pesos({ required: true, default: undefined }),
  paidAmount: pesos(),
  interestPaid: pesos(),
  discountApplied: pesos(),
  // 12:00 of Bogotá of the due day
  dueDate: { type: Date, required: true },
  // Early payment discount, frozen: { amount, until (12:00 Bogotá), requiresNoDebt }
  discount: {
    type: new mongoose.Schema({ amount: pesos({ required: true }), until: { type: Date, required: true }, requiresNoDebt: { type: Boolean, default: true } }, { _id: false }),
    default: null,
  },
  causesLateInterest: { type: Boolean, default: true },
  runId: { type: mongoose.Schema.Types.ObjectId, ref: 'BillingRun', default: undefined },
  origin: { type: String, enum: CHARGE_ORIGINS, required: true },
  status: { type: String, enum: CHARGE_STATUSES, default: 'pending' },
  // A retroactive: the concept that was raised and the difference charged for each month
  sourceConceptId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChargeConcept', default: undefined },
  retroactiveFor: {
    type: [new mongoose.Schema({ period: { type: String, required: true }, amount: pesos({ required: true }) }, { _id: false })],
    default: undefined,
  },
  note: { type: String, trim: true, default: '', maxlength: 500 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: null },
  voidReason: { type: String, trim: true, default: undefined, maxlength: 500 },
  voidedAt: { type: Date, default: undefined },
  voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: undefined },
}, { timestamps: true });

// One charge per unit and concept in a run, voided ones included: a resumed or repeated issue never
// creates a second one, nor revives a voided one
chargeSchema.index(
  { runId: 1, unitId: 1, conceptId: 1 },
  { unique: true, partialFilterExpression: { runId: { $type: 'objectId' } } },
);
// The opening balance of a unit becomes one live charge; once voided, it may be charged again
chargeSchema.index(
  { unitId: 1 },
  {
    unique: true,
    name: 'opening_balance_once',
    partialFilterExpression: { origin: 'opening_balance', status: { $in: ['pending', 'partial', 'paid'] } },
  },
);
chargeSchema.index({ companyId: 1, unitId: 1, status: 1 });
chargeSchema.index({ companyId: 1, period: 1 });
chargeSchema.index({ companyId: 1, conceptId: 1, period: 1 });
chargeSchema.index({ companyId: 1, sourceConceptId: 1 }, { partialFilterExpression: { sourceConceptId: { $type: 'objectId' } } });

export default mongoose.model('Charge', chargeSchema);
