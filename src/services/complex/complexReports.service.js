import Charge from '../../models/Charge.js';
import UnitPayment from '../../models/UnitPayment.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import UnitResident from '../../models/UnitResident.js';
import Client from '../../models/Client.js';
import AppError from '../../utils/AppError.js';
import { bogotaYmd, bogotaMonth, bogotaRange } from '../../utils/dates.js';
import { scopeOf } from './units.service.js';
import { unitLabel, unitName } from './concepts.service.js';
import { dayOf } from './chargeInterest.service.js';
import { interestTerms } from './unitPayments.service.js';
import {
  figuresOf, owedOf, METHOD_LABELS,
} from './unitStatement.service.js';

/**
 * The figures of a residential complex as a whole: the summary of its home screen, the overdue debt by
 * age and the collections of a range of days. Read only. Each unit's figures come from figuresOf, the
 * same function behind GET /units/:id and its statement, so the totals here are always the sum of what
 * each unit shows. Every report reads the whole complex in a fixed number of queries (no query per
 * unit); a complex has at most a thousand units.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const idOf = (value) => String(value?._id ?? value);
const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const LABEL_ORDER = { numeric: true, sensitivity: 'base' };

export const AGING_BUCKETS = [
  { key: 'days1to30', label: '1 a 30 días', upTo: 30 },
  { key: 'days31to60', label: '31 a 60 días', upTo: 60 },
  { key: 'days61to90', label: '61 a 90 días', upTo: 90 },
  { key: 'over90', label: 'Más de 90 días', upTo: Infinity },
];

/** The bucket of a debt overdue `days` Bogotá days (1 or more). */
export const agingBucketOf = (days) => AGING_BUCKETS.find((b) => days <= b.upTo).key;

const daysBetween = (fromYmd, toYmd) => Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS);

const groupBy = (rows, key) => {
  const map = new Map();
  rows.forEach((row) => {
    const k = idOf(row[key]);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  });
  return map;
};

const CHARGE_FIELDS = 'unitId conceptName kind period amount paidAmount interestPaid discountApplied dueDate causesLateInterest origin status';
const PAYMENT_FIELDS = 'unitId status paidAt applied creditRemaining';

/**
 * Every unit of the complex with its figures on `today` (figuresOf): its live charges and approved
 * payments, read in one query each. Voided charges and reversed payments are left out, as figuresOf
 * does.
 */
const complexFigures = async (scope, today) => {
  const [units, charges, payments, terms] = await Promise.all([
    PropertyUnit.find(scopeOf(scope)).select('block number kind openingBalance openingBalanceChargeId').lean(),
    Charge.find({ ...scopeOf(scope), status: { $ne: 'voided' } }).select(CHARGE_FIELDS).lean(),
    UnitPayment.find({ ...scopeOf(scope), status: 'approved' }).select(PAYMENT_FIELDS).sort({ paidAt: 1, createdAt: 1, _id: 1 }).lean(),
    interestTerms(scope),
  ]);
  const chargesOf = groupBy(charges, 'unitId');
  const paymentsOf = groupBy(payments, 'unitId');
  return units.map((unit) => ({
    unit,
    figures: figuresOf({
      scope, unit, charges: chargesOf.get(idOf(unit._id)) || [], payments: paymentsOf.get(idOf(unit._id)) || [], terms, today,
    }),
  }));
};

/**
 * The home screen of a complex on `now` (its Bogotá day and month):
 * - `collectedThisMonth`: the money received this month, Σ amount of the approved payments paid
 *   (paidAt) in the month. A credit used later is not collected again; a discount is not money.
 * - `issuedThisMonth`: Σ amount of the live charges of the month (period), from runs or by hand. The
 *   opening balance is debt brought from before, not issued.
 * - `balance`: the capital owed, Σ balance of the units (the sum of their statements).
 * - `overdue`: Σ overdue of the units (capital due before today plus the interest owed).
 * - `interestOwed`: Σ late interest owed.
 * - `pending`: the capital owed that is not due yet; `overdue + pending = balance + interestOwed`.
 * - `unitsOverdue`: units with something overdue. `credit`: Σ credit of the units.
 * Voided charges and reversed payments never count. `missingUsury`/`staleUsury` warn that some
 * interest may be incomplete.
 */
export const getBusinessSummary = async (scope, now = new Date()) => {
  const today = bogotaYmd(now);
  const month = today.slice(0, 7);
  const { start, end } = bogotaMonth(now);
  const [all, collected, issued] = await Promise.all([
    complexFigures(scope, today),
    UnitPayment.find({ ...scopeOf(scope), status: 'approved', paidAt: { $gte: start, $lt: end } }).select('amount').lean(),
    Charge.find({
      ...scopeOf(scope), period: month, status: { $ne: 'voided' }, origin: { $in: ['run', 'manual'] },
    }).select('amount').lean(),
  ]);
  const figures = all.map((u) => u.figures);
  const balance = sum(figures, (f) => f.balance);
  const overdue = sum(figures, (f) => f.overdue);
  const interestOwed = sum(figures, (f) => f.interestOwed);
  return {
    asOf: today,
    month,
    collectedThisMonth: sum(collected, (p) => p.amount),
    issuedThisMonth: sum(issued, (c) => c.amount),
    overdue,
    pending: balance + interestOwed - overdue,
    balance,
    interestOwed,
    unitsOverdue: figures.filter((f) => f.overdue > 0).length,
    credit: sum(figures, (f) => f.credit),
    missingUsury: figures.some((f) => f.missingUsury),
    staleUsury: figures.some((f) => f.staleUsury),
  };
};

/** The name of the current billing contact of each unit: Map unitId → name. Two queries. */
const contactNames = async (scope, unitIds) => {
  if (!unitIds.length) return new Map();
  const links = await UnitResident.find({
    ...scopeOf(scope), unitId: { $in: unitIds }, isBillingContact: true, to: null,
  }).select('unitId clientId').lean();
  const people = await Client.find({ ...scopeOf(scope), _id: { $in: links.map((l) => l.clientId) } }).select('name').lean();
  const nameOf = new Map(people.map((p) => [idOf(p._id), p.name]));
  return new Map(links.map((l) => [idOf(l.unitId), nameOf.get(idOf(l.clientId)) || '']));
};

const emptyBuckets = () => Object.fromEntries([...AGING_BUCKETS.map((b) => [b.key, 0]), ['total', 0]]);

/**
 * The overdue debt of the complex on `now` by age, one row per unit that owes something overdue. Each
 * charge goes to the bucket of the Bogotá days since its due day (1-30, 31-60, 61-90, more than 90)
 * with its overdue capital plus its interest owed, so a row's `total` is the unit's `overdue` and
 * `totals.total` is the summary's. Rows by unit label.
 */
export const overdueReport = async (scope, now = new Date()) => {
  const today = bogotaYmd(now);
  const all = await complexFigures(scope, today);
  const owing = all.filter((u) => u.figures.overdue > 0);
  const names = await contactNames(scope, owing.map((u) => u.unit._id));
  const totals = emptyBuckets();
  const rows = owing.map(({ unit, figures }) => {
    const row = {
      unitId: idOf(unit._id), unitLabel: unitLabel(unit), unitName: unitName(unit), contactName: names.get(idOf(unit._id)) || '', ...emptyBuckets(),
    };
    figures.live.forEach((charge) => {
      const due = dayOf(charge.dueDate);
      const open = charge.status === 'pending' || charge.status === 'partial';
      const amount = (open && due < today ? owedOf(charge) : 0) + (figures.interest.get(idOf(charge._id))?.owed || 0);
      if (!amount) return;
      const bucket = agingBucketOf(Math.max(1, daysBetween(due, today)));
      row[bucket] += amount;
      row.total += amount;
    });
    Object.keys(totals).forEach((key) => { totals[key] += row[key]; });
    return row;
  }).sort((a, b) => a.unitLabel.localeCompare(b.unitLabel, 'es', LABEL_ORDER));
  return {
    asOf: today, buckets: AGING_BUCKETS.map(({ key, label }) => ({ key, label })), rows, totals, unitsOverdue: rows.length,
  };
};

const readDay = (value, label) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DAY.test(value) || Number.isNaN(Date.parse(`${value}T12:00:00Z`))
    || new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new AppError(`${label} no es válida (AAAA-MM-DD)`, 400);
  }
  return value;
};

/**
 * The approved payments paid (paidAt) from `from` to `to`, Bogotá days both included (by default the
 * current month up to today), oldest first: one row per payment with its receipt, unit, person, method
 * and amount, split in the capital and interest it paid that day and the credit it left (amount −
 * capital − interest). A credit used later is not a new collection and a discount is not money, so
 * neither is here. Reversed payments are left out.
 */
export const collectionsReport = async (scope, query = {}, now = new Date()) => {
  const today = bogotaYmd(now);
  const from = readDay(query.from, 'La fecha inicial') || `${today.slice(0, 7)}-01`;
  const to = readDay(query.to, 'La fecha final') || today;
  if (from > to) throw new AppError('La fecha final no puede ser anterior a la inicial', 400);
  const { start, end } = bogotaRange({ from, to }, now);
  const payments = await UnitPayment.find({ ...scopeOf(scope), status: 'approved', paidAt: { $gte: start, $lt: end } })
    .select('receiptNumber paidAt unitId clientId method amount applied')
    .sort({ paidAt: 1, createdAt: 1, _id: 1 })
    .lean();
  const [units, people] = await Promise.all([
    PropertyUnit.find({ ...scopeOf(scope), _id: { $in: [...new Set(payments.map((p) => idOf(p.unitId)))] } }).select('block number').lean(),
    Client.find({ ...scopeOf(scope), _id: { $in: [...new Set(payments.filter((p) => p.clientId).map((p) => idOf(p.clientId)))] } }).select('name').lean(),
  ]);
  const labelOf = new Map(units.map((u) => [idOf(u._id), unitLabel(u)]));
  const unitNameOf = new Map(units.map((u) => [idOf(u._id), unitName(u)]));
  const nameOf = new Map(people.map((p) => [idOf(p._id), p.name]));
  const rows = payments.map((p) => {
    const own = (p.applied || []).filter((e) => !e.fromCredit);
    const capital = sum(own, (e) => e.capital || 0);
    const interest = sum(own, (e) => e.interest || 0);
    return {
      paymentId: idOf(p._id),
      receiptNumber: p.receiptNumber || '',
      paidAt: dayOf(p.paidAt),
      unitId: idOf(p.unitId),
      unitLabel: labelOf.get(idOf(p.unitId)) || '',
      unitName: unitNameOf.get(idOf(p.unitId)) || '',
      personName: p.clientId ? nameOf.get(idOf(p.clientId)) || '' : '',
      method: p.method,
      methodLabel: METHOD_LABELS[p.method] || p.method,
      amount: p.amount,
      capital,
      interest,
      credit: Math.max(0, p.amount - capital - interest),
    };
  });
  return {
    from,
    to,
    rows,
    totals: {
      count: rows.length,
      amount: sum(rows, (r) => r.amount),
      capital: sum(rows, (r) => r.capital),
      interest: sum(rows, (r) => r.interest),
      credit: sum(rows, (r) => r.credit),
    },
  };
};
