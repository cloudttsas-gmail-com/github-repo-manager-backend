/**
 * What a quota of the portfolio received above its value. The contract fixes the value of its quotas:
 * an excess never changes one. As a payment registered in the app (applyPaymentToQuotas), it is a
 * credit to the quotas that still owe something (initial quotas first, then by number), and what is
 * left once every quota is paid stays with the payment (unappliedAmount).
 */

import { QUOTA_CANCELLED } from '../models/Quota.js';

// Below one peso is rounding, not a payment
const ROUNDING = 1;

const byPlanOrder = (a, b) => {
  if (a.type !== b.type) return a.type === 'inicial' ? -1 : 1;
  return (a.number || 0) - (b.number || 0);
};

/**
 * Moves every excess of `quotas` ({ type, number, value, amountPaid }, changed in place) to the
 * quotas that still owe something. A quota that is paid above its value keeps exactly its value paid.
 * Returns the moves ([{ from, to, amount }], in the order made) and what each quota left unapplied
 * (Map quota → amount).
 */
export const spreadOverpayments = (quotas) => {
  const ordered = [...quotas].sort(byPlanOrder);
  const moves = [];
  const leftover = new Map();
  for (const source of ordered) {
    const value = source.value || 0;
    let excess = (source.amountPaid || 0) - value;
    if (!(value > 0) || excess < ROUNDING) continue;
    source.amountPaid = value;
    for (const target of ordered) {
      if (excess <= 0) break;
      if (target === source) continue;
      const room = (target.value || 0) - (target.amountPaid || 0);
      if (room <= 0) continue;
      const amount = Math.min(room, excess);
      target.amountPaid = (target.amountPaid || 0) + amount;
      excess -= amount;
      moves.push({ from: source, to: target, amount });
    }
    if (excess > 0) leftover.set(source, excess);
  }
  return { moves, leftover };
};

/**
 * What a matrix's payments (Map slot → { amount }) leave on each quota once excesses are credits,
 * with the values of the quotas in Operix (Map slot → { type, number, value }). A slot without a quota
 * in Operix keeps what the matrix says. Returns Map slot → amount, only slots with something paid.
 */
export const paidAfterSpread = (payments, quotas) => {
  const items = new Map();
  quotas.forEach((quota, slot) => items.set(slot, {
    // A cancelled quota never takes money
    slot, type: quota.type, number: quota.number, value: quota.status === QUOTA_CANCELLED ? 0 : quota.value || 0, amountPaid: payments.get(slot)?.amount || 0,
  }));
  payments.forEach(({ amount }, slot) => {
    if (items.has(slot)) return;
    const [type, number] = slot.split(':');
    items.set(slot, { slot, type, number: Number(number), value: amount, amountPaid: amount });
  });
  spreadOverpayments([...items.values()]);
  return new Map([...items.values()].filter((i) => i.amountPaid > 0).map((i) => [i.slot, i.amountPaid]));
};
