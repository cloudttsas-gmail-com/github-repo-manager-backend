import { computeLateInterest } from '../lateInterest.service.js';
import { bogotaYmd } from '../../utils/dates.js';

/**
 * Late interest of the charges of a residential complex unit (Ley 675, art. 30), with the interest
 * policy of the complex (interestPolicy.late) and Operix's calculation (computeLateInterest, used as it
 * is). Each charge is a quota of its own: its interest is caused by its own balance and the interest
 * paid on it is subtracted from its own interest only, never from another charge's, so new arrears are
 * never hidden by interest paid on an older charge. Computed when read; never stored.
 */

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const listOf = (value) => (Array.isArray(value) ? value : []);
const idOf = (value) => String(value?._id ?? value);

/** YYYY-MM-DD of Bogotá of a date; a YYYY-MM-DD string stays as it is. */
export const dayOf = (value) => (typeof value === 'string' && YMD.test(value) ? value : bogotaYmd(value));

const lastDayOfMonth = (ymd) => {
  const [y, m] = ymd.split('-').map(Number);
  return `${ymd.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/**
 * The day arrears of a charge count from. With the month grace of the Decreto 1423 in force
 * (`monthGraceUntil`, YYYY-MM-DD), an ordinary charge due up to that day may be paid any day of its
 * month: its arrears count from the last day of the month.
 */
const lateFrom = (charge, monthGraceUntil) => {
  const due = dayOf(charge.dueDate);
  if (monthGraceUntil && charge.kind === 'ordinary' && due <= monthGraceUntil) return lastDayOfMonth(due);
  return due;
};

/**
 * What each approved payment put on each charge, by date: Map chargeId → [{ date, amount, interest }],
 * `amount` being the capital (a discount counts as paid with the payment that got it) and `interest`
 * the interest. An entry's `at` is when it was applied (the payment's date, or the issue that used its
 * credit).
 */
export const datedPayments = (payments = []) => {
  const byCharge = new Map();
  payments.filter((p) => p.status !== 'reversed').forEach((payment) => listOf(payment.applied).forEach((entry) => {
    const amount = (Number(entry.capital) || 0) + (Number(entry.discount) || 0);
    const interest = Number(entry.interest) || 0;
    if (!amount && !interest) return;
    const key = idOf(entry.chargeId);
    byCharge.set(key, [...(byCharge.get(key) || []), { date: dayOf(entry.at || payment.paidAt), amount, interest }]);
  }));
  return byCharge;
};

/**
 * Interest of each charge on `asOf` (YYYY-MM-DD or a date): Map chargeId → { accrued, paid, owed }.
 * `charges` are the unit's charges (amount, paidAmount, discountApplied, interestPaid, dueDate, kind,
 * causesLateInterest, status); `payments` its UnitPayments, whose applied entries date each part of
 * the capital paid. A payment dated on `asOf` or later does not lower the balance that day. `accrued`
 * is the interest caused up to `asOf` by a charge with capital still pending that day
 * (computeLateInterest leaves out a settled one: its interest was paid before its capital), `paid` the
 * interest already paid on that charge and `owed` what is left (never below 0). The Map also says `missingUsury` (maxLegal without a usury rate for
 * some day: those days charge nothing), `staleUsury` and `capped`.
 */
export const chargeInterest = ({
  charges = [], payments = [], late, asOf, usuryRates = [], rules = {}, monthGraceUntil = null,
}) => {
  const today = dayOf(asOf);
  const dated = datedPayments(payments);
  const quotas = charges
    .filter((c) => c.status !== 'voided' && c.causesLateInterest !== false)
    .map((charge) => {
      const own = (dated.get(idOf(charge._id)) || []).filter((p) => p.amount > 0);
      const fromToday = own.filter((p) => p.date >= today).reduce((sum, p) => sum + p.amount, 0);
      const paid = (Number(charge.paidAmount) || 0) + (Number(charge.discountApplied) || 0);
      return {
        _id: charge._id,
        value: Number(charge.amount) || 0,
        amountPaid: Math.max(0, paid - fromToday),
        dueDate: lateFrom(charge, monthGraceUntil),
        payments: own.filter((p) => p.date < today).map(({ date, amount }) => ({ date, amount })),
      };
    });
  const result = computeLateInterest({ quotas, late, today, usuryRates, rules });
  const accruedOf = new Map(result.rows.map((row) => [idOf(row.quotaId), row.interest]));
  const map = new Map(charges.map((charge) => {
    const accrued = accruedOf.get(idOf(charge._id)) || 0;
    const paid = Number(charge.interestPaid) || 0;
    return [idOf(charge._id), { accrued, paid, owed: Math.max(0, accrued - paid) }];
  }));
  map.missingUsury = result.missingUsury;
  map.staleUsury = result.staleUsury;
  map.capped = result.capped;
  return map;
};
