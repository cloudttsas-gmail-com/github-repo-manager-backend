import request from 'supertest';
import app from '../src/app.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Company from '../src/models/Company.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import User from '../src/models/User.js';
import UserAccount from '../src/models/UserAccount.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { loadStatement } from '../src/services/statementSummary.service.js';

// The late interest «a hoy» on the statement (panel, PDF data) and in the buyer portal
const stamp = Date.now();
const password = 'Password123!';
const DAY = 86400000;
const bogota = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const at = (day) => new Date(`${day}T12:00:00-05:00`);
const MARBELLA = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };

describe('Late interest on the statement and the portal', () => {
  let org;
  let owner;
  let buyerToken;
  let contract;

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner late', fullName: 'Owner late', email: `owner.${stamp}@late.test`,
      password, confirmPassword: password, tenantName: `Tenant late ${stamp}`, companyName: `Company late ${stamp}`,
    });
    const company = res.body.data.company;
    org = { companyId: String(company._id), tenantId: String(company.tenantId) };
    owner = res.body.data.accessToken;
    // The project settles arrears like Marbella; the contract (imported) has no policy of its own
    await Company.updateOne({ _id: org.companyId }, { $set: { interestPolicy: MARBELLA } });
    const buyer = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Buyer Late', idNumber: `LT${stamp}` });
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: org.companyId, manzana: 'A', lotNumber: `LT${stamp}`, area: 100, price: 1000, status: 'vendido' });
    contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: buyer._id, lot: lot._id, totalValue: 3000000 });
    const base = { tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, status: 'pendiente' };
    const [, abonada] = await Quota.insertMany([
      { ...base, number: 1, type: 'normal', value: 1000000, dueDate: at(bogota(-30)) },
      { ...base, number: 2, type: 'normal', value: 1000000, amountPaid: 400000, dueDate: at(bogota(-10)) },
      { ...base, number: 3, type: 'normal', value: 1000000, dueDate: at(bogota(20)) },
    ]);
    await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: buyer._id, amount: 400000,
      banco: 'Banco', paymentMethod: 'transferencia', status: 'APROBADO', appliedToQuotas: true,
      fechaPago: at(bogota(-5)), quotas: [{ quotaId: abonada._id, amount: 400000 }],
    });
    const account = await UserAccount.create({ email: `buyer.${stamp}@late.test`, passwordHash: password, fullName: 'Buyer Late', status: 'active' });
    const membership = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'cliente', clientId: buyer._id });
    buyerToken = generateAccessToken({ accountId: account._id, userId: membership._id, tenantId: org.tenantId, role: 'cliente', clientId: buyer._id, companies: [] });
  });

  afterAll(async () => {
    await PaymentAttempt.deleteMany({ tenantId: org.tenantId });
    await Quota.deleteMany({ tenantId: org.tenantId });
    await Contract.deleteMany({ tenantId: org.tenantId });
    await Lot.deleteMany({ tenantId: org.tenantId });
    await Client.deleteMany({ tenantId: org.tenantId });
    await User.deleteMany({ tenantId: org.tenantId });
    await UserAccount.deleteMany({ email: /late\.test$/ });
  });

  // Quota 1: 30 days on $1.000.000 = $20.000. Quota 2: 5 days on $1.000.000 and 5 on $600.000 = $5.333,33
  const EXPECTED = 25333;

  const check = (late) => {
    expect(late).toMatchObject({ enabled: true, total: EXPECTED });
    expect(late.rows.map((r) => [r.label, r.days, r.pending, r.interest])).toEqual([
      ['Cuota 1', 30, 1000000, 20000],
      ['Cuota 2', 10, 600000, 5333],
    ]);
    expect(late.note).toMatch(/^2 % mensual sobre el saldo vencido/);
  };

  it('the statement (panel, PDF, Excel, messages) carries it', async () => {
    const loaded = await loadStatement({ _id: contract._id });
    check(loaded.summary.lateInterest);
    // It is apart: the capital balance does not change
    expect(loaded.summary.balance).toBe(2600000);
  });

  it('the client record in the panel', async () => {
    const res = await request(app).get(`/api/clients/${contract.client}?companyId=${org.companyId}`).set('Authorization', `Bearer ${owner}`);
    expect(res.statusCode).toBe(200);
    check(res.body.data.contracts[0].statement.lateInterest);
  });

  it('the buyer portal: summary and contract detail', async () => {
    const summary = await request(app).get('/api/portal/summary').set('Authorization', `Bearer ${buyerToken}`);
    expect(summary.statusCode).toBe(200);
    check(summary.body.data.contracts[0].statement.lateInterest);
    const detail = await request(app).get(`/api/portal/contract/${contract._id}`).set('Authorization', `Bearer ${buyerToken}`);
    expect(detail.statusCode).toBe(200);
    check(detail.body.data.lateInterest);
  });

  it('off in the project: nothing to show', async () => {
    await Company.updateOne({ _id: org.companyId }, { $set: { 'interestPolicy.late.enabled': false } });
    const loaded = await loadStatement({ _id: contract._id });
    expect(loaded.summary.lateInterest).toMatchObject({ enabled: false, total: 0, rows: [] });
    await Company.updateOne({ _id: org.companyId }, { $set: { 'interestPolicy.late.enabled': true } });
  });
});
