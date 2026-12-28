import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import UsuryRate from '../models/UsuryRate.js';
import { graceEndDay } from '../utils/businessDays.js';
import { resolveInterestPolicy, interestPolicyOf } from './interestPolicy.service.js';
import { isAppliedToQuotas } from './paymentApplication.service.js';
import { graceRules } from './businessCalendar.service.js';

/**
 * Late interest «a hoy», as each project settles it (interestPolicy.late). Computed when read: it is
 * never stored nor added to the capital balance. Simple interest on the pending balance of each
 * overdue quota, by stretches between its payments; the total is rounded to the peso once.
 * Spec: planes/2026-12-11-liquidacion-intereses-por-proyecto.md, 4.1.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_ZONE = 'America/Bogota';

/** YYYY-MM-DD in Bogotá of a date; a YYYY-MM-DD string stays as it is. */
const toDay = (value) => {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return new Date(value).toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
};
const utc = (ymd) => Date.parse(`${ymd}T00:00:00Z`);
const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / DAY_MS);
const shift = (ymd, days) => new Date(utc(ymd) + days * DAY_MS).toISOString().slice(0, 10);
const later = (a, b) => (a > b ? a : b);

const monthlyOfEA = (ea) => ((1 + ea / 100) ** (1 / 12) - 1) * 100;
const eaOfMonthly = (monthly) => ((1 + monthly / 100) ** 12 - 1) * 100;

/**
 * The usury (E.A.) in force on a day: its period, else the last known before it (stale), else null.
 * Periods are stored at noon in Bogotá of their first and last day.
 */
const usuryLookup = (usuryRates = []) => {
  const periods = usuryRates
    .map((rate) => ({ from: toDay(rate.validFrom), to: toDay(rate.validTo), usuryEA: rate.usuryEA }))
    .sort((a, b) => a.from.localeCompare(b.from));
  return (day) => {
    let last = null;
    for (const period of periods) {
      if (period.from > day) break;
      if (period.to >= day) return { usuryEA: period.usuryEA, stale: false };
      last = period;
    }
    return last ? { usuryEA: last.usuryEA, stale: true } : null;
  };
};

/**
 * Factor to multiply by base and days on one day: monthly30 → monthly % ÷ 100 ÷ 30; actual365 →
 * (1 + E.A.)^(1/365) − 1. Capped by that day's usury. null when it cannot be known.
 */
const dailyFactor = (late, usury) => {
  const usuryEA = usury?.usuryEA;
  if (late.rateMode === 'maxLegal' && !Number.isFinite(usuryEA)) return null;
  if (late.dayBasis === 'monthly30') {
    let monthly = late.rateMode === 'fixedMonthly' ? late.rateMonthly : monthlyOfEA(late.rateMode === 'fixed' ? late.rateEA : usuryEA);
    let capped = false;
    if (Number.isFinite(usuryEA) && monthly > monthlyOfEA(usuryEA)) { monthly = monthlyOfEA(usuryEA); capped = true; }
    return { factor: monthly / 100 / 30, monthly, capped };
  }
  let ea = late.rateMode === 'fixedMonthly' ? eaOfMonthly(late.rateMonthly) : (late.rateMode === 'fixed' ? late.rateEA : usuryEA);
  let capped = false;
  if (Number.isFinite(usuryEA) && ea > usuryEA) { ea = usuryEA; capped = true; }
  return { factor: (1 + ea / 100) ** (1 / 365) - 1, ea, capped };
};

/**
 * computeLateInterest and, in `raws`, the interest of each of its rows before rounding.
 */
const accrueLateInterest = ({ quotas = [], late, today, usuryRates = [], rules = {} }) => {
  const out = { enabled: Boolean(late?.enabled), asOf: today, total: 0, rows: [], capped: false, staleUsury: false, missingUsury: false };
  const raws = [];
  if (!out.enabled) return { result: out, raws };
  const usuryOn = usuryLookup(usuryRates);
  let raw = 0;

  for (const quota of quotas) {
    if (quota.type === 'inicial' && !late.onInitialQuota) continue;
    const value = Number(quota.value) || 0;
    const paid = Number(quota.amountPaid) || 0;
    const pending = value - paid;
    if (!quota.dueDate || pending <= 0) continue;

    // Last day without arrears, the days in arrears and the first day that is charged
    const due = toDay(quota.dueDate);
    const lastOnTime = late.shiftNonBusinessDue ? graceEndDay(due, rules) : due;
    const days = daysBetween(lastOnTime, today);
    if (days <= 0 || days <= (late.graceDays || 0)) continue;
    let from = late.graceMode === 'fromGraceEnd' ? shift(lastOnTime, late.graceDays || 0) : lastOnTime;
    if (late.startsOn && late.startsOn !== 'dueDate') from = later(from, shift(late.startsOn, -1));
    const chargedDays = Math.max(0, daysBetween(from, today));

    // Balance on each day: payments made after `from` lower it from the day after they were paid
    const dated = (quota.payments || [])
      .map((p) => ({ day: toDay(p.date), amount: Number(p.amount) || 0 }))
      .filter((p) => p.amount > 0 && p.day > from && p.day < today)
      .sort((a, b) => a.day.localeCompare(b.day));
    let balance = pending + dated.reduce((sum, p) => sum + p.amount, 0);

    // Stretches of equal balance and equal daily rate: base × factor × days, as the Excel does
    let quotaRaw = 0;
    let stretch = null;
    const close = () => {
      if (!stretch) return;
      // Same order of operations as the liquidator: balance × rate ÷ 30 × days
      quotaRaw += stretch.monthly !== undefined
        ? stretch.balance * (stretch.monthly / 100) / 30 * stretch.days
        : stretch.balance * stretch.factor * stretch.days;
      stretch = null;
    };
    let next = 0;
    for (let day = shift(from, 1); day <= today; day = shift(day, 1)) {
      const usury = usuryOn(day);
      if (usury?.stale) out.staleUsury = true;
      const rate = dailyFactor(late, usury);
      if (!rate) { out.missingUsury = true; close(); continue; }
      if (rate.capped) out.capped = true;
      if (stretch && stretch.factor === rate.factor && stretch.balance === balance) stretch.days += 1;
      else { close(); stretch = { balance, factor: rate.factor, monthly: rate.monthly, days: 1 }; }
      // A payment made on this day counts from the next one
      while (next < dated.length && dated[next].day === day) { close(); balance -= dated[next].amount; next += 1; }
    }
    close();

    raw += quotaRaw;
    raws.push(quotaRaw);
    out.rows.push({
      quotaId: quota._id, number: quota.number, type: quota.type || 'normal', dueDate: quota.dueDate,
      value, pending, days, chargedDays, interest: Math.round(quotaRaw),
    });
  }
  out.total = Math.round(raw);
  return { result: out, raws };
};

/**
 * Late interest of some quotas up to `today` (YYYY-MM-DD, Bogotá).
 * quotas: [{ _id, number, type, value, amountPaid, dueDate, payments: [{ date, amount }] }], where
 * payments are the dated amounts on that quota; amountPaid not covered by them is taken as paid
 * before the arrears. `late` is a resolved interestPolicy.late. Returns
 * { enabled, asOf, total, rows, capped, staleUsury, missingUsury }; each row has the days in arrears,
 * the days charged, the pending balance and the interest rounded to the peso.
 */
export const computeLateInterest = (args) => accrueLateInterest(args).result;

const percent = (value) => `${String(Math.round(value * 100) / 100).replace('.', ',')} %`;

/** One paragraph, for the statement and the portal, that says how the project settles arrears. */
export const describeLatePolicy = (late, { saturdayOff = false } = {}) => {
  const rate = {
    fixedMonthly: `${percent(late.rateMonthly)} mensual`,
    fixed: `${percent(late.rateEA)} efectivo anual`,
  }[late.rateMode] || 'La tasa máxima legal (usura) de cada mes';
  const sentences = [];
  if (late.dayBasis === 'monthly30') {
    const monthly = late.rateMode === 'fixedMonthly' ? percent(late.rateMonthly) : 'la tasa mensual';
    sentences.push(`${rate} sobre el saldo vencido de cada cuota: saldo × ${monthly} ÷ 30 × días de mora${late.shiftNonBusinessDue ? '' : ', contados desde el vencimiento'}.`);
  } else {
    sentences.push(`${rate} sobre el saldo vencido de cada cuota, por días calendario${late.shiftNonBusinessDue ? '' : ' desde el vencimiento'}.`);
  }
  if (late.rateMode !== 'maxLegal') sentences.push('Nunca pasa la tasa máxima legal.');
  if (late.shiftNonBusinessDue) sentences.push(`Si la cuota vence en ${saturdayOff ? 'sábado, domingo' : 'domingo'} o festivo, la mora empieza después del siguiente día hábil.`);
  if (late.graceDays > 0) {
    sentences.push(late.graceMode === 'fromGraceEnd'
      ? `Los primeros ${late.graceDays} días de mora no causan intereses.`
      : `Si pagas en los primeros ${late.graceDays} días de mora no hay intereses; después se cobran desde el vencimiento.`);
  }
  return sentences.join(' ');
};

/**
 * Late interest of a contract on a day (today by default): with the policy copied in the contract at
 * the sale, or the project's when it has none (imported contracts). The quotas are taken as they stood
 * that day: what was paid on it or later is taken back, so a payment dated in the past pays the
 * interest owed on its date. `accrued` is the interest caused up to that day by the quotas that still
 * owe capital (the rows), `paid` what approved payments dated up to it already covered of it, and
 * `total` what is still owed (accrued − paid, never below 0). `excludeAttemptId` leaves out a payment
 * being edited or approved. Adds `note` (describeLatePolicy) when it is on.
 *
 * A payment only keeps how much interest it covered (lateInterestPaid), not of which quotas, so the
 * payments are replayed by date: each one pays the interest owed on its day, the oldest quota first.
 * What was paid for a quota settled later leaves with it and never hides the interest of another one.
 * Money beyond what was owed on its day (an earlier payment registered afterwards) is a credit for
 * the interest owed next. Interest that a settled quota never paid is not charged.
 */
export const contractLateInterest = async (contract, { now = new Date(), policy, excludeAttemptId } = {}) => {
  const idOf = (ref) => ref?._id || ref;
  const late = policy?.late
    || (contract.interestPolicy ? resolveInterestPolicy({}, contract.interestPolicy).late : (await interestPolicyOf(idOf(contract.tenantId), idOf(contract.companyId))).late);
  const today = toDay(now);
  if (!late.enabled) return { ...computeLateInterest({ late, today }), accrued: 0, paid: 0 };

  // A quota cancelled with its terminated contract owes nothing; a charge (the lot transfer fee)
  // is not financed capital and causes no late interest, but a payment made for it covers the interest
  // owed first, so its payments count too. A payment of quotas that no longer exist does not
  const owned = await Quota.find({ contract: contract._id, status: { $ne: QUOTA_CANCELLED } }).lean();
  const ids = owned.map((q) => q._id);
  const quotas = owned.filter((q) => !q.concept);
  const attempts = ids.length
    ? await PaymentAttempt.find({ 'quotas.quotaId': { $in: ids }, ...(excludeAttemptId ? { _id: { $ne: excludeAttemptId } } : {}) })
      .select('quotas fechaPago status appliedToQuotas quotaValue createdAt lateInterestPaid').lean()
    : [];
  const paymentsOf = new Map(ids.map((id) => [String(id), []]));
  const interestPaidOn = new Map(); // day → interest covered by the approved payments of that day
  for (const attempt of attempts) {
    const day = toDay(attempt.fechaPago || attempt.createdAt);
    if (attempt.status === 'APROBADO' && day <= today) {
      interestPaidOn.set(day, (interestPaidOn.get(day) || 0) + (Number(attempt.lateInterestPaid) || 0));
    }
    if (!isAppliedToQuotas(attempt)) continue;
    for (const entry of attempt.quotas || []) {
      paymentsOf.get(String(entry.quotaId))?.push({ date: day, amount: Number(entry.amount) || 0 });
    }
  }
  const usuryRates = await UsuryRate.find().select('validFrom validTo usuryEA').lean();
  const rules = graceRules(idOf(contract.companyId));

  const covered = new Map(); // quota id → interest already paid for it
  const dueDays = new Map(quotas.filter((q) => q.dueDate).map((q) => [String(q._id), toDay(q.dueDate)]));
  // Interest caused up to a day by the quotas overdue and unpaid on it, and what is owed of each one
  const standOn = (day) => {
    const quotasThatDay = [];
    for (const quota of quotas) {
      const id = String(quota._id);
      if (!dueDays.has(id) || dueDays.get(id) >= day) continue;
      const payments = paymentsOf.get(id);
      const fromThatDay = payments.filter((p) => p.date >= day).reduce((sum, p) => sum + p.amount, 0);
      const amountPaid = Math.max(0, (Number(quota.amountPaid) || 0) - fromThatDay);
      if (amountPaid >= quota.value) continue;
      quotasThatDay.push({ ...quota, amountPaid, payments: payments.filter((p) => p.date < day) });
    }
    const { result, raws } = accrueLateInterest({ quotas: quotasThatDay, late, today: day, usuryRates, rules });
    const owedRows = result.rows
      .map((row, i) => ({ id: String(row.quotaId), owed: Math.max(0, raws[i] - (covered.get(String(row.quotaId)) || 0)) }))
      .sort((a, b) => dueDays.get(a.id).localeCompare(dueDays.get(b.id)));
    return { result, owedRows, owed: Math.round(owedRows.reduce((sum, row) => sum + row.owed, 0)) };
  };

  let available = 0;
  for (const day of [...interestPaidOn.keys()].filter((d) => d < today).sort()) {
    available += interestPaidOn.get(day);
    if (available <= 0) continue;
    const { owedRows, owed } = standOn(day);
    let left = Math.min(available, owed);
    available -= left;
    owedRows.forEach((row, i) => {
      // The last one takes the cents of the rounding, so the pesos paid always add up
      const part = i === owedRows.length - 1 ? left : Math.min(left, row.owed);
      covered.set(row.id, (covered.get(row.id) || 0) + part);
      left -= part;
    });
  }

  const { result, owed } = standOn(today);
  const total = Math.max(0, owed - available - (interestPaidOn.get(today) || 0));
  return { ...result, accrued: result.total, paid: result.total - total, total, note: describeLatePolicy(late, rules) };
};
