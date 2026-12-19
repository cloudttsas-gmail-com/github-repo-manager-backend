import {
  describe, it, expect, beforeAll, afterAll, afterEach,
} from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import ChargeConcept from '../src/models/ChargeConcept.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import {
  conceptWarnings, retroactiveLines, issuedDifferences, raisedRate, EQUAL_AMOUNT_MESSAGE, SCOPE_NARROWED_MESSAGE, setIssuedChargesSource,
} from '../src/services/complex/concepts.service.js';

const EQUAL_TEXT = 'La ley reparte la administración por coeficiente. Confirma que así lo aprobó la asamblea';

// Pure functions first: plain objects shaped like the documents
const id = () => new mongoose.Types.ObjectId();
const unit = (fields = {}) => ({
  _id: id(), block: 'A', number: '101', kind: 'apartment', unitType: '', coefficient: null, monthlyAmount: null, status: 'active', ...fields,
});
const concept = (fields = {}) => ({
  _id: id(),
  name: 'Administración',
  kind: 'ordinary',
  rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 1000000 }],
  unitQuantities: [],
  scope: {},
  recurrence: 'monthly',
  installments: null,
  startsOn: '2027-01',
  endsOn: null,
  roundTo: 1,
  dueDay: 10,
  earlyPayment: null,
  active: true,
  ...fields,
});
const codes = (warnings) => warnings.map((w) => w.code);

describe('concept warnings', () => {
  it('warns EQUAL_AMOUNT on an ordinary concept with the same amount, with the text of the spec', () => {
    const units = [unit({ number: '101', coefficient: 40 }), unit({ number: '102', coefficient: 60 })];
    const equal = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 300000 }] });
    const warning = conceptWarnings(equal, units).find((w) => w.code === 'EQUAL_AMOUNT');
    expect(warning.message).toBe(EQUAL_TEXT);
    expect(EQUAL_AMOUNT_MESSAGE).toBe(EQUAL_TEXT);
  });

  it('does not warn EQUAL_AMOUNT when every coefficient is the same, nor on other kinds', () => {
    const same = [unit({ number: '101', coefficient: 50 }), unit({ number: '102', coefficient: 50 })];
    const equal = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 300000 }] });
    expect(codes(conceptWarnings(equal, same))).not.toContain('EQUAL_AMOUNT');
    const mixed = [unit({ number: '101', coefficient: 40 }), unit({ number: '102', coefficient: 60 })];
    expect(codes(conceptWarnings({ ...equal, kind: 'parking' }, mixed))).not.toContain('EQUAL_AMOUNT');
  });

  it('warns COEFFICIENTS_NOT_100 when the coefficients in scope do not add up to 100', () => {
    const units = [unit({ number: '101', coefficient: 40 }), unit({ number: '102', coefficient: 59.5 })];
    const warning = conceptWarnings(concept(), units).find((w) => w.code === 'COEFFICIENTS_NOT_100');
    expect(warning.message).toMatch(/99,5/);
    const exact = [unit({ number: '101', coefficient: 40.005 }), unit({ number: '102', coefficient: 60 })];
    expect(codes(conceptWarnings(concept(), exact))).not.toContain('COEFFICIENTS_NOT_100');
  });

  it('warns MISSING_UNITS with the count and the first labels', () => {
    const units = [
      unit({ number: '101', coefficient: 100 }),
      ...['102', '103', '104', '105', '106', '107'].map((number) => unit({ number })),
    ];
    const warning = conceptWarnings(concept(), units).find((w) => w.code === 'MISSING_UNITS');
    expect(warning.count).toBe(6);
    expect(warning.message).toMatch(/^6 apartamentos/);
    expect(warning.message).toContain('A-102');
    expect(warning.message).not.toContain('A-107');
  });

  it('checks the coefficients of the whole complex, only for the administration, and warns a narrowed scope', () => {
    const units = [unit({ block: 'A', number: '101', coefficient: 40 }), unit({ block: 'B', number: '101', coefficient: 60 })];
    const towerA = concept({ scope: { blocks: ['A'] } });
    const warnings = conceptWarnings(towerA, units);
    expect(codes(warnings)).toEqual(['SCOPE_NARROWED']);
    expect(warnings[0].message).toBe(SCOPE_NARROWED_MESSAGE);
    expect(codes(conceptWarnings(concept({ scope: { excludedUnitIds: [units[1]._id] } }), units))).toEqual(['SCOPE_NARROWED']);
    expect(codes(conceptWarnings(concept(), units))).toEqual([]);
    // Other kinds by coefficient: no sum warning, no scope warning
    const short = [unit({ number: '101', coefficient: 40 })];
    expect(codes(conceptWarnings(concept({ kind: 'parking', scope: { blocks: ['A'] } }), short))).toEqual([]);
    expect(codes(conceptWarnings(concept(), short))).toEqual(['COEFFICIENTS_NOT_100']);
  });

  it('warns EXTRAORDINARY_70 when the extraordinary goes over four times the ordinary month', () => {
    const units = [unit({ coefficient: 100 })];
    const extra = (totalBudget, fields = {}) => concept({
      kind: 'extraordinary', recurrence: 'once', rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget }], ...fields,
    });
    expect(codes(conceptWarnings(extra(4000001), units, { ordinaryMonthlyTotal: 1000000 }))).toContain('EXTRAORDINARY_70');
    expect(codes(conceptWarnings(extra(4000000), units, { ordinaryMonthlyTotal: 1000000 }))).not.toContain('EXTRAORDINARY_70');
    // In installments the whole amount counts, not one installment
    const sixParts = extra(6000000, { recurrence: 'installments', installments: 6 });
    expect(codes(conceptWarnings(sixParts, units, { ordinaryMonthlyTotal: 1000000 }))).toContain('EXTRAORDINARY_70');
    // Without an ordinary concept there is nothing to compare with
    expect(codes(conceptWarnings(extra(9000000), units, { ordinaryMonthlyTotal: 0 }))).not.toContain('EXTRAORDINARY_70');
  });
});

describe('raised rate', () => {
  const units = [unit({ number: '101', coefficient: 50, unitType: 'A', monthlyAmount: 200000 }), unit({ number: '102', coefficient: 50, unitType: 'B', monthlyAmount: 300000 })];
  const [u1, u2] = units;

  it('raises by percent from the rate in force at `from`, in the five modes', () => {
    const rates = (rate) => [{ from: '2027-01', ...rate, totalBudget: 1 }, { from: '2027-02', ...rate }];
    expect(raisedRate(concept({ rates: rates({ amountMode: 'coefficient', totalBudget: 1000000 }) }), '2027-03', { mode: 'percent', value: 10 }, units))
      .toMatchObject({ from: '2027-03', amountMode: 'coefficient', totalBudget: 1100000 });
    expect(raisedRate(concept({ rates: rates({ amountMode: 'equal', equalAmount: 300000 }) }), '2027-03', { mode: 'percent', value: 5 }, units))
      .toMatchObject({ amountMode: 'equal', equalAmount: 315000 });
    const quantity = concept({ rates: rates({ amountMode: 'quantity', unitPrice: 50000 }), unitQuantities: [{ unitId: u1._id, quantity: 2 }] });
    expect(raisedRate(quantity, '2027-03', { mode: 'percent', value: 10 }, units)).toMatchObject({ amountMode: 'quantity', unitPrice: 55000 });
    const group = raisedRate(concept({ rates: rates({ amountMode: 'by_group', groupBy: 'unitType', groupAmounts: [{ group: 'A', amount: 400000 }, { group: 'B', amount: 320000 }] }) }), '2027-03', { mode: 'percent', value: 10 }, units);
    expect(group).toMatchObject({ amountMode: 'by_group', groupBy: 'unitType', groupAmounts: [{ group: 'A', amount: 440000 }, { group: 'B', amount: 352000 }] });
    // per_unit: written amounts and the unit's monthly amount when none is written
    const perUnit = raisedRate(concept({ rates: rates({ amountMode: 'per_unit', unitAmounts: [{ unitId: u1._id, amount: 100000 }] }) }), '2027-03', { mode: 'percent', value: 10 }, units);
    expect(perUnit.amountMode).toBe('per_unit');
    expect(new Map(perUnit.unitAmounts.map((e) => [String(e.unitId), e.amount]))).toEqual(new Map([[String(u1._id), 110000], [String(u2._id), 330000]]));
  });

  it('takes a new budget, a fixed amount or manual amounts', () => {
    expect(raisedRate(concept(), '2027-03', { mode: 'budget', value: 1200000 }, units)).toMatchObject({ amountMode: 'coefficient', totalBudget: 1200000 });
    const equal = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 300000 }] });
    expect(raisedRate(equal, '2027-03', { mode: 'amount', value: 20000 }, units)).toMatchObject({ equalAmount: 320000 });
    const manual = raisedRate(concept(), '2027-03', { mode: 'manual', unitAmounts: [{ unitId: String(u2._id), amount: 600000 }] }, units);
    expect(manual.amountMode).toBe('per_unit');
    // Units not written keep what they pay today
    expect(new Map(manual.unitAmounts.map((e) => [String(e.unitId), e.amount]))).toEqual(new Map([[String(u1._id), 500000], [String(u2._id), 600000]]));
  });

  it('refuses a budget on a concept not by coefficient and a bad value', () => {
    const equal = concept({ rates: [{ from: '2027-01', amountMode: 'equal', equalAmount: 300000 }] });
    expect(() => raisedRate(equal, '2027-03', { mode: 'budget', value: 1 }, units)).toThrow(/coeficiente/);
    expect(() => raisedRate(concept(), '2027-03', { mode: 'percent', value: 'x' }, units)).toThrow();
    expect(() => raisedRate(concept(), '2027-03', { mode: 'percent', value: -100 }, units)).toThrow();
    expect(() => raisedRate(concept(), '2027-03', { mode: 'magic', value: 1 }, units)).toThrow();
  });
});

describe('retroactive', () => {
  const u1 = unit({ number: '101', coefficient: 50 });
  const u2 = unit({ number: '102', coefficient: 50 });
  const units = [u1, u2];
  const admin = concept({ rates: [{ from: '2026-01', amountMode: 'coefficient', totalBudget: 1000000 }], startsOn: '2026-01' });
  const charge = (u, period, amount, status = 'pending') => ({ unitId: u._id, conceptId: admin._id, period, amount, status });

  it('adds up the issued months from `from` and leaves out the voided ones', () => {
    const newRate = { from: '2027-01', amountMode: 'coefficient', totalBudget: 1100000 };
    const charges = [
      charge(u1, '2026-12', 500000),
      charge(u1, '2027-01', 500000), charge(u1, '2027-02', 500000, 'voided'), charge(u1, '2027-03', 500000, 'paid'),
      charge(u2, '2027-01', 500000), charge(u2, '2027-03', 500000),
    ];
    const lines = retroactiveLines(admin, newRate, charges, units);
    expect(lines).toEqual([
      { unitId: u1._id, amount: 100000, periods: ['2027-01', '2027-03'] },
      { unitId: u2._id, amount: 100000, periods: ['2027-01', '2027-03'] },
    ]);
  });

  it('a unit whose amount goes down gets no retroactive and comes in decreases', () => {
    const newRate = { from: '2027-01', amountMode: 'per_unit', unitAmounts: [{ unitId: u1._id, amount: 600000 }, { unitId: u2._id, amount: 450000 }] };
    const charges = [charge(u1, '2027-01', 500000), charge(u2, '2027-01', 500000)];
    const { retroactive, decreases } = issuedDifferences(admin, newRate, charges, units);
    expect(retroactive).toEqual([{ unitId: u1._id, amount: 100000, periods: ['2027-01'] }]);
    expect(decreases).toEqual([{ unitId: u2._id, amount: 50000, periods: ['2027-01'] }]);
  });

  it('a second raise compares with what was charged, retroactives included', () => {
    const one = unit({ number: '101', coefficient: 100 });
    const raisedOnce = concept({
      startsOn: '2026-12',
      rates: [{ from: '2026-12', amountMode: 'equal', equalAmount: 100000 }, { from: '2027-01', amountMode: 'equal', equalAmount: 110000 }],
    });
    const own = (period) => ({ unitId: one._id, conceptId: raisedOnce._id, period, amount: 100000, status: 'pending' });
    // First raise (Jan → 110.000) confirmed in March: a retroactive of 10.000 for each of Jan, Feb and Mar
    const firstRetro = {
      unitId: one._id, conceptId: id(), sourceConceptId: raisedOnce._id, status: 'pending', periods: ['2027-01', '2027-02', '2027-03'],
      retroactiveFor: [{ period: '2027-01', amount: 10000 }, { period: '2027-02', amount: 10000 }, { period: '2027-03', amount: 10000 }],
    };
    const voidedRetro = { ...firstRetro, status: 'voided' };
    const charges = [own('2027-01'), own('2027-02'), own('2027-03'), firstRetro, voidedRetro];
    // Second raise from Feb → 120.000: Feb and Mar 10.000 more each, Jan nothing new
    const newRate = { from: '2027-02', amountMode: 'equal', equalAmount: 120000 };
    expect(issuedDifferences(raisedOnce, newRate, charges, [one])).toEqual({
      retroactive: [{ unitId: one._id, amount: 20000, periods: ['2027-02', '2027-03'] }], decreases: [], skipped: [],
    });
  });

  it('gives the charged units now inactive or out of the concept as skipped', () => {
    const gone = unit({ number: '103', coefficient: 10, status: 'inactive' });
    const outside = unit({ block: 'B', number: '101', coefficient: 10 });
    const towerA = { ...admin, scope: { blocks: ['A'] } };
    const newRate = { from: '2027-01', amountMode: 'coefficient', totalBudget: 1100000 };
    const charges = [charge(u1, '2027-01', 500000), charge(gone, '2027-01', 1), charge(outside, '2027-01', 1), charge(outside, '2027-02', 1)];
    const { retroactive, skipped } = issuedDifferences(towerA, newRate, charges, [...units, gone, outside]);
    expect(retroactive).toEqual([{ unitId: u1._id, amount: 50000, periods: ['2027-01'] }]);
    expect(skipped).toEqual(expect.arrayContaining([
      { unitId: gone._id, label: 'A-103', reason: 'inactive', periods: ['2027-01'] },
      { unitId: outside._id, label: 'B-101', reason: 'out_of_scope', periods: ['2027-01', '2027-02'] },
    ]));
    expect(skipped).toHaveLength(2);
  });
});

describe('concept model', () => {
  it('keeps rates in order and from the start on', async () => {
    const base = { tenantId: id(), companyId: id(), name: 'Administración', kind: 'ordinary', startsOn: '2027-01' };
    const rate = (from) => ({ from, amountMode: 'equal', equalAmount: 1 });
    // The check is a pre('validate') hook, so it runs on validate() (and save), not validateSync()
    const errorsOf = (rates) => new ChargeConcept({ ...base, rates }).validate().then(() => ({}), (error) => error.errors);
    expect(await errorsOf([rate('2027-01'), rate('2027-03')])).toEqual({});
    expect((await errorsOf([rate('2026-12')]))['rates.0.from'].message).toBe('Un valor no puede regir antes de que empiece el cobro');
    // Same month as the one before: a later raise of that month, allowed
    expect(await errorsOf([rate('2027-03'), rate('2027-03')])).toEqual({});
    expect((await errorsOf([rate('2027-03'), rate('2027-02')]))['rates.1.from'].message).toBe('Un valor no puede regir antes del anterior');
  });
});

// Endpoints
describe('Complex charge concepts', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];
  let issued = [];

  const makeAdmin = async (tenant, key) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@ccon.test`, passwordHash: 'Password123!', fullName: `Admin ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role: 'tenant_admin' })}` };
  };
  const q = (company = ctx.company) => `companyId=${company._id}`;
  const post = (path, body, as = ctx.admin, company = ctx.company) => request(app).post(`/api/complex${path}?${q(company)}`).set(as).send(body);
  const put = (path, body) => request(app).put(`/api/complex${path}?${q()}`).set(ctx.admin).send(body);
  const get = (path, query = '') => request(app).get(`/api/complex${path}?${q()}${query}`).set(ctx.admin);
  const admin = (fields = {}) => ({
    name: 'Administración', kind: 'ordinary', amountMode: 'coefficient', totalBudget: 1000000, startsOn: '2027-01', dueDay: 10, ...fields,
  });
  const byUnit = (lines) => new Map(lines.map((l) => [String(l.unitId), l.amount]));

  beforeAll(async () => {
    await request(app).get('/api/health');
    ctx.tenant = await Tenant.create({ name: `Complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Other complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Complex project ${stamp}`, slug: `ccon-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Other project ${stamp}`, slug: `ccon-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    ctx.admin = await makeAdmin(ctx.tenant, 'admin');
    ctx.otherAdmin = await makeAdmin(other, 'other');
    const base = { tenantId: ctx.tenant._id, companyId: ctx.company._id, block: 'A' };
    ctx.u1 = await PropertyUnit.create({ ...base, number: '101', coefficient: 40, unitType: 'A' });
    ctx.u2 = await PropertyUnit.create({ ...base, number: '102', coefficient: 60, unitType: 'B' });
    ctx.foreign = await PropertyUnit.create({ tenantId: other._id, companyId: ctx.otherCompany._id, block: 'A', number: '101', coefficient: 100 });
    setIssuedChargesSource(async (scope, conceptId, from) => issued
      .filter((c) => String(c.sourceConceptId) === String(conceptId) || (String(c.conceptId) === String(conceptId) && c.period >= from)));
  });

  afterAll(async () => {
    setIssuedChargesSource(null);
    await ChargeConcept.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  afterEach(async () => {
    issued = [];
    await ChargeConcept.deleteMany({ tenantId: { $in: tenantIds } });
  });

  it('previews the amount of each unit without saving', async () => {
    const res = await post('/concepts/preview', admin());
    expect(res.statusCode).toBe(200);
    expect(byUnit(res.body.data.lines)).toEqual(new Map([[String(ctx.u1._id), 400000], [String(ctx.u2._id), 600000]]));
    expect(res.body.data.lines[0].label).toBe('A-101');
    expect(res.body.data).toMatchObject({ period: '2027-01', total: 1000000, warnings: [] });
    expect(await ChargeConcept.countDocuments({ tenantId: ctx.tenant._id })).toBe(0);
  });

  it('creates a concept with a first rate from its start and logs it', async () => {
    const res = await post('/concepts', admin());
    expect(res.statusCode).toBe(201);
    expect(res.body.data.concept).toMatchObject({ name: 'Administración', kind: 'ordinary', startsOn: '2027-01', dueDay: 10 });
    expect(res.body.data.concept.rates).toEqual([expect.objectContaining({ from: '2027-01', amountMode: 'coefficient', totalBudget: 1000000 })]);
    const list = await get('/concepts');
    expect(list.body.data).toHaveLength(1);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'CREATE_CHARGE_CONCEPT' })).toBe(1);
  });

  it('warnings never block saving', async () => {
    const res = await post('/concepts', admin({ amountMode: 'equal', equalAmount: 300000, totalBudget: undefined }));
    expect(res.statusCode).toBe(201);
    expect(res.body.data.warnings).toEqual([expect.objectContaining({ code: 'EQUAL_AMOUNT', message: EQUAL_TEXT })]);
    const missing = await post('/concepts', admin({ name: 'Parqueadero', kind: 'parking', amountMode: 'per_unit', totalBudget: undefined, unitAmounts: [{ unitId: ctx.u1._id, amount: 50000 }] }));
    expect(missing.statusCode).toBe(201);
    expect(missing.body.data.warnings.map((w) => w.code)).toEqual(['MISSING_UNITS']);
  });

  it('checks the amounts of each way of computing', async () => {
    const bad = [
      admin({ totalBudget: 0 }),
      admin({ amountMode: 'equal', totalBudget: undefined }),
      admin({ amountMode: 'quantity', unitPrice: 50000 }),
      admin({ amountMode: 'quantity', unitPrice: 0, unitQuantities: [{ unitId: ctx.u1._id, quantity: 2 }] }),
      admin({ amountMode: 'by_group', groupBy: 'unitType', groupAmounts: [] }),
      admin({ amountMode: 'by_group', groupAmounts: [{ group: 'A', amount: 1 }] }),
      admin({ amountMode: 'magic' }),
      admin({ totalBudget: 10.5 }),
      admin({ kind: 'retroactive' }),
      admin({ startsOn: '2027-13' }),
      admin({ name: '' }),
    ];
    for (const body of bad) {
      const res = await post('/concepts', body);
      expect([res.statusCode, body]).toEqual([400, body]);
      expect(res.body.message).toMatch(/[a-záéíóúñ]/);
    }
    const quantity = await post('/concepts', admin({ name: 'Parqueadero', kind: 'parking', amountMode: 'quantity', unitPrice: 50000, unitQuantities: [{ unitId: ctx.u2._id, quantity: 2 }] }));
    expect(quantity.statusCode).toBe(201);
    const perUnit = await post('/concepts', admin({ amountMode: 'per_unit', totalBudget: undefined }));
    expect(perUnit.statusCode).toBe(201);
    expect(await ChargeConcept.countDocuments({ tenantId: ctx.tenant._id })).toBe(2);
  });

  it('only takes units of this complex', async () => {
    const res = await post('/concepts', admin({ name: 'Parqueadero', kind: 'parking', amountMode: 'quantity', unitPrice: 50000, unitQuantities: [{ unitId: ctx.foreign._id, quantity: 2 }] }));
    expect(res.statusCode).toBe(404);
    const scope = await post('/concepts/preview', admin({ scope: { excludedUnitIds: ['nope'] } }));
    expect(scope.statusCode).toBe(404);
    // Another complex does not see these concepts
    await post('/concepts', admin());
    const other = await request(app).get(`/api/complex/concepts?${q(ctx.otherCompany)}`).set(ctx.otherAdmin);
    expect(other.body.data).toEqual([]);
  });

  it('proposes 1 % of the administration budget for the contingency fund, and it can be changed', async () => {
    await post('/concepts', admin());
    const preview = await post('/concepts/preview', { name: 'Fondo de imprevistos', kind: 'contingency_fund', startsOn: '2027-01' });
    expect(preview.statusCode).toBe(200);
    // 1.000.000 a month → 12.000.000 a year → 120.000 a year, 10.000 a month
    expect(preview.body.data.proposedBudget).toBe(120000);
    expect(preview.body.data.total).toBe(10000);
    const changed = await post('/concepts', { name: 'Fondo de imprevistos', kind: 'contingency_fund', amountMode: 'coefficient', totalBudget: 15000, startsOn: '2027-01' });
    expect(changed.statusCode).toBe(201);
    expect(changed.body.data.concept.rates[0].totalBudget).toBe(15000);
  });

  it('proposes the monthly fund exactly, counting only the administration in force that month', async () => {
    await post('/concepts', admin({ totalBudget: 1000049 }));
    // Ended and one-time ordinary concepts are not the administration of 2027-01
    await post('/concepts', admin({ name: 'Administración 2026', startsOn: '2026-01', endsOn: '2026-12', totalBudget: 5000000 }));
    await post('/concepts', admin({ name: 'Ajuste', recurrence: 'once', totalBudget: 7000000 }));
    const preview = await post('/concepts/preview', { name: 'Fondo de imprevistos', kind: 'contingency_fund', startsOn: '2027-01' });
    // 1 % of 1.000.049 is 10.000 a month (a year's 120.006 / 12 would round to 10.001)
    expect(preview.body.data.proposedBudget).toBe(120006);
    expect(preview.body.data.rate.totalBudget).toBe(10000);
    expect(preview.body.data.total).toBe(10000);
  });

  it('previews scope, quantity and rounding changes until they are confirmed', async () => {
    const created = (await post('/concepts', admin())).body.data.concept;
    const change = { scope: { excludedUnitIds: [String(ctx.u1._id)] } };
    const preview = await put(`/concepts/${created._id}`, change);
    expect(preview.statusCode).toBe(200);
    expect(preview.body.data.confirmed).toBe(false);
    expect(preview.body.data.lines.find((l) => l.unitId === String(ctx.u1._id))).toMatchObject({ before: 400000, after: 0 });
    expect(preview.body.data.warnings.map((w) => w.code)).toContain('SCOPE_NARROWED');
    expect((await ChargeConcept.findById(created._id).lean()).scope.excludedUnitIds).toHaveLength(0);
    const done = await put(`/concepts/${created._id}`, { ...change, confirm: true, expectedVersion: preview.body.data.version });
    expect(done.body.data.confirmed).toBe(true);
    expect((await ChargeConcept.findById(created._id).lean()).scope.excludedUnitIds).toHaveLength(1);
    // A name alone saves at once
    expect((await put(`/concepts/${created._id}`, { name: 'Admin' })).body.data.confirmed).toBe(true);
  });

  it('warns EXTRAORDINARY_70 when a raise takes a monthly extraordinary over the line', async () => {
    await post('/concepts', admin());
    const extra = (await post('/concepts', admin({ name: 'Obras', kind: 'extraordinary', totalBudget: 500000, endsOn: '2027-06' }))).body;
    expect(extra.data.warnings.map((w) => w.code)).not.toContain('EXTRAORDINARY_70');
    const raise = await post(`/concepts/${extra.data.concept._id}/increase`, { from: '2027-02', change: { mode: 'budget', value: 1000000 } });
    expect(raise.body.data.warnings.map((w) => w.code)).toContain('EXTRAORDINARY_70');
  });

  it('refuses a confirmation when the concept changed in any way after the preview', async () => {
    const created = (await post('/concepts', admin())).body.data.concept;
    const raise = { from: '2027-02', change: { mode: 'percent', value: 10 } };
    const preview = await post(`/concepts/${created._id}/increase`, raise);
    // Someone else excludes a unit meanwhile: the last rate is the same, the concept is not
    const otherPreview = await put(`/concepts/${created._id}`, { scope: { excludedUnitIds: [String(ctx.u1._id)] } });
    const other = await put(`/concepts/${created._id}`, { scope: { excludedUnitIds: [String(ctx.u1._id)] }, confirm: true, expectedVersion: otherPreview.body.data.version });
    expect(other.body.data.confirmed).toBe(true);
    const stale = await post(`/concepts/${created._id}/increase`, { ...raise, confirm: true, expectedVersion: preview.body.data.version });
    expect(stale.statusCode).toBe(409);
    expect(stale.body.message).toBe('El cobro cambió mientras lo revisabas. Vuelve a revisar');
    expect((await ChargeConcept.findById(created._id).lean()).rates).toHaveLength(1);
    // A second confirm of the same PUT preview is stale too
    const again = await put(`/concepts/${created._id}`, { scope: {}, confirm: true, expectedVersion: otherPreview.body.data.version });
    expect(again.statusCode).toBe(409);
  });

  it('keeps the amounts of an extraordinary in installments and of a one-time concept', async () => {
    const extra = (await post('/concepts', admin({ name: 'Fachada', kind: 'extraordinary', recurrence: 'installments', installments: 6 }))).body.data.concept;
    const res = await put(`/concepts/${extra._id}`, { totalBudget: 2000000, from: '2027-03' });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe('Una cuota extraordinaria no se aumenta; crea otra');
    const once = (await post('/concepts', admin({ name: 'Pintura', kind: 'other', recurrence: 'once' }))).body.data.concept;
    expect((await post(`/concepts/${once._id}/increase`, { from: '2027-03', change: { mode: 'percent', value: 10 } })).statusCode).toBe(400);
    const put400 = await put(`/concepts/${once._id}`, { totalBudget: 2000000, from: '2027-03' });
    expect(put400.statusCode).toBe(400);
    expect(put400.body.message).toBe('Un cobro de una sola vez no se aumenta; crea otro');
  });

  it('warns EXTRAORDINARY_70 against the ordinary month', async () => {
    await post('/concepts', admin());
    const res = await post('/concepts/preview', admin({ name: 'Fachada', kind: 'extraordinary', recurrence: 'installments', installments: 6, totalBudget: 6000000 }));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.warnings.map((w) => w.code)).toContain('EXTRAORDINARY_70');
    expect(res.body.data.total).toBe(1000000);
  });

  it('changes amounts only by adding a rate, never deletes and deactivates', async () => {
    const created = (await post('/concepts', admin())).body.data.concept;
    const noFrom = await put(`/concepts/${created._id}`, { totalBudget: 1200000 });
    expect(noFrom.statusCode).toBe(400);
    const change = { totalBudget: 1200000, from: '2027-04', name: 'Administración 2027' };
    const preview = await put(`/concepts/${created._id}`, change);
    expect(preview.statusCode).toBe(200);
    expect(preview.body.data).toMatchObject({ confirmed: false, version: created.updatedAt, total: { before: 1000000, after: 1200000 } });
    expect((await ChargeConcept.findById(created._id).lean()).rates).toHaveLength(1);
    expect((await put(`/concepts/${created._id}`, { ...change, confirm: true })).statusCode).toBe(409);
    const res = await put(`/concepts/${created._id}`, { ...change, confirm: true, expectedVersion: preview.body.data.version });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.confirmed).toBe(true);
    expect(res.body.data.concept.name).toBe('Administración 2027');
    expect(res.body.data.concept.rates.map((r) => [r.from, r.totalBudget])).toEqual([['2027-01', 1000000], ['2027-04', 1200000]]);
    for (const from of ['2027-02', '2026-12']) {
      expect((await put(`/concepts/${created._id}`, { totalBudget: 1, from })).statusCode).toBe(400);
    }
    const before = await put(`/concepts/${created._id}`, { totalBudget: 1, from: '2027-03' });
    expect(before.body.message).toBe('El nuevo valor debe regir desde abril de 2027 o después');
    // The month the current value started is allowed (only a preview here)
    expect((await put(`/concepts/${created._id}`, { totalBudget: 1300000, from: '2027-04' })).body.data).toMatchObject({ confirmed: false, total: { before: 1200000, after: 1300000 } });
    const bad = await put(`/concepts/${created._id}`, { amountMode: 'equal', from: '2027-06' });
    expect(bad.statusCode).toBe(400);
    expect((await put(`/concepts/${created._id}`, { kind: 'parking' })).statusCode).toBe(400);
    expect((await request(app).delete(`/api/complex/concepts/${created._id}?${q()}`).set(ctx.admin)).statusCode).toBe(404);
    const off = await put(`/concepts/${created._id}`, { active: false });
    expect(off.body.data.concept.active).toBe(false);
    const saved = await ChargeConcept.findById(created._id).lean();
    expect(saved.rates).toHaveLength(2);
    expect(saved.active).toBe(false);
    expect((await put(`/concepts/${id()}`, { active: false })).statusCode).toBe(404);
  });

  it('raises with a dry run that saves nothing and gives the retroactive of the issued months', async () => {
    const created = (await post('/concepts', admin())).body.data.concept;
    issued = [
      { unitId: ctx.u1._id, conceptId: created._id, period: '2027-01', amount: 400000, status: 'pending' },
      { unitId: ctx.u1._id, conceptId: created._id, period: '2027-02', amount: 400000, status: 'voided' },
      { unitId: ctx.u1._id, conceptId: created._id, period: '2027-03', amount: 400000, status: 'paid' },
      { unitId: ctx.u2._id, conceptId: created._id, period: '2027-01', amount: 600000, status: 'pending' },
    ];
    // Approved in March, in force from February: January stays, February was voided, March is paid
    const dry = await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'percent', value: 10 }, dryRun: true });
    expect(dry.statusCode).toBe(200);
    expect(dry.body.data.newRate).toMatchObject({ from: '2027-02', amountMode: 'coefficient', totalBudget: 1100000 });
    expect(dry.body.data.retroactive).toEqual([{ unitId: String(ctx.u1._id), amount: 40000, periods: ['2027-03'] }]);
    expect(dry.body.data.decreases).toEqual([]);
    expect(dry.body.data.lines.find((l) => l.unitId === String(ctx.u2._id))).toMatchObject({ before: 600000, after: 660000 });
    expect((await ChargeConcept.findById(created._id).lean()).rates).toHaveLength(1);

    expect(dry.body.data).toMatchObject({ confirmed: false, version: created.updatedAt });
    // Without confirm it is only a preview; a confirmation needs the preview's last rate
    const plainCall = await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'percent', value: 10 } });
    expect(plainCall.body.data.confirmed).toBe(false);
    const stale = await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'percent', value: 10 }, confirm: true, expectedVersion: '2000-01-01T00:00:00.000Z' });
    expect(stale.statusCode).toBe(409);
    expect(stale.body.message).toBe('El cobro cambió mientras lo revisabas. Vuelve a revisar');
    expect((await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'percent', value: 10 }, confirm: true })).statusCode).toBe(409);
    expect((await ChargeConcept.findById(created._id).lean()).rates).toHaveLength(1);
    const done = await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'percent', value: 10 }, confirm: true, expectedVersion: dry.body.data.version });
    expect(done.statusCode).toBe(200);
    expect(done.body.data.retroactive).toHaveLength(1);
    const saved = await ChargeConcept.findById(created._id).lean();
    expect(saved.rates.map((r) => [r.from, r.totalBudget])).toEqual([['2027-01', 1000000], ['2027-02', 1100000]]);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'RAISE_CHARGE_CONCEPT' })).toBe(1);
  });

  it('raises from the month the current value started, and a second raise of that month asks only the new difference', async () => {
    const created = (await post('/concepts', admin())).body.data.concept;
    const own = (u, period, amount) => ({ unitId: u._id, conceptId: created._id, period, amount, status: 'pending' });
    issued = [own(ctx.u1, '2027-01', 400000), own(ctx.u1, '2027-02', 400000), own(ctx.u2, '2027-01', 600000), own(ctx.u2, '2027-02', 600000)];
    // Approved in March, in force from January, when the concept started
    const raise = { from: '2027-01', change: { mode: 'percent', value: 10 } };
    const preview = await post(`/concepts/${created._id}/increase`, raise);
    expect(preview.statusCode).toBe(200);
    expect(preview.body.data.retroactive).toEqual([
      { unitId: String(ctx.u1._id), amount: 80000, periods: ['2027-01', '2027-02'] },
      { unitId: String(ctx.u2._id), amount: 120000, periods: ['2027-01', '2027-02'] },
    ]);
    const done = await post(`/concepts/${created._id}/increase`, { ...raise, confirm: true, expectedVersion: preview.body.data.version });
    expect(done.statusCode).toBe(200);
    const saved = await ChargeConcept.findById(created._id).lean();
    expect(saved.rates.map((r) => [r.from, r.totalBudget])).toEqual([['2027-01', 1000000], ['2027-01', 1100000]]);

    // The first retroactive, as charged: the second raise of January compares with 440.000 and 660.000
    const retro = (u, amount) => ({
      unitId: u._id, conceptId: id(), sourceConceptId: created._id, status: 'pending', periods: ['2027-01', '2027-02'],
      retroactiveFor: [{ period: '2027-01', amount }, { period: '2027-02', amount }],
    });
    issued = [...issued, retro(ctx.u1, 40000), retro(ctx.u2, 60000)];
    const second = await post(`/concepts/${created._id}/increase`, { from: '2027-01', change: { mode: 'budget', value: 1200000 } });
    expect(second.statusCode).toBe(200);
    // The last rate appended rules January
    expect(second.body.data.lines.find((l) => l.unitId === String(ctx.u1._id))).toMatchObject({ before: 440000, after: 480000 });
    expect(second.body.data.retroactive).toEqual([
      { unitId: String(ctx.u1._id), amount: 80000, periods: ['2027-01', '2027-02'] },
      { unitId: String(ctx.u2._id), amount: 120000, periods: ['2027-01', '2027-02'] },
    ]);
  });

  it('refuses to raise an extraordinary in installments, and a bad from', async () => {
    const extra = (await post('/concepts', admin({ name: 'Fachada', kind: 'extraordinary', recurrence: 'installments', installments: 6 }))).body.data.concept;
    const res = await post(`/concepts/${extra._id}/increase`, { from: '2027-03', change: { mode: 'percent', value: 10 } });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe('Una cuota extraordinaria no se aumenta; crea otra');
    const created = (await post('/concepts', admin())).body.data.concept;
    for (const from of ['2026-06', 'enero', undefined]) {
      expect((await post(`/concepts/${created._id}/increase`, { from, change: { mode: 'percent', value: 10 } })).statusCode).toBe(400);
    }
    const unknown = await post(`/concepts/${created._id}/increase`, { from: '2027-02', change: { mode: 'manual', unitAmounts: [{ unitId: ctx.foreign._id, amount: 1 }] } });
    expect(unknown.statusCode).toBe(404);
  });
});
