import { dayOf } from './chargeInterest.service.js';

/**
 * How a payment of a residential complex unit is applied to its charges (Código Civil, arts. 1653 to
 * 1655): from the oldest charge to the newest by due date (on the same day the administration first),
 * and on each one its interest and then its capital. The owner may ask to pay some charges first
 * (`firstChargeIds`). What is left over is credit. Pure: no database.
 */

const idOf = (value) => String(value?._id ?? value);
const ORDINARY = 'ordinary';

/** Charge order: due date, then administration first, then the oldest created. */
const byAge = (a, b) => {
  const due = new Date(a.dueDate) - new Date(b.dueDate);
  if (due) return due;
  const kind = (a.kind === ORDINARY ? 0 : 1) - (b.kind === ORDINARY ? 0 : 1);
  if (kind) return kind;
  return idOf(a._id).localeCompare(idOf(b._id));
};

/** The charges in the order a payment pays them: the asked ones first, in the order asked. */
export const paymentOrder = (charges, firstChargeIds = []) => {
  const first = firstChargeIds.map(idOf);
  const rank = (c) => {
    const index = first.indexOf(idOf(c._id));
    return index === -1 ? first.length : index;
  };
  return [...charges].sort((a, b) => (rank(a) - rank(b)) || byAge(a, b));
};

/**
 * Applies `amount` (whole pesos) paid on `paidAt` to the open `charges` (amount, paidAmount,
 * discountApplied, discount { amount, until, requiresNoDebt }, dueDate, kind and, when part of it was
 * already paid, `lastPaidOn`, the day of its last payment). `interest` is chargeInterest's Map on the
 * payment's day. Answers `{ applied: [{ chargeId, capital, interest, discount }], credit }`.
 *
 * Early payment discount: a charge gets its discount when this payment settles it, every part of it
 * was paid up to `discount.until` (by the payment's date, not the day it is registered), and, with
 * `requiresNoDebt`, the unit had nothing overdue on that day or this same payment covers it too.
 */
export const allocate = ({ amount, charges = [], interest = new Map(), paidAt, firstChargeIds = [] }) => {
  const day = dayOf(paidAt);
  const state = paymentOrder(charges, firstChargeIds).map((charge) => ({
    charge,
    capital: Math.max(0, (charge.amount || 0) - (charge.paidAmount || 0) - (charge.discountApplied || 0)),
    interest: interest.get(idOf(charge._id))?.owed || 0,
    overdue: dayOf(charge.dueDate) < day,
  }));
  // What the unit still owes on its overdue charges, other than `except`
  const overdueDebt = (except) => state
    .filter((s) => s !== except && s.overdue)
    .reduce((sum, s) => sum + s.capital + s.interest, 0);

  let left = amount;
  const applied = [];
  for (const s of state) {
    if (left <= 0) break;
    const entry = { chargeId: s.charge._id, capital: 0, interest: 0, discount: 0 };
    entry.interest = Math.min(left, s.interest);
    left -= entry.interest;
    s.interest -= entry.interest;

    const offer = s.charge.discount;
    let discount = 0;
    if (offer?.amount > 0 && !(s.charge.discountApplied > 0) && s.capital > 0) {
      const until = dayOf(offer.until);
      const lastDay = s.charge.lastPaidOn && s.charge.lastPaidOn > day ? s.charge.lastPaidOn : day;
      const candidate = Math.min(offer.amount, s.capital);
      const net = s.capital - candidate;
      const settles = s.interest === 0 && net <= left;
      const noDebt = offer.requiresNoDebt === false || left >= net + overdueDebt(s);
      if (lastDay <= until && settles && noDebt) discount = candidate;
    }
    entry.discount = discount;
    entry.capital = discount ? s.capital - discount : Math.min(left, s.capital);
    left -= entry.capital;
    s.capital -= entry.capital + entry.discount;
    if (entry.capital || entry.interest || entry.discount) applied.push(entry);
  }
  return { applied, credit: left };
};
