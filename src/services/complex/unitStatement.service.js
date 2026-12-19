import mongoose from 'mongoose';
import Charge, { OPEN_CHARGE_STATUSES } from '../../models/Charge.js';
import UnitPayment from '../../models/UnitPayment.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import UnitResident from '../../models/UnitResident.js';
import Client from '../../models/Client.js';
import Company from '../../models/Company.js';
import { getNextSequence } from '../../models/Counter.js';
import AppError from '../../utils/AppError.js';
import { issuerOf } from '../../utils/agency.js';
import { bogotaYmd, monthText } from '../../utils/dates.js';
import { findUnit, scopeOf } from './units.service.js';
import { unitLabel } from './concepts.service.js';
import { openingBalanceChargesOf } from './billingRuns.service.js';
import { chargeInterest, dayOf } from './chargeInterest.service.js';
import { interestTerms } from './unitPayments.service.js';

/**
 * What a unit of a residential complex owes and has paid: its standing (balance, overdue and credit,
 * shown in its detail), its account statement and the receipt of each payment. Read only, except for
 * the receipt number of a payment registered before receipts existed.
 */

const PAYMENT_NOT_FOUND = 'No encontramos ese pago';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const METHOD_LABELS = {
  transfer: 'Transferencia', consignment: 'Consignación', cash: 'Efectivo', card: 'Tarjeta', other: 'Otro',
};

const idOf = (value) => String(value?._id ?? value);
const owedOf = (c) => Math.max(0, c.amount - c.paidAmount - c.discountApplied);
const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const plain = (doc) => (typeof doc?.toObject === 'function' ? doc.toObject() : doc);

/** Every charge (voided ones too) and payment (reversed ones too) of a unit. */
const ledgerOf = async (scope, unitId) => {
  const charges = await Charge.find({ ...scopeOf(scope), unitId }).lean();
  const payments = await UnitPayment.find({ ...scopeOf(scope), unitId }).sort({ paidAt: 1, createdAt: 1, _id: 1 }).lean();
  return { charges, payments };
};

/**
 * The figures of a unit on `today`: `balance` (what it owes on its charges and its opening balance not
 * charged yet, as unitView), `overdue` (the capital of what was due before today plus the interest owed
 * today), `interestOwed` and `credit` (Σ creditRemaining of its approved payments). `live` are its
 * live charges (with the pending opening balance as a charge of its own) and `interest` their
 * chargeInterest on `today`.
 */
const figuresOf = ({
  scope, unit, charges, payments, terms, today,
}) => {
  const live = [...charges.filter((c) => c.status !== 'voided'), ...openingBalanceChargesOf(scope, [plain(unit)]).map((c) => ({ ...c, pending: true }))];
  const approved = payments.filter((p) => p.status === 'approved');
  const interest = chargeInterest({
    charges: live, payments: approved, asOf: today, ...terms,
  });
  const open = live.filter((c) => OPEN_CHARGE_STATUSES.includes(c.status));
  const interestOwed = sum(live, (c) => interest.get(idOf(c._id))?.owed || 0);
  return {
    live,
    interest,
    balance: sum(open, owedOf),
    overdue: sum(open.filter((c) => dayOf(c.dueDate) < today), owedOf) + interestOwed,
    interestOwed,
    credit: sum(approved, (p) => p.creditRemaining || 0),
  };
};

/** `{ balance, overdue, interestOwed, credit }` of a unit today (its detail). */
export const unitStanding = async (scope, unit) => {
  const [terms, ledger] = await Promise.all([interestTerms(scope), ledgerOf(scope, unit._id)]);
  const {
    balance, overdue, interestOwed, credit,
  } = figuresOf({
    scope, unit, ...ledger, terms, today: bogotaYmd(),
  });
  return {
    balance, overdue, interestOwed, credit,
  };
};

/** The credit of several units: Map unitId → pesos. One aggregate. */
export const unitCredits = async (scope, unitIds) => {
  if (!unitIds.length) return new Map();
  const oid = (value) => new mongoose.Types.ObjectId(String(value));
  const rows = await UnitPayment.aggregate([
    {
      $match: {
        unitId: { $in: unitIds.map(oid) }, status: 'approved', creditRemaining: { $gt: 0 }, tenantId: oid(scope.tenantId), companyId: oid(scope.companyId),
      },
    },
    { $group: { _id: '$unitId', credit: { $sum: '$creditRemaining' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.credit]));
};

/** The unit's current billing contact: `{ name, idNumber }`, or null. */
const contactOf = async (scope, unitId) => {
  const link = await UnitResident.findOne({ ...scopeOf(scope), unitId, isBillingContact: true, to: null }).select('clientId').lean();
  if (!link) return null;
  return Client.findOne({ _id: link.clientId, ...scopeOf(scope) }).select('name idNumber').lean();
};

/** Who issues the documents: the complex, with its NIT and logo when it has them. */
const issuerOfScope = async (scope) => {
  const company = await Company.findOne({ _id: scope.companyId, tenantId: scope.tenantId }).select('tenantId name nit address phone email logo').lean();
  const issuer = await issuerOf(company);
  return {
    name: issuer.name, nit: issuer.nit, address: issuer.address, phone: issuer.phone, logo: issuer.logo,
  };
};

const withoutLogo = ({ logo, ...issuer }) => issuer;

// ---------------------------------------------------------------- statement

const readDay = (value, label) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DAY.test(value) || Number.isNaN(new Date(`${value}T12:00:00Z`).getTime())) {
    throw new AppError(`${label} no es válida (AAAA-MM-DD)`, 400);
  }
  return value;
};

/** The day a charge enters the statement: when it was created or its due day, whichever came first. */
const chargeDay = (charge) => {
  const due = dayOf(charge.dueDate);
  if (!charge.createdAt) return due;
  const created = dayOf(charge.createdAt);
  return created < due ? created : due;
};

const chargeRow = (charge, interest) => {
  const voided = charge.status === 'voided';
  const pendingOpening = !!charge.pending;
  return {
    _id: pendingOpening ? null : idOf(charge._id),
    conceptName: charge.conceptName,
    kind: charge.kind,
    origin: charge.origin,
    period: charge.period,
    periodText: monthText(charge.period),
    date: chargeDay(charge),
    dueDate: dayOf(charge.dueDate),
    amount: charge.amount,
    paid: charge.paidAmount || 0,
    discount: charge.discountApplied || 0,
    interestPaid: charge.interestPaid || 0,
    interestOwed: voided ? 0 : (interest.get(idOf(charge._id))?.owed || 0),
    owed: voided ? 0 : owedOf(charge),
    status: charge.status,
    voidReason: charge.voidReason,
    pendingOpeningBalance: pendingOpening || undefined,
    canVoid: !voided && !pendingOpening && !(charge.paidAmount > 0) && !(charge.interestPaid > 0) && !(charge.discountApplied > 0),
  };
};

const entryRow = (entry, chargeById) => {
  const charge = chargeById.get(idOf(entry.chargeId));
  return {
    chargeId: idOf(entry.chargeId),
    conceptName: charge?.conceptName || '',
    period: charge?.period || '',
    capital: entry.capital || 0,
    interest: entry.interest || 0,
    discount: entry.discount || 0,
    at: dayOf(entry.at),
    fromCredit: !!entry.fromCredit,
  };
};

const paymentRow = (payment, chargeById) => ({
  _id: idOf(payment._id),
  receiptNumber: payment.receiptNumber,
  paidAt: dayOf(payment.paidAt),
  amount: payment.amount,
  method: payment.method,
  methodLabel: METHOD_LABELS[payment.method] || payment.method,
  bank: payment.bank,
  reference: payment.reference,
  status: payment.status,
  creditRemaining: payment.creditRemaining || 0,
  reverseReason: payment.reverseReason,
  applied: (payment.applied || []).map((e) => entryRow(e, chargeById)),
});

/**
 * The movements of the statement, oldest first, with the running balance. A charge adds its amount; a
 * payment takes off the capital and discount it applied that day (its interest is shown, not added:
 * the balance is the capital owed, as in the unit's detail); a credit used later is a movement of its
 * own on that day. Voided charges and reversed payments are listed without changing the balance.
 */
const movementsOf = (chargeRows, paymentRows) => {
  const rows = [];
  chargeRows.forEach((c) => rows.push({
    date: c.date,
    order: 0,
    type: 'charge',
    chargeId: c._id,
    description: [c.conceptName, c.periodText].filter(Boolean).join(' · '),
    charged: c.status === 'voided' ? 0 : c.amount,
    credited: 0,
    voided: c.status === 'voided' || undefined,
  }));
  paymentRows.forEach((p) => {
    const reversed = p.status === 'reversed';
    const own = p.applied.filter((e) => !e.fromCredit);
    rows.push({
      date: p.paidAt,
      order: 1,
      type: 'payment',
      paymentId: p._id,
      receiptNumber: p.receiptNumber,
      description: `Pago${p.receiptNumber ? ` · recibo ${p.receiptNumber}` : ''}`,
      amount: p.amount,
      interest: reversed ? 0 : sum(own, (e) => e.interest),
      discount: reversed ? 0 : sum(own, (e) => e.discount),
      toCredit: reversed ? 0 : p.amount - sum(own, (e) => e.capital + e.interest),
      charged: 0,
      credited: reversed ? 0 : sum(own, (e) => e.capital + e.discount),
      reversed: reversed || undefined,
    });
    if (reversed) return;
    const days = new Map();
    p.applied.filter((e) => e.fromCredit).forEach((e) => days.set(e.at, [...(days.get(e.at) || []), e]));
    days.forEach((entries, day) => rows.push({
      date: day,
      order: 2,
      type: 'credit',
      paymentId: p._id,
      receiptNumber: p.receiptNumber,
      description: `Saldo a favor aplicado${p.receiptNumber ? ` · recibo ${p.receiptNumber}` : ''}`,
      interest: sum(entries, (e) => e.interest),
      discount: sum(entries, (e) => e.discount),
      charged: 0,
      credited: sum(entries, (e) => e.capital + e.discount),
    }));
  });
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));
  let balance = 0;
  return rows.map(({ order, ...row }) => {
    balance += row.charged - row.credited;
    return { ...row, balance };
  });
};

/**
 * The account statement of a unit: every charge (voided ones and the opening balance included, with
 * `canVoid` when nothing was paid nor discounted on it), every payment with its receipt and applied
 * entries, and the movements with their running balance. `from`/`to` (YYYY-MM-DD, both included)
 * limit the charges, payments and movements; the balance before `from` is `openingBalance`. Without
 * them `totals.balance` is the unit's balance. `current` is the unit's standing today.
 */
export const unitStatement = async (scope, unitId, query = {}) => {
  const from = readDay(query.from, 'La fecha inicial');
  const to = readDay(query.to, 'La fecha final');
  if (from && to && from > to) throw new AppError('La fecha final no puede ser anterior a la inicial', 400);
  const unit = await findUnit(scope, unitId);
  const [terms, ledger, contact, issuer] = await Promise.all([
    interestTerms(scope), ledgerOf(scope, unit._id), contactOf(scope, unit._id), issuerOfScope(scope),
  ]);
  const today = bogotaYmd();
  const figures = figuresOf({
    scope, unit, ...ledger, terms, today,
  });
  const voided = ledger.charges.filter((c) => c.status === 'voided');
  const allCharges = [...figures.live, ...voided];
  const chargeById = new Map(allCharges.map((c) => [idOf(c._id), c]));
  const chargeRows = allCharges.map((c) => chargeRow(c, figures.interest))
    .sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0));
  const paymentRows = ledger.payments.map((p) => paymentRow(p, chargeById));
  const all = movementsOf(chargeRows, paymentRows);

  const inRange = (day) => (!from || day >= from) && (!to || day <= to);
  const before = from ? all.filter((m) => m.date < from) : [];
  const openingBalance = before.length ? before[before.length - 1].balance : 0;
  const movements = all.filter((m) => inRange(m.date));
  const charged = sum(movements, (m) => m.charged);
  const credited = sum(movements, (m) => m.credited);
  return {
    unitId: idOf(unit._id),
    unitLabel: unitLabel(unit),
    contact: contact ? { name: contact.name, idNumber: contact.idNumber || '' } : null,
    issuer: withoutLogo(issuer),
    from,
    to,
    asOf: today,
    openingBalance,
    charges: chargeRows.filter((c) => inRange(c.date)),
    payments: paymentRows.filter((p) => inRange(p.paidAt)),
    movements,
    totals: {
      charged,
      credited,
      interestPaid: sum(movements.filter((m) => m.type !== 'charge'), (m) => m.interest || 0),
      balance: openingBalance + charged - credited,
    },
    current: {
      balance: figures.balance, overdue: figures.overdue, interestOwed: figures.interestOwed, credit: figures.credit,
    },
    logo: issuer.logo,
  };
};

// ---------------------------------------------------------------- receipt

/**
 * The receipt number of a payment registered before receipts existed: taken once, only if it still
 * has none (a concurrent request may give it one first; that number is the one kept).
 */
const ensureReceiptNumber = async (scope, payment) => {
  if (payment.receiptNumber) return payment.receiptNumber;
  const number = String(await getNextSequence(scope.companyId, scope.tenantId, 'RECEIPT'));
  const updated = await UnitPayment.findOneAndUpdate(
    { _id: payment._id, ...scopeOf(scope), receiptNumber: null },
    { $set: { receiptNumber: number } },
    { new: true },
  ).lean();
  if (updated) return updated.receiptNumber;
  return (await UnitPayment.findOne({ _id: payment._id, ...scopeOf(scope) }).select('receiptNumber').lean()).receiptNumber;
};

/**
 * What the receipt of a payment says: the complex, its number, the unit, the person, the day, how it
 * was paid, a line per charge it paid that day (capital, interest and discount; `total` is capital +
 * interest), the credit it left (amount − Σ total) and what the unit owes today. A reversed payment
 * keeps its number and says `voided`. A payment of another complex is a 404. `logo` is the complex's
 * logo, for the PDF only.
 */
export const paymentReceipt = async (scope, paymentId) => {
  if (!mongoose.isValidObjectId(paymentId)) throw new AppError(PAYMENT_NOT_FOUND, 404);
  const payment = await UnitPayment.findOne({ _id: paymentId, ...scopeOf(scope) }).lean();
  if (!payment) throw new AppError(PAYMENT_NOT_FOUND, 404);
  const receiptNumber = await ensureReceiptNumber(scope, payment);
  const chargeIds = [...new Set((payment.applied || []).map((e) => idOf(e.chargeId)))];
  const [unit, person, charges, issuer] = await Promise.all([
    PropertyUnit.findOne({ _id: payment.unitId, ...scopeOf(scope) }),
    payment.clientId ? Client.findOne({ _id: payment.clientId, ...scopeOf(scope) }).select('name idNumber').lean() : null,
    chargeIds.length ? Charge.find({ _id: { $in: chargeIds }, ...scopeOf(scope) }).select('conceptName period').lean() : [],
    issuerOfScope(scope),
  ]);
  const chargeById = new Map(charges.map((c) => [idOf(c._id), c]));
  const lineOf = (entry) => {
    const row = entryRow(entry, chargeById);
    return {
      chargeId: row.chargeId,
      conceptName: row.conceptName,
      period: row.period,
      periodText: monthText(row.period),
      capital: row.capital,
      interest: row.interest,
      discount: row.discount,
      total: row.capital + row.interest,
    };
  };
  const lines = (payment.applied || []).filter((e) => !e.fromCredit).map(lineOf);
  const linesTotal = sum(lines, (l) => l.total);
  const standing = unit ? await unitStanding(scope, unit) : { balance: 0 };
  return {
    _id: idOf(payment._id),
    receiptNumber,
    status: payment.status,
    voided: payment.status === 'reversed',
    reversedAt: payment.reversedAt ? dayOf(payment.reversedAt) : undefined,
    reverseReason: payment.reverseReason,
    paidAt: dayOf(payment.paidAt),
    amount: payment.amount,
    method: payment.method,
    methodLabel: METHOD_LABELS[payment.method] || payment.method,
    bank: payment.bank,
    reference: payment.reference,
    note: payment.note,
    unitId: idOf(payment.unitId),
    unitLabel: unit ? unitLabel(unit) : '',
    person: person ? { name: person.name, idNumber: person.idNumber || '' } : null,
    issuer: withoutLogo(issuer),
    lines,
    linesTotal,
    credit: Math.max(0, payment.amount - linesTotal),
    creditRemaining: payment.creditRemaining || 0,
    creditApplied: (payment.applied || []).filter((e) => e.fromCredit).map((e) => ({ ...lineOf(e), at: dayOf(e.at) })),
    balance: standing.balance,
    balanceAsOf: bogotaYmd(),
    logo: issuer.logo,
  };
};
