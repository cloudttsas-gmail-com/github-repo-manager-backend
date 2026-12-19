import { dayOf, datedPayments } from './chargeInterest.service.js';

/**
 * How a payment of a residential complex unit is applied to its charges (Código Civil, arts. 1653 to
 * 1655): from the oldest charge to the newest by due date (on the same day the administration first),
 * and on each one its interest and then its capital. The owner may ask to pay some charges first
 * (`firstChargeIds`). What is left over is credit. Pure: no database.
 */

const idOf = (value) => String(value?._id ?? value);
const ORDINARY = 'ordinary';

/**
 * Whether a charge can be voided (pure), the one rule voidCharge, voidRun and the statement's
 * `canVoid` share: it is not voided, no payment put money on it (`withMoney`: the live payments with an
 * entry on it that is not credit, to name their receipts), and what it has applied (paid, interest
 * paid, discount) is exactly what the units' credit put on it, which voiding gives back. `payments`:
 * the unit's payments (reversed ones are left out here).
 */
export const voidCheck = (charge, payments = []) => {
  const id = idOf(charge._id);
  const credit = { capital: 0, interest: 0, discount: 0 };
  const withMoney = [];
  payments.filter((p) => p.status !== 'reversed').forEach((payment) => {
    const entries = (payment.applied || []).filter((e) => idOf(e.chargeId) === id);
    if (entries.some((e) => !e.fromCredit)) withMoney.push(payment);
    entries.filter((e) => e.fromCredit).forEach((e) => {
      credit.capital += e.capital || 0;
      credit.interest += e.interest || 0;
      credit.discount += e.discount || 0;
    });
  });
  const explained = credit.capital === (charge.paidAmount || 0)
    && credit.interest === (charge.interestPaid || 0)
    && credit.discount === (charge.discountApplied || 0);
  return { voidable: charge.status !== 'voided' && !withMoney.length && explained, withMoney };
};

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
 * What the unit owed on its overdue charges on `day` (YYYY-MM-DD), as the payments dated up to that
 * day left it: Map chargeId → { capital, interest }. A payment dated later does not count, even if it
 * was registered before. `charges` are all the unit's live charges, `payments` its approved
 * payments and `interest` chargeInterest's Map on `day` (its `accrued`).
 */
export const overdueOn = ({ charges = [], payments = [], interest = new Map(), day }) => {
  const dated = datedPayments(payments);
  const out = new Map();
  charges.filter((c) => c.status !== 'voided' && dayOf(c.dueDate) < day).forEach((charge) => {
    const upToDay = (dated.get(idOf(charge._id)) || []).filter((p) => p.date <= day);
    const capital = Math.max(0, (charge.amount || 0) - upToDay.reduce((sum, p) => sum + p.amount, 0));
    const accrued = interest.get(idOf(charge._id))?.accrued || 0;
    const owedInterest = Math.max(0, accrued - upToDay.reduce((sum, p) => sum + p.interest, 0));
    if (capital || owedInterest) out.set(idOf(charge._id), { capital, interest: owedInterest });
  });
  return out;
};

/**
 * Applies `amount` (whole pesos) paid on `paidAt` to the open `charges` (amount, paidAmount,
 * discountApplied, discount { amount, until, requiresNoDebt }, dueDate, kind and, when part of it was
 * already paid, `lastPaidOn`, the day of its last payment). `interest` is chargeInterest's Map on the
 * payment's day. `overdue` is what the unit owed on its overdue charges on the payment's day
 * (overdueOn); without it, the open charges due before that day, as they stand. Answers
 * `{ applied: [{ chargeId, capital, interest, discount }], credit }`.
 *
 * Early payment discount: a charge gets its discount when this payment settles it, every part of it
 * was paid up to `discount.until` (by the payment's date, not the day it is registered; a charge may
 * say another day in `discountOn`, as a credit does), and, with `requiresNoDebt`, the unit had
 * nothing overdue on that day or this same payment covers it too.
 */
export const allocate = ({
  amount, charges = [], interest = new Map(), paidAt, firstChargeIds = [], overdue = null,
}) => {
  const day = dayOf(paidAt);
  const state = paymentOrder(charges, firstChargeIds).map((charge) => ({
    charge,
    capital: Math.max(0, (charge.amount || 0) - (charge.paidAmount || 0) - (charge.discountApplied || 0)),
    interest: interest.get(idOf(charge._id))?.owed || 0,
    overdue: dayOf(charge.dueDate) < day,
  }));
  // What the unit owed on its overdue charges that day and this payment has not covered yet
  const debt = overdue
    ? new Map([...overdue].map(([key, owed]) => [String(key), owed.capital + owed.interest]))
    : new Map(state.filter((s) => s.overdue).map((s) => [idOf(s.charge._id), s.capital + s.interest]));
  const overdueDebt = (except) => [...debt].reduce((sum, [key, owed]) => (key === idOf(except.charge._id) ? sum : sum + owed), 0);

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
      const onDay = s.charge.discountOn || day;
      const lastDay = s.charge.lastPaidOn && s.charge.lastPaidOn > onDay ? s.charge.lastPaidOn : onDay;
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
    const key = idOf(s.charge._id);
    if (debt.has(key)) debt.set(key, Math.max(0, debt.get(key) - entry.interest - entry.capital - entry.discount));
    if (entry.capital || entry.interest || entry.discount) applied.push(entry);
  }
  return { applied, credit: left };
};
