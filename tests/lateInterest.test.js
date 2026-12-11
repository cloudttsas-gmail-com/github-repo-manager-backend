import { computeLateInterest, describeLatePolicy } from '../src/services/lateInterest.service.js';
import { resolveInterestPolicy } from '../src/services/interestPolicy.service.js';
import { parseBusinessDate } from '../src/utils/dates.js';

// Late interest as each project settles it. The Marbella cases are the ones of its Excel
// liquidator (planes/2026-12-11-liquidacion-intereses-por-proyecto.md, 5): same pesos.

const late = (own) => resolveInterestPolicy({}, { late: { enabled: true, ...own } }).late;
const MARBELLA = late({ rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' });
const period = (from, to, usuryEA) => ({ validFrom: parseBusinessDate(from), validTo: parseBusinessDate(to), usuryEA });
const USURY = [
  period('2026-08-01', '2026-08-31', 29.27), period('2026-09-01', '2026-09-30', 29.27),
  period('2026-10-01', '2026-10-31', 29.27), period('2026-11-01', '2026-11-30', 29.27), period('2026-12-01', '2026-12-31', 29.27),
];
let seq = 0;
const quota = (value, dueDate, extra = {}) => ({ _id: `q${seq += 1}`, number: seq, type: 'normal', value, amountPaid: 0, dueDate, ...extra });
const run = (quotas, policy, today, usuryRates = USURY) => computeLateInterest({ quotas, late: policy, today, usuryRates });

describe('Late interest, Marbella settings = its Excel liquidator', () => {
  it('A: one quota, 57 days at 2 % monthly → $47.500', () => {
    const res = run([quota(1250000, '2026-10-15')], MARBELLA, '2026-12-11');
    expect(res.rows).toMatchObject([{ days: 57, pending: 1250000, interest: 47500 }]);
    expect(res.total).toBe(47500);
  });

  it('B: three quotas; the total is rounded once, like the Excel ($131.640, rows add to $131.639)', () => {
    const res = run([quota(987300, '2026-09-05'), quota(987300, '2026-10-05'), quota(987300, '2026-11-05')], MARBELLA, '2026-12-11');
    expect(res.rows.map((r) => [r.days, r.interest])).toEqual([[97, 63845], [67, 44099], [36, 23695]]);
    expect(res.total).toBe(131640);
  });

  it('C: due on a Sunday and on a holiday still counts from the due date → $104.133', () => {
    const res = run([quota(1100000, '2026-09-20'), quota(1100000, '2026-10-12')], MARBELLA, '2026-12-11');
    expect(res.rows.map((r) => r.days)).toEqual([82, 60]);
    expect(res.total).toBe(104133);
    // With the Operix default (next business day) it is less
    expect(run([quota(1100000, '2026-09-20'), quota(1100000, '2026-10-12')], { ...MARBELLA, shiftNonBusinessDue: true }, '2026-12-11').total).toBe(102667);
  });

  it('control: the first real settlement of the file, at 2 Dec 2026 → $92.800', () => {
    const res = run([quota(1087500, '2026-09-20'), quota(1087500, '2026-10-20'), quota(1087500, '2026-11-20')], MARBELLA, '2026-12-02');
    expect(res.rows.map((r) => r.interest)).toEqual([52925, 31175, 8700]);
    expect(res.total).toBe(92800);
  });

  it('a partial payment lowers the base from the day it was paid → $38.833', () => {
    const q = quota(1250000, '2026-10-15', { amountPaid: 500000, payments: [{ date: '2026-11-15', amount: 500000 }] });
    const res = run([q], MARBELLA, '2026-12-11');
    expect(res.rows[0]).toMatchObject({ pending: 750000, days: 57, interest: 38833 });
  });

  it('money paid with no date (or before the arrears) never accrued', () => {
    const res = run([quota(1250000, '2026-10-15', { amountPaid: 250000 })], MARBELLA, '2026-12-11');
    expect(res.rows[0]).toMatchObject({ pending: 1000000, interest: 38000 });
  });

  it('paid, not yet due and initial quotas do not accrue (unless the project says so)', () => {
    const quotas = [
      quota(1000000, '2026-10-15', { amountPaid: 1000000, status: 'pagado' }),
      quota(1000000, '2026-12-11'),
      quota(1000000, '2026-11-11', { type: 'inicial' }),
    ];
    expect(run(quotas, MARBELLA, '2026-12-11')).toMatchObject({ total: 0, rows: [] });
    expect(run(quotas, { ...MARBELLA, onInitialQuota: true }, '2026-12-11')).toMatchObject({ total: 20000 });
  });
});

describe('Late interest, other settings', () => {
  it('off: nothing', () => {
    expect(run([quota(1000000, '2026-10-15')], { ...MARBELLA, enabled: false }, '2026-12-11')).toMatchObject({ enabled: false, total: 0, rows: [] });
  });

  it('grace: nothing within it; then from the due date or from its end', () => {
    const q = [quota(1000000, '2026-11-11')];
    expect(run(q, { ...MARBELLA, graceDays: 30 }, '2026-12-11').total).toBe(0);
    expect(run(q, { ...MARBELLA, graceDays: 20 }, '2026-12-11').total).toBe(20000);
    expect(run(q, { ...MARBELLA, graceDays: 20, graceMode: 'fromGraceEnd' }, '2026-12-11').total).toBe(6667);
  });

  it('startsOn: days before it are not charged (that day counts)', () => {
    const res = run([quota(1000000, '2026-10-11')], { ...MARBELLA, startsOn: '2026-12-02' }, '2026-12-11');
    expect(res.rows[0]).toMatchObject({ days: 61, chargedDays: 10, interest: 6667 });
  });

  it('a fixed E.A. rate by days: daily rate (1 + E.A.)^(1/365) − 1', () => {
    const res = run([quota(1000000, '2026-11-11')], late({ rateMode: 'fixedMonthly', rateMonthly: 2 }), '2026-12-11');
    // 2 % monthly = 26.824 % E.A.; 30 days ≈ $19.538, and not $20.000 as by monthly ÷ 30
    expect(res.total).toBe(19538);
    expect(run([quota(1000000, '2026-11-11')], late({ rateMode: 'fixed', rateEA: 26.8241794562545 }), '2026-12-11').total).toBe(19538);
  });

  it('the maximum legal rate is the usury of each month', () => {
    const usury = [period('2026-11-01', '2026-11-30', 30), period('2026-12-01', '2026-12-31', 24)];
    const res = run([quota(1000000, '2026-11-20')], late({ dayBasis: 'monthly30' }), '2026-12-10', usury);
    // 10 days of November at (1.30)^(1/12) − 1, 10 of December at (1.24)^(1/12) − 1, each ÷ 30
    const nov = ((1.30 ** (1 / 12)) - 1) / 30 * 10;
    const dec = ((1.24 ** (1 / 12)) - 1) / 30 * 10;
    expect(res.total).toBe(Math.round(1000000 * (nov + dec)));
  });

  it('a fixed rate never goes over the usury of the month', () => {
    const usury = [period('2026-11-01', '2026-11-30', 20)];
    const res = run([quota(1000000, '2026-11-01')], MARBELLA, '2026-11-30', usury);
    expect(res.total).toBe(Math.round(1000000 * ((1.20 ** (1 / 12)) - 1) / 30 * 29));
    expect(res.capped).toBe(true);
  });

  it('a month without a published rate uses the last known one; with none, the maximum legal cannot be computed', () => {
    const res = run([quota(1000000, '2026-12-01')], late({ dayBasis: 'monthly30' }), '2027-01-10', [period('2026-12-01', '2026-12-31', 29.27)]);
    expect(res.total).toBeGreaterThan(0);
    expect(res.staleUsury).toBe(true);
    expect(run([quota(1000000, '2026-12-01')], late({}), '2027-01-10', [])).toMatchObject({ total: 0, missingUsury: true });
    // A fixed rate does not need it
    expect(run([quota(1000000, '2026-11-11')], MARBELLA, '2026-12-11', []).total).toBe(20000);
  });
});

describe('How a project settles arrears, in words', () => {
  it('Marbella', () => {
    expect(describeLatePolicy(MARBELLA)).toBe('2 % mensual sobre el saldo vencido de cada cuota: saldo × 2 % ÷ 30 × días de mora, contados desde el vencimiento. Nunca pasa la tasa máxima legal.');
  });

  it('the maximum legal rate, with grace and business days', () => {
    expect(describeLatePolicy(late({ graceDays: 5 }))).toBe('La tasa máxima legal (usura) de cada mes sobre el saldo vencido de cada cuota, por días calendario. Si la cuota vence en domingo o festivo, la mora empieza después del siguiente día hábil. Si pagas en los primeros 5 días de mora no hay intereses; después se cobran desde el vencimiento.');
    expect(describeLatePolicy(late({ graceDays: 5, graceMode: 'fromGraceEnd' }))).toMatch(/Los primeros 5 días de mora no causan intereses\.$/);
    expect(describeLatePolicy(late({ rateMode: 'fixed', rateEA: 24.5 }))).toMatch(/^24,5 % efectivo anual sobre el saldo vencido/);
  });
});
