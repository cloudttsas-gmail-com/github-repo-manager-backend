import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { buildSalePlan } from '../src/services/paymentPlanRules.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';

// A buyer separates the unit with 500,000 and pays the other 2,800,000 of the initial quota later: each
// initial quota keeps the value and date agreed, never the total split in equal parts.
// The schedule endpoints use transactions: run this suite against a replica set.
const stamp = Date.now();
const password = 'Password123!';
const TOTAL = 33300000; // 3,300,000 initial + 10 quotas of 3,000,000
const bogota = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const ROWS = [
  { number: 1, value: 500000, dueDate: '2027-01-20' },
  { number: 2, value: 2800000, dueDate: '2027-02-10' },
];

describe('Initial quotas with their own value', () => {
  let owner;
  let scope;
  let client;

  const auth = (req) => req.set('Authorization', `Bearer ${owner.token}`);
  const generate = (contract, extra = {}) => auth(request(app).post(`/api/payment-schedule/generate?companyId=${owner.companyId}`)).send({
    contractId: contract._id, totalValue: TOTAL, installmentsCount: 10, installmentValue: 3000000,
    startDate: '2027-01-15', paymentDay: 15, initialQuotas: ROWS, reason: 'Inicial pactada', ...extra,
  });
  const newContract = async (quotas = [], extra = {}) => {
    const contract = await Contract.create({
      ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: TOTAL, installmentsCount: 10, installmentValue: 3000000, ...extra,
    });
    if (quotas.length) await Quota.insertMany(quotas.map((q) => ({ ...scope, contract: contract._id, type: 'inicial', ...q })));
    return contract;
  };
  const quotasOf = async (contract, type) => (await Quota.find({ contract: contract._id, type }).sort({ number: 1 }).lean());
  const brief = (quotas) => quotas.map((q) => [q.number, q.value, q.dueDate && bogota(q.dueDate), q.status]);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner initials', fullName: 'Owner initials', email: `owner.${stamp}@initials.test`,
      password, confirmPassword: password, tenantName: `Tenant initials ${stamp}`, companyName: `Company initials ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    client = await Client.create({ ...scope, name: 'Initial Buyer', idNumber: `I${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    const tenantId = owner?.tenantId;
    for (const Model of [PaymentAttempt, Quota, Contract, Lot, Client, UserCompany, User, Company]) await Model.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /initials\.test$/ });
  });

  it('each one keeps its value and date, and the ordinary quotas start the month after the last one', async () => {
    const contract = await newContract();
    const res = await generate(contract);
    expect(res.body.message).toMatch(/generado/);
    expect(brief(await quotasOf(contract, 'inicial'))).toEqual([
      [1, 500000, '2027-01-20', 'pendiente'], [2, 2800000, '2027-02-10', 'pendiente'],
    ]);
    const normal = await quotasOf(contract, 'normal');
    expect(normal).toHaveLength(10);
    expect(bogota(normal[0].dueDate)).toBe('2027-03-15');
    expect(normal.every((q) => q.value === 3000000)).toBe(true);
    expect((await Contract.findById(contract._id)).initialQuotasCount).toBe(2);
  });

  it('ordinary quotas never start before the start date', async () => {
    const contract = await newContract();
    expect((await generate(contract, { startDate: '2027-05-15' })).statusCode).toBe(200);
    expect(bogota((await quotasOf(contract, 'normal'))[0].dueDate)).toBe('2027-05-15');
  });

  it('without dates they fall one per month, like the equal quotas', async () => {
    const contract = await newContract();
    expect((await generate(contract, { initialQuotas: ROWS.map(({ number, value }) => ({ number, value })) })).statusCode).toBe(200);
    expect((await quotasOf(contract, 'inicial')).map((q) => bogota(q.dueDate))).toEqual(['2027-01-15', '2027-02-15']);
    expect(bogota((await quotasOf(contract, 'normal'))[0].dueDate)).toBe('2027-03-15');
  });

  it('the count and single value keep working', async () => {
    const contract = await newContract();
    expect((await generate(contract, { initialQuotas: undefined, initialQuotasCount: 2, initialQuotaValue: 1650000 })).statusCode).toBe(200);
    expect(brief(await quotasOf(contract, 'inicial'))).toEqual([
      [1, 1650000, '2027-01-15', 'pendiente'], [2, 1650000, '2027-02-15', 'pendiente'],
    ]);
    expect(bogota((await quotasOf(contract, 'normal'))[0].dueDate)).toBe('2027-03-15');
  });

  it('a half with 500,000 received goes back to 500,000 and is settled', async () => {
    const contract = await newContract([
      { number: 1, value: 1650000, amountPaid: 500000, status: 'pendiente', dueDate: new Date('2027-01-15T17:00:00Z') },
      { number: 2, value: 1650000, amountPaid: 0, status: 'pendiente', dueDate: new Date('2027-02-15T17:00:00Z') },
    ]);
    const res = await generate(contract);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.initialSettled).toBe(true);
    const initial = await quotasOf(contract, 'inicial');
    expect(brief(initial)).toEqual([[1, 500000, '2027-01-20', 'pagado'], [2, 2800000, '2027-02-10', 'pendiente']]);
    expect(initial[0].amountPaid).toBe(500000);
  });

  it('never below what it received, and a paid one never changes', async () => {
    const partial = await newContract([{ number: 1, value: 1650000, amountPaid: 600000, status: 'pendiente' }]);
    const below = await generate(partial);
    expect(below.statusCode).toBe(400);
    expect(below.body.message).toMatch(/no puede valer menos/);
    expect((await quotasOf(partial, 'inicial'))[0].value).toBe(1650000);

    const settled = await newContract([{ number: 1, value: 1650000, amountPaid: 1650000, status: 'pagado' }]);
    const changed = await generate(settled);
    expect(changed.statusCode).toBe(400);
    expect(changed.body.message).toMatch(/ya está pagada/);
  });

  it('an import that skipped a number keeps its paid quotas as they are', async () => {
    const contract = await newContract([
      { number: 1, value: 500000, amountPaid: 500000, status: 'pagado' }, { number: 3, value: 800000, amountPaid: 800000, status: 'pagado' },
    ]);
    const res = await generate(contract, { initialQuotas: [{ number: 1, value: 500000 }, { number: 3, value: 800000 }, { number: 4, value: 2000000, dueDate: '2027-02-10' }] });
    expect(res.statusCode).toBe(200);
    expect((await quotasOf(contract, 'inicial')).map((q) => [q.number, q.value, q.status])).toEqual([[1, 500000, 'pagado'], [3, 800000, 'pagado'], [4, 2000000, 'pendiente']]);
  });

  it('the separation of a sale is kept and not repeated', async () => {
    const contract = await newContract([
      { number: 0, value: 500000, amountPaid: 500000, status: 'pagado', dueDate: new Date('2027-01-05T17:00:00Z') },
      { number: 1, value: 2800000, amountPaid: 0, status: 'pendiente', dueDate: new Date('2027-02-04T17:00:00Z') },
    ], { initialDeadline: new Date('2027-02-04T17:00:00Z') });
    const res = await generate(contract, { initialQuotas: [{ number: 1, value: 2800000, dueDate: '2027-02-20' }] });
    expect(res.statusCode).toBe(200);
    expect(brief(await quotasOf(contract, 'inicial'))).toEqual([[0, 500000, '2027-01-05', 'pagado'], [1, 2800000, '2027-02-20', 'pendiente']]);
    expect(bogota((await Contract.findById(contract._id)).initialDeadline)).toBe('2027-02-20');
  });

  it('rejects empty or zero values, dates out of order and rows out of number, and changes nothing', async () => {
    const contract = await newContract([{ number: 1, value: 3300000, amountPaid: 0, status: 'pendiente' }]);
    const bad = [
      [ROWS[0], { ...ROWS[1], value: '' }], [ROWS[0], { ...ROWS[1], value: 0 }],
      [ROWS[0], { ...ROWS[1], dueDate: '2027-01-19' }], [ROWS[0], { ...ROWS[1], dueDate: 'mañana' }],
      [ROWS[1], ROWS[0]], 'dos',
    ];
    for (const initialQuotas of bad) expect((await generate(contract, { initialQuotas })).statusCode).toBe(400);
    // The initial quotas count in the total: 3,200,000 leaves the plan 100,000 short
    expect((await generate(contract, { initialQuotas: [ROWS[0], { ...ROWS[1], value: 2700000 }] })).statusCode).toBe(400);
    expect((await quotasOf(contract, 'inicial')).map((q) => q.value)).toEqual([3300000]);
  });

  it('a sale takes the initial quota in pesos and keeps its equivalent percentage', async () => {
    const lot = await Lot.create({ ...scope, lotNumber: `I-${stamp}`, area: 100, price: 45000000, status: 'disponible' });
    const body = {
      clientData: { name: 'Comprador inicial', idNumber: `IQ${stamp}` },
      initialQuotaAmount: 3300000, separationAmount: 500000, installmentsCount: 12, paymentDay: 5,
    };
    const preview = await auth(request(app).post(`/api/lots/${lot._id}/sale-preview?companyId=${owner.companyId}`)).send(body);
    expect(preview.body.data.initialAmount).toBe(2800000);
    const sold = await auth(request(app).post(`/api/lots/${lot._id}/sell?companyId=${owner.companyId}`)).send(body);
    expect(sold.statusCode).toBe(200);
    const contract = await Contract.findOne({ lot: lot._id });
    expect(contract.initialQuotaPercentage).toBeCloseTo(7.3333, 4);
    expect((await quotasOf(contract, 'inicial')).map((q) => [q.number, q.value, q.status])).toEqual([[0, 500000, 'pagado'], [1, 2800000, 'pendiente']]);
    const all = await Quota.find({ contract: contract._id });
    expect(all.reduce((sum, q) => sum + q.value, 0)).toBe(45000000);
  });
});

describe('Initial quota of a sale in pesos (pure)', () => {
  const base = { saleDate: '2027-01-05', totalValue: 45000000, installmentsCount: 7, paymentDay: 5, policy: {} };
  const sum = (plan) => plan.quotas.reduce((s, q) => s + q.value, 0);

  it('is exact to the peso and the plan adds up', () => {
    const plan = buildSalePlan({ ...base, initialQuotaAmount: 3300550, separationAmount: 500250 });
    expect(plan.quotas.filter((q) => q.type === 'inicial').map((q) => q.value)).toEqual([500250, 2800300]);
    expect(sum(plan)).toBe(45000000);
    expect(sum(buildSalePlan({ ...base, totalValue: 45000400, initialQuotaAmount: 3300550 }))).toBe(45000400);
  });

  it('a round percentage stays round for the commission tiers', () => {
    expect(buildSalePlan({ ...base, initialQuotaAmount: 13500000 }).initialQuotaPercentage).toBe(30);
    expect(buildSalePlan({ ...base, initialQuotaPercentage: 30 }).initialQuotaPercentage).toBe(30);
  });

  it('is never more than the sale nor less than the separation', () => {
    expect(() => buildSalePlan({ ...base, initialQuotaAmount: 45000001 })).toThrow('mayor que el valor de la venta');
    expect(() => buildSalePlan({ ...base, initialQuotaAmount: 400000, separationAmount: 500000 })).toThrow('separación no puede ser mayor');
  });
});
