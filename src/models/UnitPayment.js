import mongoose from 'mongoose';

export const UNIT_PAYMENT_METHODS = ['transfer', 'consignment', 'cash', 'card', 'other'];
export const UNIT_PAYMENT_STATUSES = ['approved', 'reversed'];

const isPesos = { validator: (value) => Number.isInteger(value) && value >= 0, message: 'El valor debe ser en pesos enteros' };
const pesos = (fields = {}) => ({ type: Number, default: 0, validate: isPesos, ...fields });

/**
 * A payment of a unit of a residential complex, registered by the administration. It is applied
 * when registered (paymentAllocation.service.js): each entry of `applied` says what it paid on a
 * charge (interest, capital and the early payment discount it earned). What was left over is
 * `creditRemaining`, used by the next issued month as new entries of `applied` (`fromCredit`). A
 * payment is never deleted: it is reversed, which undoes every one of its entries.
 */
const appliedSchema = new mongoose.Schema({
  chargeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Charge', required: true },
  capital: pesos(),
  interest: pesos(),
  discount: pesos(),
  // When it was applied: the payment's date, or the issue that used its credit
  at: { type: Date, required: true },
  fromCredit: { type: Boolean, default: false },
  // The month whose issue used the credit
  runId: { type: mongoose.Schema.Types.ObjectId, ref: 'BillingRun', default: undefined },
}, { _id: false });

const unitPaymentSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  unitId: { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', required: true },
  // The unit's billing contact when it was registered; null when it had none
  clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  amount: pesos({ required: true, default: undefined }),
  // The day it was paid (12:00 Bogotá), which may be before the day it is registered
  paidAt: { type: Date, required: true },
  method: { type: String, enum: UNIT_PAYMENT_METHODS, default: 'transfer' },
  bank: { type: String, trim: true, default: '', maxlength: 120 },
  reference: { type: String, trim: true, default: '', maxlength: 120 },
  voucherUrl: { type: String, trim: true, default: '', maxlength: 500 },
  note: { type: String, trim: true, default: '', maxlength: 500 },
  source: { type: String, enum: ['manual'], default: 'manual' },
  status: { type: String, enum: UNIT_PAYMENT_STATUSES, default: 'approved' },
  // Consecutive of the company's receipts (Counter 'RECEIPT'), taken in the transaction that registers
  // it; kept when the payment is reversed
  receiptNumber: { type: String, default: null },
  // Charges the owner asked to pay first (Código Civil, art. 1654)
  firstChargeIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  applied: { type: [appliedSchema], default: [] },
  creditRemaining: pesos(),
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: null },
  reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: undefined },
  reversedAt: { type: Date, default: undefined },
  reverseReason: { type: String, trim: true, default: undefined, maxlength: 500 },
}, { timestamps: true });

unitPaymentSchema.index({ companyId: 1, unitId: 1, paidAt: -1 });
unitPaymentSchema.index({ companyId: 1, paidAt: -1 });
// The credit of a unit: approved payments with something left
unitPaymentSchema.index({ unitId: 1, creditRemaining: 1 }, { partialFilterExpression: { status: 'approved', creditRemaining: { $gt: 0 } } });
unitPaymentSchema.index({ 'applied.chargeId': 1 });
// A receipt number is never given twice in a complex
unitPaymentSchema.index({ companyId: 1, receiptNumber: 1 }, { unique: true, partialFilterExpression: { receiptNumber: { $type: 'string' } } });

export default mongoose.model('UnitPayment', unitPaymentSchema);
