import mongoose from 'mongoose';

/** A quota cancelled when its contract was terminated: it owes nothing and is never overdue. */
export const QUOTA_CANCELLED = 'anulada';
/** Statuses of a quota that still owes money. */
export const UNPAID_QUOTA_STATUSES = ['pendiente', 'mora'];
/** Quota concepts that are charges, not price installments, and their label. */
export const QUOTA_CONCEPT_LABELS = { lot_transfer_fee: 'Gastos administrativos por traslado de lote' };
/** Statuses that owe nothing: paid, or cancelled with its contract. */
export const SETTLED_QUOTA_STATUSES = ['pagado', QUOTA_CANCELLED];

const quotaSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
    index: true,
  },
  contract: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: 'Contract', 
    required: true,
  },
  number: Number,
  type: { 
    type: String, 
    enum: ['inicial', 'normal'], 
    default: 'normal',
  },
  value: Number,
  dueDate: Date,
  status: { 
    type: String, 
    enum: ['pendiente', 'pagado', 'mora', QUOTA_CANCELLED], 
    default: 'pendiente',
  },
  paymentCapture: String,
  paymentBank: String,
  paymentMethod: String,
  paymentDate: Date,
  paymentObservations: String,
  amountPaid: Number,
  receiptUrl: String,
  receiptNumber: { type: Number, index: true },
  excelRowId: Number,
  // A charge that is not part of the price (it is still owed and collected like a quota):
  // lot_transfer_fee = administrative fee of a lot transfer (contract clause)
  concept: { type: String, enum: ['lot_transfer_fee'] },
  // The one quota the contract fixes at another value (e.g. the last one). Every other quota keeps the
  // contract's value: a difference is never spread among them
  special: { type: Boolean, default: undefined },
  specialNote: { type: String, trim: true },
  // Part of the seller bonus this quota took: its agreed value is value + bonusDiscount (planBonus.service)
  bonusDiscount: { type: Number, default: undefined },
  bonusNote: { type: String, trim: true },
  // «Corregir valor pagado»: each hand correction of amountPaid, with who made it and why
  paidAmountCorrections: [{
    _id: false,
    from: Number,
    to: Number,
    reason: { type: String, trim: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    at: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

quotaSchema.index({ tenantId: 1, companyId: 1 });
quotaSchema.index({ contract: 1 });
quotaSchema.index({ status: 1 });
quotaSchema.index({ dueDate: 1 });
quotaSchema.index({ companyId: 1, status: 1, dueDate: 1 });
quotaSchema.index({ companyId: 1, receiptNumber: 1 });

export default mongoose.model('Quota', quotaSchema);
