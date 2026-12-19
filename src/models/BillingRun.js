import mongoose from 'mongoose';
import { CHARGE_KINDS } from './Charge.js';

export const RUN_STATUSES = ['draft', 'issuing', 'issued', 'voided'];

const lineSchema = new mongoose.Schema({
  unitId: { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', required: true },
  unitLabel: { type: String, default: '' },
  conceptId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChargeConcept', required: true },
  conceptName: { type: String, required: true },
  kind: { type: String, enum: CHARGE_KINDS, required: true },
  clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  amount: { type: Number, required: true },
  dueDate: { type: Date, required: true },
  discount: {
    type: new mongoose.Schema({ amount: Number, until: Date, requiresNoDebt: Boolean }, { _id: false }),
    default: null,
  },
  causesLateInterest: { type: Boolean, default: true },
  sourceConceptId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChargeConcept', default: undefined },
  retroactiveFor: { type: [new mongoose.Schema({ period: String, amount: Number }, { _id: false })], default: undefined },
}, { _id: false });

/**
 * The charges of one month of a residential complex. A draft keeps its lines (what each unit will pay
 * for each concept) until it is issued; issuing creates one Charge per line and can be resumed if it
 * stops halfway. Only one run per month is active at a time (`activeKey`); voiding it frees the month.
 */
const billingRunSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  // 'YYYY-MM' of Bogotá
  period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
  status: { type: String, enum: RUN_STATUSES, default: 'draft' },
  lines: [lineSchema],
  totals: { amount: { type: Number, default: 0 }, units: { type: Number, default: 0 } },
  // When the lines started to be computed (before the concepts were read): a concept changed after it
  // makes the draft stale
  draftedAt: { type: Date, default: null },
  // Last change of a concept seen by this draft (written in the concept's transaction): the issue only
  // claims a draft whose staleAt is not after draftedAt, so a change and an issue never cross
  staleAt: { type: Date, default: null },
  // When an issue last claimed the run: an `issuing` run older than a few minutes stopped halfway
  issuingAt: { type: Date, default: null },
  draftedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: null },
  // Drafted by the monthly scheduler instead of a person
  automatic: { type: Boolean, default: false },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: null },
  issuedAt: { type: Date, default: null },
  voidReason: { type: String, trim: true, default: undefined },
  voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount', default: undefined },
  voidedAt: { type: Date, default: undefined },
  // `${companyId}:${period}` while the run is not voided; removed when it is
  activeKey: { type: String, default: undefined },
}, { timestamps: true });

billingRunSchema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } });
billingRunSchema.index({ companyId: 1, period: -1 });

export default mongoose.model('BillingRun', billingRunSchema);
