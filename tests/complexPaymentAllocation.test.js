import { describe, it, expect } from '@jest/globals';
import mongoose from 'mongoose';
import { INTEREST_DEFAULTS } from '../src/services/interestPolicy.service.js';
import { chargeInterest } from '../src/services/complex/chargeInterest.service.js';
import { allocate, overdueOn } from '../src/services/complex/paymentAllocation.service.js';

// Late interest and the allocation of a payment of a residential complex unit: pure, no database
const noon = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
const twoPercent = {
  ...INTEREST_DEFAULTS.late, enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false,
};
const noInterest = { ...INTEREST_DEFAULTS.late, enabled: false };
const charge = (fields = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  kind: 'ordinary',
  amount: 400000,
  paidAmount: 0,
  interestPaid: 0,
  discountApplied: 0,
  discount: null,
  causesLateInterest: true,
  status: 'pending',
  ...fields,
  dueDate: noon(fields.dueDate || '2027-01-10'),
});
const interestOf = (charges, asOf, late = twoPercent, extra = {}) => chargeInterest({
  charges, payments: [], late, asOf, usuryRates: [], rules: {}, ...extra,
});
const id = (c) => String(c._id);

describe('chargeInterest', () => {
  it('400.000 due 30 days ago at 2 % monthly owes 8.000', () => {
    const jan = charge();
    const map = interestOf([jan], '2027-02-09');
    expect(map.get(id(jan))).toEqual({ accrued: 8000, paid: 0, owed: 8000 });
  });

  it('subtracts the interest paid on each charge from its own interest only', () => {
    // January was settled on 9 February with 8.000 of interest; February is 10 days late
    const jan = charge({ paidAmount: 400000, interestPaid: 8000, status: 'paid' });
    const feb = charge({ dueDate: '2027-01-30' });
    const payments = [{ status: 'approved', paidAt: noon('2027-02-09'), applied: [{ chargeId: jan._id, capital: 400000, interest: 8000, discount: 0, at: noon('2027-02-09') }] }];
    const map = interestOf([jan, feb], '2027-02-09', twoPercent, { payments });
    expect(map.get(id(jan)).owed).toBe(0);
    expect(map.get(id(feb))).toEqual({ accrued: 2667, paid: 0, owed: 2667 });
    // A month later January (settled) owes nothing; February's 30 days are owed in full
    const later = interestOf([jan, feb], '2027-03-01', twoPercent, { payments });
    expect(later.get(id(jan)).owed).toBe(0);
    expect(later.get(id(feb)).owed).toBe(8000);
    // More interest paid on January than it accrued never lowers February's
    const overpaid = interestOf([{ ...jan, interestPaid: 10000 }, feb], '2027-03-01', twoPercent, { payments });
    expect(overpaid.get(id(feb)).owed).toBe(8000);
  });

  it('a payment dated after the day asked for does not lower the balance that day', () => {
    const jan = charge({ paidAmount: 400000, status: 'paid' });
    const payments = [{ status: 'approved', paidAt: noon('2027-03-01'), applied: [{ chargeId: jan._id, capital: 400000, interest: 0, discount: 0, at: noon('2027-03-01') }] }];
    expect(interestOf([jan], '2027-02-09', twoPercent, { payments }).get(id(jan)).owed).toBe(8000);
    // A reversed payment does not count
    const reversed = [{ ...payments[0], status: 'reversed' }];
    expect(interestOf([{ ...jan, paidAmount: 0, status: 'pending' }], '2027-02-09', twoPercent, { payments: reversed }).get(id(jan)).owed).toBe(8000);
  });

  it('charges no interest on a charge that does not cause it, nor when arrears are off', () => {
    const fine = charge({ kind: 'fine', causesLateInterest: false });
    expect(interestOf([fine], '2027-02-09').get(id(fine)).owed).toBe(0);
    const jan = charge();
    expect(interestOf([jan], '2027-02-09', noInterest).get(id(jan)).owed).toBe(0);
  });

  it('with the month grace in force, an ordinary charge counts arrears from the last day of its month', () => {
    const jan = charge();
    const other = charge({ kind: 'other' });
    const map = interestOf([jan, other], '2027-02-09', twoPercent, { monthGraceUntil: '2027-06-30' });
    // 31 January to 9 February: 9 days
    expect(map.get(id(jan)).owed).toBe(2400);
    expect(map.get(id(other)).owed).toBe(8000);
    // Due after the grace ended: from its due day
    expect(interestOf([jan], '2027-02-09', twoPercent, { monthGraceUntil: '2027-01-09' }).get(id(jan)).owed).toBe(8000);
  });

  it('maxLegal without a usury rate loaded charges no interest and says so', () => {
    const jan = charge();
    const map = interestOf([jan], '2027-02-09', { ...twoPercent, rateMode: 'maxLegal', dayBasis: 'actual365' });
    expect(map.get(id(jan)).owed).toBe(0);
    expect(map.missingUsury).toBe(true);
    expect(interestOf([jan], '2027-02-09').missingUsury).toBe(false);
  });
});

describe('allocate', () => {
  const owed = (entries) => new Map(entries.map(([c, value]) => [id(c), { accrued: value, paid: 0, owed: value }]));

  it('pays interest and then capital: 408.000 settles, 5.000 only lowers the interest', () => {
    const jan = charge();
    const interest = owed([[jan, 8000]]);
    expect(allocate({ amount: 408000, charges: [jan], interest, paidAt: '2027-02-09' })).toEqual({
      applied: [{ chargeId: jan._id, capital: 400000, interest: 8000, discount: 0 }],
      credit: 0,
    });
    expect(allocate({ amount: 5000, charges: [jan], interest, paidAt: '2027-02-09' })).toEqual({
      applied: [{ chargeId: jan._id, capital: 0, interest: 5000, discount: 0 }],
      credit: 0,
    });
  });

  it('goes from the oldest to the newest; on the same day the administration first', () => {
    const jan = charge({ dueDate: '2027-01-10' });
    const feb = charge({ dueDate: '2027-02-10' });
    const result = allocate({ amount: 500000, charges: [feb, jan], interest: new Map(), paidAt: '2027-02-12' });
    expect(result.applied.map((a) => [id({ _id: a.chargeId }), a.capital])).toEqual([[id(jan), 400000], [id(feb), 100000]]);
    expect(result.credit).toBe(0);

    const fine = charge({ kind: 'fine', dueDate: '2027-01-10', amount: 50000 });
    const sameDay = allocate({ amount: 420000, charges: [fine, jan], interest: new Map(), paidAt: '2027-01-10' });
    expect(sameDay.applied.map((a) => [id({ _id: a.chargeId }), a.capital])).toEqual([[id(jan), 400000], [id(fine), 20000]]);
  });

  it('puts first the charges the owner asks for', () => {
    const jan = charge({ dueDate: '2027-01-10' });
    const feb = charge({ dueDate: '2027-02-10' });
    const result = allocate({ amount: 500000, charges: [jan, feb], interest: new Map(), paidAt: '2027-02-12', firstChargeIds: [String(feb._id)] });
    expect(result.applied.map((a) => [id({ _id: a.chargeId }), a.capital])).toEqual([[id(feb), 400000], [id(jan), 100000]]);
  });

  it('leaves the surplus as credit', () => {
    const jan = charge();
    expect(allocate({ amount: 1000000, charges: [jan], interest: new Map(), paidAt: '2027-01-05' }).credit).toBe(600000);
    expect(allocate({ amount: 300000, charges: [], interest: new Map(), paidAt: '2027-01-05' })).toEqual({ applied: [], credit: 300000 });
  });

  describe('early payment discount of 40.000 until day 10', () => {
    const discounted = (fields = {}) => charge({
      dueDate: '2027-02-15', discount: { amount: 40000, until: noon('2027-02-10'), requiresNoDebt: true }, ...fields,
    });

    it('360.000 paid on day 10 settles it; on day 11 it leaves 40.000', () => {
      const feb = discounted();
      expect(allocate({ amount: 360000, charges: [feb], interest: new Map(), paidAt: '2027-02-10' })).toEqual({
        applied: [{ chargeId: feb._id, capital: 360000, interest: 0, discount: 40000 }], credit: 0,
      });
      expect(allocate({ amount: 360000, charges: [feb], interest: new Map(), paidAt: '2027-02-11' })).toEqual({
        applied: [{ chargeId: feb._id, capital: 360000, interest: 0, discount: 0 }], credit: 0,
      });
      // Paying the full amount on time leaves the discount as credit
      expect(allocate({ amount: 400000, charges: [feb], interest: new Map(), paidAt: '2027-02-10' }).credit).toBe(40000);
    });

    it('with an overdue charge there is no discount, unless the same payment covers it', () => {
      const jan = charge({ dueDate: '2027-01-15' });
      const feb = discounted();
      const first = allocate({ amount: 360000, charges: [jan, feb], interest: new Map(), paidAt: '2027-02-10', firstChargeIds: [String(feb._id)] });
      expect(first.applied).toEqual([{ chargeId: feb._id, capital: 360000, interest: 0, discount: 0 }]);
      const both = allocate({ amount: 760000, charges: [jan, feb], interest: new Map(), paidAt: '2027-02-10' });
      expect(both.applied).toEqual([
        { chargeId: jan._id, capital: 400000, interest: 0, discount: 0 },
        { chargeId: feb._id, capital: 360000, interest: 0, discount: 40000 },
      ]);
      const askedFirst = allocate({ amount: 760000, charges: [jan, feb], interest: new Map(), paidAt: '2027-02-10', firstChargeIds: [String(feb._id)] });
      expect(askedFirst.applied[0]).toEqual({ chargeId: feb._id, capital: 360000, interest: 0, discount: 40000 });
      // Without requiresNoDebt the debt does not matter
      const free = discounted({ discount: { amount: 40000, until: noon('2027-02-10'), requiresNoDebt: false } });
      expect(allocate({ amount: 360000, charges: [jan, free], interest: new Map(), paidAt: '2027-02-10', firstChargeIds: [String(free._id)] }).applied[0].discount).toBe(40000);
    });

    it('180.000 on day 5 and 180.000 on day 9 settle it; a part paid after day 10 loses it', () => {
      const feb = discounted();
      const first = allocate({ amount: 180000, charges: [feb], interest: new Map(), paidAt: '2027-02-05' });
      expect(first.applied).toEqual([{ chargeId: feb._id, capital: 180000, interest: 0, discount: 0 }]);
      const after = { ...feb, paidAmount: 180000, status: 'partial', lastPaidOn: '2027-02-05' };
      expect(allocate({ amount: 180000, charges: [after], interest: new Map(), paidAt: '2027-02-09' }).applied[0].discount).toBe(40000);
      // The first part was dated after the discount day (registered late, dated earlier now)
      const late = { ...after, lastPaidOn: '2027-02-12' };
      expect(allocate({ amount: 180000, charges: [late], interest: new Map(), paidAt: '2027-02-09' }).applied[0].discount).toBe(0);
    });

    it('judges the debt as of the payment day: a later-dated payment registered earlier does not count', () => {
      // January was paid on 20 February (registered first); the February payment is dated 9 February
      const jan = charge({ dueDate: '2027-01-15', paidAmount: 400000, status: 'paid' });
      const feb = discounted();
      const payments = [{ status: 'approved', paidAt: noon('2027-02-20'), applied: [{ chargeId: jan._id, capital: 400000, interest: 0, discount: 0, at: noon('2027-02-20') }] }];
      const interest = interestOf([jan, feb], '2027-02-09', noInterest, { payments });
      const overdue = overdueOn({ charges: [jan, feb], payments, interest, day: '2027-02-09' });
      expect(overdue.get(id(jan))).toEqual({ capital: 400000, interest: 0 });
      expect(allocate({ amount: 360000, charges: [feb], interest, paidAt: '2027-02-09', overdue }).applied[0].discount).toBe(0);
      // Dated on or before the day, it counts
      const paidBefore = [{ ...payments[0], applied: [{ ...payments[0].applied[0], at: noon('2027-02-09') }] }];
      const none = overdueOn({ charges: [jan, feb], payments: paidBefore, interest, day: '2027-02-09' });
      expect(none.size).toBe(0);
      expect(allocate({ amount: 360000, charges: [feb], interest, paidAt: '2027-02-09', overdue: none }).applied[0].discount).toBe(40000);
      // Interest owed that day counts too, minus the interest paid up to that day
      const owedInterest = overdueOn({ charges: [jan], payments, interest: new Map([[id(jan), { accrued: 3000 }]]), day: '2027-02-09' });
      expect(owedInterest.get(id(jan))).toEqual({ capital: 400000, interest: 3000 });
    });

    it('a charge may judge its discount on another day (credit: when the money and the charge were both there)', () => {
      const feb = discounted({ discountOn: '2027-02-12' });
      expect(allocate({ amount: 360000, charges: [feb], interest: new Map(), paidAt: '2027-02-01' }).applied[0].discount).toBe(0);
      const onTime = discounted({ discountOn: '2027-02-10' });
      expect(allocate({ amount: 360000, charges: [onTime], interest: new Map(), paidAt: '2027-02-20' }).applied[0].discount).toBe(40000);
    });

    it('a payment registered on day 15 but paid on day 9 keeps the discount', () => {
      const feb = discounted();
      expect(allocate({ amount: 360000, charges: [feb], interest: new Map(), paidAt: noon('2027-02-09') }).applied[0].discount).toBe(40000);
    });
  });
});
