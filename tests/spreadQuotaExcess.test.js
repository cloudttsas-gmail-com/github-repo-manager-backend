import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { evaluateImportReview } from '../src/services/importReviewChecks.service.js';

// A quota that holds more than its value (imported before the importer spread the excess, or paid
// by hand) is shown in «Revisión de datos», and the superadmin carries its excess to the next quotas
// that owe something, in one step: no quota changes its value and the contract's total paid stays.
const stamp = Date.now();
const password = 'Password123!';
const QUOTA = 733000;
const COUNT = 12;

describe('Carrying the excess of a quota to the next quotas', () => {
  let owner;
  let superToken;
  let scope;
  let client;

  const spread = (token, quotaId, body) => request(app)
    .put(`/api/payments/quotas/${quotaId}/spread-excess?companyId=${owner.companyId}`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

  /** A contract as the old importer left it: quotas 1-8 paid, quota 8 with `paid8` */
  const contractWith = async ({ paid8 = 830000, extra = {} } = {}) => {
    const contract = await Contract.create({
      ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: COUNT * QUOTA, installmentsCount: COUNT, installmentValue: QUOTA,
      excelRowId: Math.floor(Math.random() * 1e6) + 2, importedAt: new Date(), status: 'FIRMADO',
    });
    const past = (n) => new Date(Date.now() - (COUNT - n) * 30 * 24 * 3600 * 1000);
    const docs = [];
    for (let n = 1; n <= COUNT; n++) {
      const paid = n < 8 ? QUOTA : n === 8 ? paid8 : extra[n] || 0;
      docs.push({
        ...scope, contract: contract._id, number: n, type: 'normal', value: QUOTA, amountPaid: paid,
        status: paid >= QUOTA ? 'pagado' : 'mora', dueDate: past(n),
      });
    }
    const quotas = await Quota.insertMany(docs);
    return { contract, quota: (n) => quotas.find((q) => q.number === n) };
  };
  const quotasOf = async (contractId) => Quota.find({ contract: contractId }).sort({ number: 1 }).lean();
  const total = (list) => list.reduce((s, q) => s + (q.amountPaid || 0), 0);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner spread', fullName: 'Owner spread', email: `owner.${stamp}@spreadexcess.test`,
      password, confirmPassword: password,
      tenantName: `Tenant spread ${stamp}`, companyName: `Company spread ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };

    await request(app).post('/api/auth/register').send({
      name: 'Super spread', fullName: 'Super spread', email: `super.${stamp}@spreadexcess.test`,
      password, confirmPassword: password,
      tenantName: `Tenant super spread ${stamp}`, companyName: `Company super spread ${stamp}`,
    });
    const account = await UserAccount.findOne({ email: `super.${stamp}@spreadexcess.test` });
    const membership = await User.findOne({ accountId: account._id });
    await User.updateOne({ _id: membership._id }, { role: 'superadmin' });
    superToken = generateAccessToken({ accountId: account._id, userId: membership._id, tenantId: membership.tenantId, role: 'superadmin' });

    client = await Client.create({ ...scope, name: 'Spread Buyer', idNumber: `SP${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    const tenants = await Tenant.find({ name: { $in: [`Tenant spread ${stamp}`, `Tenant super spread ${stamp}`] } });
    const tenantIds = tenants.map((t) => t._id);
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /spreadexcess\.test$/ });
  });

  it('«Revisión de datos» shows a quota paid above its value', async () => {
    const { contract } = await contractWith();
    const company = await Company.findById(owner.companyId).lean();
    const review = await evaluateImportReview(company, { contractIds: [contract._id] });
    const problem = review.get(String(contract._id)).problems.find((p) => p.key === 'over_paid');
    expect(problem).toMatchObject({ level: 'confirm', scope: 'contract' });
    expect(problem.detail).toMatch(/Cuota 8/);
    expect(problem.detail).toMatch(/97\.000/);
  });

  it('only the superadmin can carry it', async () => {
    const { quota } = await contractWith();
    const res = await spread(owner.token, quota(8)._id, { reason: 'Abono del comprador' });
    expect(res.statusCode).toBe(403);
  });

  it('asks for a reason', async () => {
    const { quota } = await contractWith();
    const res = await spread(superToken, quota(8)._id, { reason: '  ' });
    expect(res.statusCode).toBe(400);
  });

  it('carries the excess to the next quota that owes something: values and total paid stay', async () => {
    const { contract, quota } = await contractWith({ extra: { 9: 400000 } });
    const before = await quotasOf(contract._id);
    const res = await spread(superToken, quota(8)._id, { reason: 'Abono del comprador' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.moves).toEqual([{ number: 9, type: 'normal', amount: 97000 }]);

    const after = await quotasOf(contract._id);
    expect(after.every((q) => q.value === QUOTA)).toBe(true);
    expect(total(after)).toBe(total(before));
    const q8 = after.find((q) => q.number === 8);
    const q9 = after.find((q) => q.number === 9);
    expect(q8).toMatchObject({ amountPaid: QUOTA, status: 'pagado' });
    expect(q9).toMatchObject({ amountPaid: 497000, status: 'mora' });
    // Every change is written on its quota, with the reason, and in the audit log
    expect(q8.paidAmountCorrections.at(-1)).toMatchObject({ from: 830000, to: QUOTA, reason: expect.stringMatching(/Abono del comprador/) });
    expect(q9.paidAmountCorrections.at(-1)).toMatchObject({ from: 400000, to: 497000 });
    expect(await AuditLog.countDocuments({ tenantId: owner.tenantId, action: 'SPREAD_QUOTA_EXCESS' })).toBe(1);

    // Nothing left to carry, and the review no longer shows it
    expect((await spread(superToken, quota(8)._id, { reason: 'Otra vez' })).statusCode).toBe(400);
    const company = await Company.findById(owner.companyId).lean();
    const review = await evaluateImportReview(company, { contractIds: [contract._id] });
    expect(review.get(String(contract._id)).problems.some((p) => p.key === 'over_paid')).toBe(false);
  });

  it('with the contract already paid, what is left stays on the quota: nothing is lost', async () => {
    const extra = Object.fromEntries(Array.from({ length: COUNT - 8 }, (_, i) => [9 + i, QUOTA]));
    extra[12] = 600000;
    const { contract, quota } = await contractWith({ paid8: QUOTA + 200000, extra });
    const before = await quotasOf(contract._id);
    const res = await spread(superToken, quota(8)._id, { reason: 'Prepago' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ moves: [{ number: 12, amount: 133000 }], left: 67000 });
    const after = await quotasOf(contract._id);
    expect(total(after)).toBe(total(before));
    expect(after.find((q) => q.number === 8).amountPaid).toBe(QUOTA + 67000);
    expect(after.every((q) => q.status === 'pagado')).toBe(true);
  });

  it('a quota without excess, or with nowhere to carry it, is refused', async () => {
    const { quota } = await contractWith({ paid8: QUOTA });
    expect((await spread(superToken, quota(8)._id, { reason: 'Nada' })).statusCode).toBe(400);
  });
});
