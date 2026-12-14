import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Company from '../src/models/Company.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import { loadStatement } from '../src/services/statementSummary.service.js';
import { generateSiigoExcel } from '../src/utils/siigoExport.js';

// A payment covers the late interest owed on its date first and the quotas with the rest
const stamp = Date.now();
const password = 'Password123!';
const DAY = 86400000;
const bogota = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const at = (day) => new Date(`${day}T12:00:00-05:00`);
const MARBELLA = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };

describe('Payments cover the late interest first', () => {
  let org;
  let owner;
  let buyer;
  let n = 0;

  const auth = (req) => req.set('Authorization', `Bearer ${owner}`);
  const manual = (quota, amount, extra = {}) => auth(request(app).post(`/api/payments/manual?companyId=${org.companyId}`))
    .send({ quotaId: String(quota._id), amount, bank: 'NEQUI', paymentMethod: 'Transferencia bancaria', requestId: `r-${Math.random()}`, ...extra });
  const edit = (attempt, body) => auth(request(app).put(`/api/payments/${attempt._id}/edit?companyId=${org.companyId}`)).send(body);
  const approve = (attempt) => auth(request(app).put(`/api/payments/${attempt._id}/approve?companyId=${org.companyId}`)).send({});

  // Quota 1 is $1.000.000, 30 days overdue: $20.000 of late interest today. Quota 2 falls due in 20 days
  const newContract = async (extra = {}) => {
    n += 1;
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: org.companyId, manzana: 'P', lotNumber: `LP${stamp}-${n}`, area: 100, price: 1000, status: 'vendido' });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: buyer._id, lot: lot._id, totalValue: 2000000, ...extra });
    const base = { tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, type: 'normal', value: 1000000 };
    const [overdue, next] = await Quota.insertMany([
      { ...base, number: 1, status: 'mora', dueDate: at(bogota(-30)) },
      { ...base, number: 2, status: 'pendiente', dueDate: at(bogota(20)) },
    ]);
    return { contract, overdue, next };
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner pay late', fullName: 'Owner pay late', email: `owner.${stamp}@latepay.test`,
      password, confirmPassword: password, tenantName: `Tenant pay late ${stamp}`, companyName: `Company pay late ${stamp}`,
    });
    const company = res.body.data.company;
    org = { companyId: String(company._id), tenantId: String(company.tenantId) };
    owner = res.body.data.accessToken;
    await Company.updateOne({ _id: org.companyId }, { $set: { interestPolicy: MARBELLA } });
    buyer = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Buyer Pay Late', idNumber: `LP${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    await PaymentAttempt.deleteMany({ tenantId: org.tenantId });
    await Quota.deleteMany({ tenantId: org.tenantId });
    await Contract.deleteMany({ tenantId: org.tenantId });
    await Lot.deleteMany({ tenantId: org.tenantId });
    await Client.deleteMany({ tenantId: org.tenantId });
  });

  it('a manual payment pays the late interest first and the quota with the rest', async () => {
    const { contract, overdue } = await newContract();
    const res = await manual(overdue, 500000);
    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Pago registrado. $20.000 cubrieron intereses de mora y $480.000 se aplicaron a las cuotas.');
    expect(res.body.data.lateInterestPaid).toBe(20000);

    const attempt = await PaymentAttempt.findOne({ contractId: contract._id });
    expect(attempt.lateInterestPaid).toBe(20000);
    expect(attempt.amount).toBe(500000);
    expect(attempt.quotas.map((q) => [String(q.quotaId), q.amount])).toEqual([[String(overdue._id), 480000]]);
    expect((await Quota.findById(overdue._id)).amountPaid).toBe(480000);

    // The statement: $20.000 accrued, all paid, nothing owed today
    const { summary } = await loadStatement({ _id: contract._id });
    expect(summary.lateInterest).toMatchObject({ accrued: 20000, paid: 20000, total: 0 });

    // The payments list carries it for the panel
    const list = await auth(request(app).get(`/api/payments/all?companyId=${org.companyId}&limit=100`));
    expect(list.body.data.payments.find((p) => String(p.id) === String(attempt._id)).lateInterestPaid).toBe(20000);
  });

  it('a payment smaller than the interest owed goes entirely to the interest', async () => {
    const { contract, overdue } = await newContract();
    expect((await manual(overdue, 15000)).statusCode).toBe(200);
    const attempt = await PaymentAttempt.findOne({ contractId: contract._id });
    expect(attempt.lateInterestPaid).toBe(15000);
    expect(attempt.quotas.map((q) => [String(q.quotaId), q.amount])).toEqual([[String(overdue._id), 0]]);
    expect((await Quota.findById(overdue._id)).amountPaid || 0).toBe(0);

    const { summary } = await loadStatement({ _id: contract._id });
    expect(summary.lateInterest).toMatchObject({ accrued: 20000, paid: 15000, total: 5000 });
  });

  it('editing a payment takes the interest again from the new amount', async () => {
    const { contract, overdue } = await newContract();
    await manual(overdue, 500000);
    const attempt = await PaymentAttempt.findOne({ contractId: contract._id });

    expect((await edit(attempt, { amount: 10000, reason: 'Monto mal digitado' })).statusCode).toBe(200);
    const edited = await PaymentAttempt.findById(attempt._id);
    expect(edited.lateInterestPaid).toBe(10000);
    expect(edited.quotas.map((q) => q.amount)).toEqual([0]);
    expect((await Quota.findById(overdue._id)).amountPaid || 0).toBe(0);

    expect((await edit(attempt, { amount: 1020000, reason: 'Monto real' })).statusCode).toBe(200);
    const again = await PaymentAttempt.findById(attempt._id);
    expect(again.lateInterestPaid).toBe(20000);
    const quota = await Quota.findById(overdue._id);
    expect(quota.amountPaid).toBe(1000000);
    expect(quota.status).toBe('pagado');
  });

  it('approving a payment the buyer reported pays the interest first', async () => {
    const { contract, overdue } = await newContract();
    const reported = await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: buyer._id,
      quotas: [{ quotaId: overdue._id, amount: 1000000 }], amount: 1000000, quotaValue: 1000000, banco: 'NEQUI',
      paymentMethod: 'Transferencia bancaria', fechaPago: new Date(), status: 'PENDIENTE', appliedToQuotas: false,
    });
    expect((await approve(reported)).statusCode).toBe(200);

    const approved = await PaymentAttempt.findById(reported._id);
    expect(approved.lateInterestPaid).toBe(20000);
    expect(approved.quotas.map((q) => [String(q.quotaId), q.amount])).toEqual([[String(overdue._id), 980000]]);
    const quota = await Quota.findById(overdue._id);
    expect(quota.amountPaid).toBe(980000);
    expect(quota.status).not.toBe('pagado');
  });

  it('a manual payment may cover the quotas plus the interest owed, and no more', async () => {
    const { overdue } = await newContract();
    const tooMuch = await manual(overdue, 2020001);
    expect(tooMuch.statusCode).toBe(400);
    expect(tooMuch.body.message).toMatch(/2\.020\.000/);
    expect((await manual(overdue, 2020000)).statusCode).toBe(200);
  });

  it('a payment dated in the past pays the interest owed on that date', async () => {
    const { contract, overdue } = await newContract();
    // 15 days after the due date: $10.000
    expect((await manual(overdue, 300000, { paymentDate: bogota(-15) })).statusCode).toBe(200);
    const attempt = await PaymentAttempt.findOne({ contractId: contract._id });
    expect(attempt.lateInterestPaid).toBe(10000);
    expect((await Quota.findById(overdue._id)).amountPaid).toBe(290000);

    // Today: 15 days on $1.000.000 and 15 on $710.000 = $10.000 + $7.100; $10.000 already paid
    const { summary } = await loadStatement({ _id: contract._id });
    expect(summary.lateInterest).toMatchObject({ accrued: 17100, paid: 10000, total: 7100 });
  });

  it('a cancelled quota and a charge cause no late interest', async () => {
    const { contract, overdue } = await newContract();
    await Quota.updateOne({ _id: overdue._id }, { $set: { status: 'anulada' } });
    await Quota.create({
      tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, type: 'normal', number: 3,
      value: 500000, status: 'mora', dueDate: at(bogota(-30)), concept: 'lot_transfer_fee',
    });
    const { summary } = await loadStatement({ _id: contract._id });
    expect(summary.lateInterest).toMatchObject({ accrued: 0, total: 0 });
    expect(summary.lateInterest.rows).toEqual([]);
  });

  it('a project without late interest applies the whole payment to the quotas', async () => {
    const { contract, overdue } = await newContract({ interestPolicy: { late: { enabled: false } } });
    expect((await manual(overdue, 500000)).statusCode).toBe(200);
    const attempt = await PaymentAttempt.findOne({ contractId: contract._id });
    expect(attempt.lateInterestPaid || 0).toBe(0);
    expect((await Quota.findById(overdue._id)).amountPaid).toBe(500000);
  });
});

describe('Siigo export of a payment that paid late interest', () => {
  it('credits the interest to the interest account and debits the whole payment to the bank', () => {
    const buffer = generateSiigoExcel([{
      receiptNumber: 7, amount: 500000, lateInterestPaid: 20000, banco: 'NEQUI', fechaPago: at('2026-12-10'),
      contractId: { lot: { lotNumber: '12' }, companyId: { name: 'Proyecto' } }, clientId: { idNumber: '123' },
      quotas: [{ quotaId: { number: 1, type: 'normal', dueDate: at('2026-11-10') }, amount: 480000 }],
    }], { cuentaIntereses: '42100505' });
    const rows = XLSX.utils.sheet_to_json(XLSX.read(buffer).Sheets['Siigo Import']);
    const credits = rows.filter((r) => r['Crédito']).map((r) => [String(r['Código cuenta contable']), r['Crédito'], r['Descripción']]);
    const debits = rows.reduce((sum, r) => sum + (Number(r['Débito']) || 0), 0);
    expect(credits).toEqual([
      ['13050502', 480000, 'CUOTA 1 LOTE 12'],
      ['42100505', 20000, 'INTERESES DE MORA LOTE 12'],
    ]);
    expect(debits).toBe(500000);
  });
});
