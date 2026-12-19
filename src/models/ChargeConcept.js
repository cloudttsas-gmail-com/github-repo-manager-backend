import mongoose from 'mongoose';

export const CONCEPT_KINDS = ['ordinary', 'contingency_fund', 'extraordinary', 'retroactive', 'parking', 'other'];
export const AMOUNT_MODES = ['coefficient', 'per_unit', 'by_group', 'equal', 'quantity'];
export const GROUP_BY = ['unitType', 'block'];
export const RECURRENCES = ['monthly', 'once', 'installments'];
export const ROUND_TO = [1, 100, 1000];
export const MAX_DUE_DAY = 28;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const isMonth = (value) => value === null || value === undefined || MONTH.test(value);
const monthField = { type: String, validate: { validator: isMonth, message: 'El mes debe tener la forma AAAA-MM' } };
const isPesos = (value) => value === null || value === undefined || (Number.isInteger(value) && value >= 0);
const pesos = { type: Number, default: null, validate: { validator: isPesos, message: 'El valor debe ser en pesos enteros' } };
const isDueDay = (value) => value === 'last' || (Number.isInteger(value) && value >= 1 && value <= MAX_DUE_DAY);
const id = { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', required: true };

/**
 * The amounts of a concept from a month on. A raise adds a rate (it never edits an old one), so the
 * charges already issued keep their values and the retroactive comes from comparing rates.
 */
const rateSchema = new mongoose.Schema({
  from: { ...monthField, required: true },
  amountMode: { type: String, enum: AMOUNT_MODES, required: true },
  // coefficient: budget of the month (or the whole amount, for once and installments) split by coefficient
  totalBudget: pesos,
  equalAmount: pesos,
  // quantity: price of each one (parking lot, storage room)
  unitPrice: pesos,
  groupBy: { type: String, enum: GROUP_BY, default: undefined },
  groupAmounts: [new mongoose.Schema({ group: { type: String, trim: true, required: true }, amount: { ...pesos, required: true } }, { _id: false })],
  unitAmounts: [new mongoose.Schema({ unitId: id, amount: { ...pesos, required: true } }, { _id: false })],
}, { _id: false });

const earlyPaymentSchema = new mongoose.Schema({
  mode: { type: String, enum: ['amount', 'percent'], required: true },
  value: {
    type: Number,
    required: true,
    min: 0,
    validate: {
      validator(value) { return this.mode !== 'percent' || value <= 100; },
      message: 'El porcentaje de descuento no puede pasar de 100',
    },
  },
  // Last day of the month (calendar) or n-th business day to pay with the discount; never after the due day
  untilDay: {
    type: Number,
    required: true,
    min: 1,
    max: MAX_DUE_DAY,
    validate: { validator: Number.isInteger, message: 'El día debe ser un número entero' },
  },
  dayType: { type: String, enum: ['calendar', 'business'], default: 'calendar' },
  // Only units that owe nothing overdue get the discount
  requiresNoDebt: { type: Boolean, default: true },
}, { _id: false });

/**
 * A charge of a residential complex: administration, contingency fund, an extraordinary fee, a parking
 * lot… Each one has its way of computing the amount (rates), the units it applies to (scope), when it
 * charges (recurrence) and its payment conditions. Amounts are computed by chargeAmounts.service.js.
 */
const chargeConceptSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  name: { type: String, trim: true, required: true, maxlength: 80 },
  kind: { type: String, enum: CONCEPT_KINDS, required: true },
  rates: {
    type: [rateSchema],
    validate: { validator: (rates) => rates.length > 0, message: 'El cobro necesita un valor' },
  },
  unitQuantities: [new mongoose.Schema({
    unitId: id,
    quantity: { type: Number, required: true, min: 0, validate: { validator: Number.isInteger, message: 'La cantidad debe ser un número entero' } },
  }, { _id: false })],
  // Empty lists mean every active unit; kinds defaults to apartments, houses and shops
  scope: {
    blocks: [{ type: String, trim: true }],
    unitTypes: [{ type: String, trim: true }],
    kinds: [{ type: String }],
    unitIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit' }],
    excludedUnitIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit' }],
  },
  recurrence: { type: String, enum: RECURRENCES, default: 'monthly' },
  // installments: the rate is the whole amount, split in this many months from startsOn
  installments: {
    type: Number,
    default: null,
    validate: {
      validator(value) {
        if (this.recurrence !== 'installments') return true;
        return Number.isInteger(value) && value >= 2 && value <= 120;
      },
      message: 'Las cuotas deben ser entre 2 y 120',
    },
  },
  startsOn: { ...monthField, required: true },
  endsOn: {
    ...monthField,
    default: null,
    validate: {
      validator(value) { return isMonth(value) && (value === null || value === undefined || !this.startsOn || value >= this.startsOn); },
      message: 'El mes final no puede ser antes del inicial',
    },
  },
  roundTo: { type: Number, enum: ROUND_TO, default: 1 },
  dueDay: {
    type: mongoose.Schema.Types.Mixed,
    default: 'last',
    validate: { validator: isDueDay, message: `El día de vencimiento debe ser entre 1 y ${MAX_DUE_DAY} o el último del mes` },
  },
  earlyPayment: { type: earlyPaymentSchema, default: null },
  causesLateInterest: { type: Boolean, default: true },
  // Assembly minutes that approved it; Operix keeps them, it does not check them
  approval: {
    date: { type: String, default: null },
    note: { type: String, trim: true, default: '', maxlength: 500 },
  },
  active: { type: Boolean, default: true },
  // A retroactive (created by a raise): the concept that was raised and, per unit, the difference it
  // charges for each month already issued
  sourceConceptId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChargeConcept', default: undefined },
  retroactiveFor: {
    type: [new mongoose.Schema({ unitId: id, period: { ...monthField, required: true }, amount: { ...pesos, required: true } }, { _id: false })],
    default: undefined,
  },
}, { timestamps: true });

// The discount day never goes after the due day (an n-th business day is never before calendar day n).
// Checked on the pair, so changing only dueDay is caught too
chargeConceptSchema.pre('validate', function untilDayBeforeDueDay() {
  const untilDay = this.earlyPayment?.untilDay;
  if (Number.isInteger(untilDay) && Number.isInteger(this.dueDay) && untilDay > this.dueDay) {
    this.invalidate('earlyPayment.untilDay', 'El día del descuento no puede pasar del vencimiento', untilDay);
  }
});

// Rates only grow: each one from the concept's start on, never before the one before. Two rates of the
// same month are allowed (a later raise of that month); the last one appended rules
chargeConceptSchema.pre('validate', function ratesInOrder() {
  (this.rates || []).forEach((rate, i) => {
    if (!rate?.from) return;
    if (this.startsOn && rate.from < this.startsOn) {
      this.invalidate(`rates.${i}.from`, 'Un valor no puede regir antes de que empiece el cobro', rate.from);
    } else if (i > 0 && this.rates[i - 1]?.from && rate.from < this.rates[i - 1].from) {
      this.invalidate(`rates.${i}.from`, 'Un valor no puede regir antes del anterior', rate.from);
    }
  });
});

chargeConceptSchema.index({ companyId: 1, active: 1 });

export default mongoose.model('ChargeConcept', chargeConceptSchema);
