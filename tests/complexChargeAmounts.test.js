import { describe, it, expect } from '@jest/globals';
import mongoose from 'mongoose';
import ChargeConcept from '../src/models/ChargeConcept.js';
import {
  unitsInScope, rateFor, amountsFor, dueDateOf, discountOf, nthBusinessDay,
} from '../src/services/complex/chargeAmounts.service.js';

// Pure functions: no database. Units and concepts are plain objects shaped like the documents.
const id = () => new mongoose.Types.ObjectId();
const unit = (fields = {}) => ({
  _id: id(), block: 'A', number: '101', kind: 'apartment', unitType: '', coefficient: null, monthlyAmount: null, status: 'active', ...fields,
});
const concept = (fields = {}) => ({
  name: 'Administración',
  kind: 'ordinary',
  rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 0 }],
  unitQuantities: [],
  scope: {},
  recurrence: 'monthly',
  startsOn: '2027-01',
  endsOn: null,
  roundTo: 1,
  dueDay: 10,
  earlyPayment: null,
  active: true,
  ...fields,
});
const byUnit = (result) => new Map(result.lines.map((l) => [String(l.unitId), l.amount]));

describe('units in scope', () => {
  it('takes active billable units only, in block and number order', () => {
    const units = [
      unit({ block: 'B', number: '101' }),
      unit({ block: 'A', number: '1012' }),
      unit({ block: 'A', number: '102' }),
      unit({ block: 'A', number: '103', status: 'inactive' }),
      unit({ block: 'A', number: 'P1', kind: 'parking' }),
    ];
    expect(unitsInScope(concept(), units).map((u) => `${u.block}-${u.number}`)).toEqual(['A-102', 'A-1012', 'B-101']);
  });

  it('filters by block and type without case or spaces, and leaves excluded units out', () => {
    const a1 = unit({ block: 'A', number: '101', unitType: 'Tipo 1' });
    const a2 = unit({ block: 'a ', number: '102', unitType: 'tipo 2' });
    const b1 = unit({ block: 'B', number: '101', unitType: 'TIPO 1' });
    const units = [a1, a2, b1];
    expect(unitsInScope(concept({ scope: { blocks: [' A'] } }), units)).toEqual([a1, a2]);
    expect(unitsInScope(concept({ scope: { unitTypes: ['tipo 1 '] } }), units)).toEqual([a1, b1]);
    expect(unitsInScope(concept({ scope: { excludedUnitIds: [String(a2._id)] } }), units)).toEqual([a1, b1]);
    expect(unitsInScope(concept({ scope: { unitIds: [b1._id] } }), units)).toEqual([b1]);
  });

  it('takes chosen units of any kind when the scope names no kinds (the admin chose them)', () => {
    const lot = unit({ number: 'P1', kind: 'parking' });
    const storage = unit({ number: 'D1', kind: 'storage' });
    expect(unitsInScope(concept({ scope: { unitIds: [lot._id, storage._id] } }), [unit(), lot, storage])).toEqual([storage, lot]);
    expect(unitsInScope(concept({ scope: { unitIds: [lot._id, storage._id], kinds: ['parking'] } }), [lot, storage])).toEqual([lot]);
  });

  it('takes other kinds when the scope names them', () => {
    const lot = unit({ number: 'P1', kind: 'parking' });
    expect(unitsInScope(concept({ scope: { kinds: ['parking'] } }), [unit(), lot])).toEqual([lot]);
  });
});

describe('rate in force', () => {
  const rates = [
    { from: '2027-04', amountMode: 'equal', equalAmount: 330000 },
    { from: '2027-01', amountMode: 'equal', equalAmount: 300000 },
  ];
  it('is the last one that started on or before the period', () => {
    expect(rateFor(concept({ rates }), '2026-12')).toBeNull();
    expect(rateFor(concept({ rates }), '2027-03').equalAmount).toBe(300000);
    expect(rateFor(concept({ rates }), '2027-04').equalAmount).toBe(330000);
    expect(rateFor(concept({ rates }), '2028-01').equalAmount).toBe(330000);
  });
});

describe('amounts by coefficient', () => {
  it('budget 50.000.000 and a coefficient of 0,8 of 100 → 400.000', () => {
    const mine = unit({ number: '501', coefficient: 0.8 });
    const rest = unit({ number: '502', coefficient: 99.2 });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 50000000 }] });
    const result = amountsFor(c, '2027-01', [mine, rest]);
    expect(byUnit(result).get(String(mine._id))).toBe(400000);
    expect(result.total).toBe(50000000);
    expect(result.budget).toBe(50000000);
    expect(result.difference).toBe(0);
  });

  it('budget 100 among three units of 33,33 → 34, 33, 33 and total 100', () => {
    const units = ['101', '102', '103'].map((number) => unit({ number, coefficient: 33.33 }));
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 100 }] });
    const result = amountsFor(c, '2027-01', units);
    expect(result.lines.map((l) => l.amount)).toEqual([34, 33, 33]);
    expect(result.lines[0].unitId).toBe(units[0]._id);
    expect(result.total).toBe(100);
    expect(result.difference).toBe(0);
  });

  it('gives the cents left over to the unit with the largest coefficient', () => {
    const small = unit({ number: '101', coefficient: 30 });
    const big = unit({ number: '102', coefficient: 40 });
    const other = unit({ number: '103', coefficient: 30 });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 1001 }] });
    const result = amountsFor(c, '2027-01', [small, big, other]);
    expect(result.lines.map((l) => l.amount)).toEqual([300, 401, 300]);
  });

  it('budget 1.000.000 rounded to 1.000: total − budget === difference', () => {
    const units = ['101', '102', '103'].map((number) => unit({ number, coefficient: 33.33 }));
    const c = concept({ roundTo: 1000, rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 1000000 }] });
    const result = amountsFor(c, '2027-01', units);
    expect(result.lines.map((l) => l.amount)).toEqual([333000, 333000, 333000]);
    expect(result.total).toBe(999000);
    expect(result.total - result.budget).toBe(result.difference);
    expect(result.difference).toBe(-1000);
  });

  it('rounds to the nearest 100', () => {
    const units = [unit({ number: '101', coefficient: 1 }), unit({ number: '102', coefficient: 2 })];
    const c = concept({ roundTo: 100, rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 100000 }] });
    const result = amountsFor(c, '2027-01', units);
    expect(result.lines.map((l) => l.amount)).toEqual([33300, 66700]);
    expect(result.difference).toBe(0);
  });

  it('excluding one unit spreads the same budget among the rest', () => {
    const units = ['101', '102', '103', '104'].map((number) => unit({ number, coefficient: 25 }));
    const c = concept({
      rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 1200000 }],
      scope: { excludedUnitIds: [units[3]._id] },
    });
    const result = amountsFor(c, '2027-01', units);
    expect(result.lines.map((l) => l.amount)).toEqual([400000, 400000, 400000]);
    expect(result.total).toBe(1200000);
  });

  it('sends a unit without coefficient to missing and divides among the others', () => {
    const withCoefficient = unit({ number: '101', coefficient: 50 });
    const without = unit({ number: '102', coefficient: null });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 500000 }] });
    const result = amountsFor(c, '2027-01', [withCoefficient, without]);
    expect(result.lines).toEqual([{ unitId: withCoefficient._id, amount: 500000 }]);
    expect(result.missing).toEqual([without._id]);
  });

  it('sends a coefficient too small to weigh at 6 decimals to missing, without dividing by zero', () => {
    const tiny = unit({ number: '101', coefficient: 1e-7 });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 500000 }] });
    expect(amountsFor(c, '2027-01', [tiny])).toMatchObject({ lines: [], missing: [tiny._id] });
    const other = unit({ number: '102', coefficient: 50 });
    const result = amountsFor(c, '2027-01', [tiny, other]);
    expect(result.lines).toEqual([{ unitId: other._id, amount: 500000 }]);
    expect(result.missing).toEqual([tiny._id]);
  });

  it('never returns floats with coefficients of six decimals and a large budget', () => {
    const units = [
      unit({ number: '101', coefficient: 0.123457 }),
      unit({ number: '102', coefficient: 12.345678 }),
      unit({ number: '103', coefficient: 87.530865 }),
    ];
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 987654321 }] });
    const result = amountsFor(c, '2027-01', units);
    result.lines.forEach((l) => expect(Number.isInteger(l.amount)).toBe(true));
    expect(result.total).toBe(987654321);
  });
});

describe('amounts per unit, by group, equal and by quantity', () => {
  it('per unit: the written amount, else the imported monthly amount, else missing', () => {
    const written = unit({ number: '501', monthlyAmount: 100 });
    const imported = unit({ number: '502', monthlyAmount: 350000 });
    const none = unit({ number: '503' });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'per_unit', unitAmounts: [{ unitId: written._id, amount: 400000 }] }] });
    const result = amountsFor(c, '2027-01', [written, imported, none]);
    expect(result.lines).toEqual([{ unitId: written._id, amount: 400000 }, { unitId: imported._id, amount: 350000 }]);
    expect(result.missing).toEqual([none._id]);
    expect(result.total).toBe(750000);
  });

  it("by_group 'A' 400.000 / 'B' 320.000; a unit of type 'C' → missing", () => {
    const a = unit({ number: '101', unitType: 'A' });
    const b = unit({ number: '102', unitType: ' b ' });
    const cType = unit({ number: '103', unitType: 'C' });
    const c = concept({
      rates: [{ from: '2027-01', amountMode: 'by_group', groupBy: 'unitType', groupAmounts: [{ group: 'A', amount: 400000 }, { group: 'B', amount: 320000 }] }],
    });
    const result = amountsFor(c, '2027-01', [a, b, cType]);
    expect(result.lines).toEqual([{ unitId: a._id, amount: 400000 }, { unitId: b._id, amount: 320000 }]);
    expect(result.missing).toEqual([cType._id]);
  });

  it('by_group by block', () => {
    const a = unit({ block: 'Torre 1', number: '101' });
    const b = unit({ block: 'Torre 2', number: '101' });
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'by_group', groupBy: 'block', groupAmounts: [{ group: 'torre 2', amount: 280000 }] }] });
    const result = amountsFor(c, '2027-01', [a, b]);
    expect(result.lines).toEqual([{ unitId: b._id, amount: 280000 }]);
    expect(result.missing).toEqual([a._id]);
  });

  it('equal: the same amount to every unit in scope', () => {
    const units = [unit({ number: '101' }), unit({ number: '102' })];
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 300000 }] });
    const result = amountsFor(c, '2027-01', units);
    expect(result.lines.map((l) => l.amount)).toEqual([300000, 300000]);
    expect(result.total).toBe(600000);
    expect(result.difference).toBe(0);
  });

  it('quantity: 2 parking lots × 50.000 = 100.000; no quantity → no line', () => {
    const two = unit({ number: '101' });
    const zero = unit({ number: '102' });
    const none = unit({ number: '103' });
    const c = concept({
      kind: 'parking',
      rates: [{ from: '2027-01', amountMode: 'quantity', unitPrice: 50000 }],
      unitQuantities: [{ unitId: two._id, quantity: 2 }, { unitId: zero._id, quantity: 0 }],
    });
    const result = amountsFor(c, '2027-01', [two, zero, none]);
    expect(result.lines).toEqual([{ unitId: two._id, amount: 100000 }]);
    expect(result.missing).toEqual([]);
  });
});

describe('when a concept charges', () => {
  it('installments: 1.000.000 in 6 → 166.666 × 5 and 166.670; nothing in the 7th month', () => {
    const only = unit({ number: '101' });
    const c = concept({
      kind: 'extraordinary', recurrence: 'installments', installments: 6, startsOn: '2027-03',
      rates: [{ from: '2027-03', amountMode: 'equal', equalAmount: 1000000 }],
    });
    const periods = ['2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08'];
    const amounts = periods.map((p) => amountsFor(c, p, [only]).lines[0].amount);
    expect(amounts).toEqual([166666, 166666, 166666, 166666, 166666, 166670]);
    expect(amountsFor(c, '2027-08', [only]).installment).toEqual({ number: 6, of: 6 });
    expect(amountsFor(c, '2027-09', [only]).lines).toEqual([]);
    expect(amountsFor(c, '2027-02', [only]).lines).toEqual([]);
  });

  it('installments follow roundTo: each part rounded down, the last takes the rest', () => {
    const only = unit({ number: '101' });
    const base = {
      kind: 'extraordinary', recurrence: 'installments', installments: 6, startsOn: '2027-03',
      rates: [{ from: '2027-03', amountMode: 'equal', equalAmount: 1000000 }],
    };
    const periods = ['2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08'];
    const parts = (roundTo) => periods.map((p) => amountsFor(concept({ ...base, roundTo }), p, [only]).lines[0].amount);
    expect(parts(1000)).toEqual([166000, 166000, 166000, 166000, 166000, 170000]);
    expect(parts(100)).toEqual([166600, 166600, 166600, 166600, 166600, 167000]);
    [1, 100, 1000].forEach((roundTo) => expect(parts(roundTo).reduce((a, b) => a + b, 0)).toBe(1000000));
  });

  it('once: only in its month', () => {
    const c = concept({ recurrence: 'once', startsOn: '2027-05', rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 50000 }] });
    expect(amountsFor(c, '2027-05', [unit()]).total).toBe(50000);
    expect(amountsFor(c, '2027-06', [unit()]).lines).toEqual([]);
  });

  it('monthly: from its start to its end, and nothing while inactive', () => {
    const c = concept({ startsOn: '2027-02', endsOn: '2027-04', rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 50000 }] });
    expect(amountsFor(c, '2027-01', [unit()]).lines).toEqual([]);
    expect(amountsFor(c, '2027-04', [unit()]).total).toBe(50000);
    expect(amountsFor(c, '2027-05', [unit()]).lines).toEqual([]);
    expect(amountsFor({ ...c, active: false }, '2027-03', [unit()]).lines).toEqual([]);
  });

  it('a line in 0 is not created', () => {
    const c = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 0 }] });
    expect(amountsFor(c, '2027-01', [unit()]).lines).toEqual([]);
  });
});

describe('due date', () => {
  it("dueDay 'last' in 2027-02 → 2027-02-28, in 2028-02 → 2028-02-29", () => {
    expect(dueDateOf(concept({ dueDay: 'last' }), '2027-02')).toBe('2027-02-28');
    expect(dueDateOf(concept({ dueDay: 'last' }), '2028-02')).toBe('2028-02-29');
    expect(dueDateOf(concept({ dueDay: 'last' }), '2027-12')).toBe('2027-12-31');
  });

  it('a day of the month, and the last day when none was set', () => {
    expect(dueDateOf(concept({ dueDay: 5 }), '2027-03')).toBe('2027-03-05');
    expect(dueDateOf(concept({ dueDay: undefined }), '2027-04')).toBe('2027-04-30');
  });
});

describe('early payment', () => {
  it('discount 10 % of 333.333 → 33.333', () => {
    const c = concept({ dueDay: 15, earlyPayment: { mode: 'percent', value: 10, untilDay: 5, dayType: 'calendar', requiresNoDebt: true } });
    expect(discountOf(c, '2027-03', 333333)).toEqual({ amount: 33333, until: '2027-03-05', requiresNoDebt: true });
  });

  it('a fixed amount never goes over the charge, and no discount means null', () => {
    const c = concept({ dueDay: 15, earlyPayment: { mode: 'amount', value: 20000, untilDay: 5, dayType: 'calendar', requiresNoDebt: false } });
    expect(discountOf(c, '2027-03', 300000)).toEqual({ amount: 20000, until: '2027-03-05', requiresNoDebt: false });
    expect(discountOf(c, '2027-03', 15000).amount).toBe(15000);
    const whole = concept({ dueDay: 15, earlyPayment: { mode: 'percent', value: 150, untilDay: 5, dayType: 'calendar' } });
    expect(discountOf(whole, '2027-03', 300000).amount).toBe(300000);
    expect(discountOf(concept(), '2027-03', 300000)).toBeNull();
    expect(discountOf(c, '2027-03', 0)).toBeNull();
  });

  it('a percent with decimals stays in whole pesos', () => {
    const c = concept({ dueDay: 15, earlyPayment: { mode: 'percent', value: 2.5, untilDay: 5, dayType: 'calendar', requiresNoDebt: true } });
    expect(discountOf(c, '2027-03', 333333).amount).toBe(8333);
  });

  it('business day 5 of 2027-01 skips 1 Jan, 11 Jan, Sundays and the project\'s non-working Saturdays', () => {
    // January 2027: Friday 1 and Monday 11 (Reyes, moved) are holidays
    expect(nthBusinessDay('2027-01', 5)).toBe('2027-01-07'); // 2 (Sat), 4, 5, 6, 7
    expect(nthBusinessDay('2027-01', 5, { saturdayOff: true })).toBe('2027-01-08'); // 4, 5, 6, 7, 8
    expect(nthBusinessDay('2027-01', 8)).toBe('2027-01-12'); // … 8, 9 (Sat), then 10 Sunday and 11 holiday
    expect(nthBusinessDay('2027-01', 7, { saturdayOff: true })).toBe('2027-01-13'); // … 8, 12, 13

    const c = concept({ dueDay: 20, earlyPayment: { mode: 'percent', value: 5, untilDay: 5, dayType: 'business', requiresNoDebt: true } });
    expect(discountOf(c, '2027-01', 100000).until).toBe('2027-01-07');
    expect(discountOf(c, '2027-01', 100000, { saturdayOff: true }).until).toBe('2027-01-08');
  });

  it('the discount day never goes past the due date', () => {
    const c = concept({ dueDay: 5, earlyPayment: { mode: 'percent', value: 5, untilDay: 5, dayType: 'business', requiresNoDebt: true } });
    expect(discountOf(c, '2027-01', 100000).until).toBe('2027-01-05');
  });
});

describe('ChargeConcept validation', () => {
  const valid = (fields = {}) => new ChargeConcept({
    tenantId: id(),
    companyId: id(),
    name: 'Administración',
    kind: 'ordinary',
    rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 50000000 }],
    startsOn: '2027-01',
    dueDay: 10,
    ...fields,
  });

  it('accepts a valid concept with its defaults', () => {
    const doc = valid();
    expect(doc.validateSync()).toBeUndefined();
    expect(doc.recurrence).toBe('monthly');
    expect(doc.roundTo).toBe(1);
    expect(doc.active).toBe(true);
    expect(doc.causesLateInterest).toBe(true);
  });

  // The pair is checked in a pre('validate') hook, which validateSync does not run
  const errorsOf = (doc) => doc.validate().then(() => ({}), (err) => err.errors);

  it('untilDay after dueDay → validation error', async () => {
    const doc = valid({ dueDay: 10, earlyPayment: { mode: 'percent', value: 10, untilDay: 12, dayType: 'calendar' } });
    expect((await errorsOf(doc))['earlyPayment.untilDay']).toBeDefined();
    const ok = valid({ dueDay: 10, earlyPayment: { mode: 'percent', value: 10, untilDay: 10, dayType: 'business' } });
    expect(await errorsOf(ok)).toEqual({});
    expect(ok.earlyPayment.requiresNoDebt).toBe(true);
  });

  it('moving only dueDay before untilDay → validation error', async () => {
    const doc = valid({ dueDay: 15, earlyPayment: { mode: 'percent', value: 10, untilDay: 12, dayType: 'calendar' } });
    expect(await errorsOf(doc)).toEqual({});
    doc.dueDay = 10;
    expect((await errorsOf(doc))['earlyPayment.untilDay']).toBeDefined();
    doc.dueDay = 'last';
    expect(await errorsOf(doc)).toEqual({});
  });

  it('a percent discount is at most 100', () => {
    const over = valid({ earlyPayment: { mode: 'percent', value: 101, untilDay: 5 } });
    expect(over.validateSync().errors['earlyPayment.value']).toBeDefined();
    expect(valid({ earlyPayment: { mode: 'percent', value: 100, untilDay: 5 } }).validateSync()).toBeUndefined();
    expect(valid({ earlyPayment: { mode: 'amount', value: 150000, untilDay: 5 } }).validateSync()).toBeUndefined();
  });

  it("dueDay is 1 to 28 or 'last'", () => {
    expect(valid({ dueDay: 31 }).validateSync().errors.dueDay).toBeDefined();
    expect(valid({ dueDay: 0 }).validateSync().errors.dueDay).toBeDefined();
    expect(valid({ dueDay: 'first' }).validateSync().errors.dueDay).toBeDefined();
    expect(valid({ dueDay: 'last' }).validateSync()).toBeUndefined();
    expect(valid({ dueDay: 28 }).validateSync()).toBeUndefined();
  });

  it('needs months as YYYY-MM, at least one rate and installments of 2 or more', () => {
    expect(valid({ startsOn: '2027-1' }).validateSync().errors.startsOn).toBeDefined();
    expect(valid({ rates: [] }).validateSync().errors.rates).toBeDefined();
    expect(valid({ rates: [{ from: '2027-13', amountMode: 'equal', equalAmount: 1 }] }).validateSync().errors['rates.0.from']).toBeDefined();
    expect(valid({ recurrence: 'installments' }).validateSync().errors.installments).toBeDefined();
    expect(valid({ recurrence: 'installments', installments: 6 }).validateSync()).toBeUndefined();
    expect(valid({ roundTo: 10 }).validateSync().errors.roundTo).toBeDefined();
    expect(valid({ endsOn: '2026-12' }).validateSync().errors.endsOn).toBeDefined();
  });

  it('keeps money in whole pesos', () => {
    expect(valid({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 1000.5 }] }).validateSync().errors['rates.0.equalAmount']).toBeDefined();
    expect(valid({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: -1 }] }).validateSync().errors['rates.0.equalAmount']).toBeDefined();
  });
});
