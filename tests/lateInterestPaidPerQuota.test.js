import request from 'supertest';
import app from '../src/app.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Company from '../src/models/Company.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import { contractLateInterest } from '../src/services/lateInterest.service.js';

// The interest a payment covered belongs to the quotas that caused it: what was paid for a quota
// already settled never hides the interest of another one.
const stamp = Date.now();
const password = 'Password123!';
const DAY = 86400000;
const bogota = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const at = (day) => new Date(`${day}T12:00:00-05:00`);
// 2 % monthly on a month of 30 days: $1.000.000 causes $666,67 a day
const POLICY = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };

describe('Late interest paid, matched to the quota that caused it', () => {
  let org;
  let owner;
  let buyer;
  let n = 0;

  const auth = (req) => req.set('Authorization', `Bearer ${owner}`);
  const pay = async (quota, amount, day) => {
    const res = await auth(request(app).post(`/api/payments/manual?companyId=${org.companyId}`))
      .send({ quotaId: String(quota._id), amount, bank: 'NEQUI', paymentMethod: 'Transferencia bancaria', requestId: `r-${Math.random()}`, paymentDate: bogota(day) });
    expect([res.statusCode, res.body.message]).toEqual([200, expect.any(String)]);
    return res.body.data.lateInterestPaid;
  };
  const put = (attempt, action, body) => auth(request(app).put(`/api/payments/${attempt._id}/${action}?companyId=${org.companyId}`)).send(body);
  const owedOn = async (contract, day = 0) => {
    const { accrued, paid, total } = await contractLateInterest(await Contract.findById(contract._id), { now: at(bogota(day)) });
    return { accrued, paid, total };
  };

  // Two quotas of $1.000.000, due the given days from today
  const newContract = async (firstDue = -40, secondDue = -10) => {
    n += 1;
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: org.companyId, manzana: 'Q', lotNumber: `LQ${stamp}-${n}`, area: 100, price: 1000, status: 'vendido' });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: buyer._id, lot: lot._id, totalValue: 2000000 });
    const base = { tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, type: 'normal', value: 1000000, status: 'mora' };
    const [first, second] = await Quota.insertMany([
      { ...base, number: 1, dueDate: at(bogota(firstDue)) },
      { ...base, number: 2, dueDate: at(bogota(secondDue)) },
    ]);
    return { contract, first, second };
  };
  // Quota 1 paid in full 30 days late with its $20.000 of interest; quota 2 is 10 days overdue today
  const settledFirst = async () => {
    const created = await newContract();
    expect(await pay(created.first, 1020000, -10)).toBe(20000);
    expect((await Quota.findById(created.first._id)).status).toBe('pagado');
    return { ...created, payment: await PaymentAttempt.findOne({ contractId: created.contract._id }) };
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner per quota', fullName: 'Owner per quota', email: `owner.${stamp}@perquota.test`,
      password, confirmPassword: password, tenantName: `Tenant per quota ${stamp}`, companyName: `Company per quota ${stamp}`,
    });
    const company = res.body.data.company;
    org = { companyId: String(company._id), tenantId: String(company.tenantId) };
    owner = res.body.data.accessToken;
    await Company.updateOne({ _id: org.companyId }, { $set: { interestPolicy: POLICY } });
    buyer = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Buyer Per Quota', idNumber: `LQ${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    await PaymentAttempt.deleteMany({ tenantId: org.tenantId });
    await Quota.deleteMany({ tenantId: org.tenantId });
    await Contract.deleteMany({ tenantId: org.tenantId });
    await Lot.deleteMany({ tenantId: org.tenantId });
    await Client.deleteMany({ tenantId: org.tenantId });
  });

  it('interest paid for a settled quota does not hide the interest of the next one', async () => {
    const { contract, second } = await settledFirst();
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
    // And the next payment covers it
    expect(await pay(second, 106667, 0)).toBe(6667);
    expect((await Quota.findById(second._id)).amountPaid).toBe(100000);
    expect((await owedOn(contract)).total).toBe(0);
  });

  it('interest paid in parts is taken off the quota that caused it', async () => {
    const { contract, first } = await newContract();
    expect(await pay(first, 10000, -15)).toBe(10000);
    // 30 days: $20.000, $10.000 of them already paid
    expect(await owedOn(contract, -10)).toEqual({ accrued: 20000, paid: 10000, total: 10000 });
    expect(await pay(first, 1010000, -10)).toBe(10000);
    expect((await Quota.findById(first._id)).status).toBe('pagado');
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
  });

  it('two overdue quotas: each one keeps the interest paid for it, to the peso', async () => {
    const { contract, first } = await newContract(-40, -20);
    // Quota 1, 30 days: $20.000; quota 2, 10 days: $6.666,67
    expect(await pay(first, 1026667, -10)).toBe(26667);
    expect((await Quota.findById(first._id)).status).toBe('pagado');
    // Quota 2, 20 days: $13.333, $6.667 of them already paid
    expect(await owedOn(contract)).toEqual({ accrued: 13333, paid: 6667, total: 6666 });
  });

  it('two overdue quotas and not enough money: the oldest interest is paid first', async () => {
    const { contract, first } = await newContract(-40, -20);
    expect(await pay(first, 22000, -10)).toBe(22000);
    // $26.666,67 + $13.333,33 today
    expect(await owedOn(contract)).toEqual({ accrued: 40000, paid: 22000, total: 18000 });
    // $18.000 settle the interest and the rest settles quota 1; from here only quota 2 counts
    expect(await pay(first, 1018000, 0)).toBe(18000);
    expect(await owedOn(contract, 3)).toEqual({ accrued: 15333, paid: 13333, total: 2000 });
  });

  it('a payment dated in the past pays the interest owed on its date', async () => {
    const { contract, second } = await settledFirst();
    expect(await pay(second, 103333, -5)).toBe(3333);
    // 5 days on $1.000.000 and 5 on $900.000
    expect(await owedOn(contract)).toEqual({ accrued: 6333, paid: 3333, total: 3000 });
  });

  it('interest charged twice by a late registration is credited to what the buyer owes next', async () => {
    const { contract, second } = await settledFirst();
    // Registered later with a date before the one that settled quota 1: $10.000 that were also in its $20.000
    expect(await pay(second, 110000, -25)).toBe(10000);
    // Quota 2 owes $900.000: $6.000 today and $12.000 in 10 days
    expect(await owedOn(contract)).toEqual({ accrued: 6000, paid: 6000, total: 0 });
    expect(await owedOn(contract, 10)).toEqual({ accrued: 12000, paid: 10000, total: 2000 });
  });

  it('an edited payment', async () => {
    const { contract, payment } = await settledFirst();
    expect((await put(payment, 'edit', { amount: 500000, reason: 'Monto mal digitado' })).statusCode).toBe(200);
    // Quota 1 owes $520.000 again: $20.000 + 10 days on them ($3.466,67); quota 2, $6.666,67
    expect(await owedOn(contract)).toEqual({ accrued: 30133, paid: 20000, total: 10133 });
    expect((await put(payment, 'edit', { amount: 1020000, reason: 'Monto real' })).statusCode).toBe(200);
    expect((await PaymentAttempt.findById(payment._id)).lateInterestPaid).toBe(20000);
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
  });

  it('a voided payment pays nothing: its quota causes interest again', async () => {
    const { contract, payment } = await settledFirst();
    expect((await put(payment, 'void', { reason: 'Pago repetido' })).statusCode).toBe(200);
    expect(await owedOn(contract)).toEqual({ accrued: 33333, paid: 0, total: 33333 });
  });

  it('a pending or rejected payment pays nothing', async () => {
    const { contract, second } = await settledFirst();
    const base = {
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: buyer._id, amount: 500000, quotaValue: 1000000,
      quotas: [{ quotaId: second._id, amount: 500000 }], banco: 'NEQUI', paymentMethod: 'Transferencia bancaria', fechaPago: at(bogota(-2)), appliedToQuotas: false,
    };
    await PaymentAttempt.create([{ ...base, status: 'PENDIENTE' }, { ...base, status: 'RECHAZADO', lateInterestPaid: 5000 }]);
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
  });

  it('a quota settled late without paying interest (an imported payment) is not charged afterwards', async () => {
    const { contract, first } = await newContract();
    await Quota.updateOne({ _id: first._id }, { $set: { amountPaid: 1000000, status: 'pagado' } });
    await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: buyer._id, amount: 1000000, source: 'import',
      quotas: [{ quotaId: first._id, amount: 1000000 }], banco: 'NEQUI', paymentMethod: 'Transferencia bancaria', fechaPago: at(bogota(-10)), status: 'APROBADO', appliedToQuotas: true,
    });
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
  });

  describe('payments made for the lot transfer fee', () => {
    // Quota 1 is 30 days overdue ($20.000); the fee is a charge and causes no interest
    const withFee = async () => {
      const created = await newContract(-30, 20);
      const fee = await Quota.create({
        tenantId: org.tenantId, companyId: org.companyId, contract: created.contract._id, type: 'normal', number: 3,
        value: 300000, status: 'mora', dueDate: at(bogota(-20)), concept: 'lot_transfer_fee',
      });
      return { ...created, fee };
    };

    it('the interest they covered is not charged again', async () => {
      const { contract, first, fee } = await withFee();
      expect(await pay(fee, 120000, 0)).toBe(20000);
      expect((await Quota.findById(fee._id)).amountPaid).toBe(100000);
      expect(await owedOn(contract)).toEqual({ accrued: 20000, paid: 20000, total: 0 });
      expect(await pay(first, 100000, 0)).toBe(0);
      expect((await Quota.findById(first._id)).amountPaid).toBe(100000);
    });

    it('it stays with the quota that caused it once that one is settled', async () => {
      const { contract, first, fee } = await withFee();
      // 20 days: $13.333; 10 days more: $6.667
      expect(await pay(fee, 100000, -10)).toBe(13333);
      expect(await pay(first, 1006667, 0)).toBe(6667);
      expect((await Quota.findById(first._id)).status).toBe('pagado');
      // Only quota 2, 10 days overdue then
      expect(await owedOn(contract, 30)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
    });

    it('a voided one pays nothing', async () => {
      const { contract, fee } = await withFee();
      await pay(fee, 120000, 0);
      const payment = await PaymentAttempt.findOne({ contractId: contract._id });
      expect((await put(payment, 'void', { reason: 'Pago repetido' })).statusCode).toBe(200);
      expect(await owedOn(contract)).toEqual({ accrued: 20000, paid: 0, total: 20000 });
    });
  });

  it('a payment of quotas that a new plan replaced gives no credit', async () => {
    const { contract } = await newContract(-10, 20);
    await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: buyer._id, amount: 505000, lateInterestPaid: 5000,
      quotas: [{ quotaId: contract._id, amount: 500000 }], banco: 'NEQUI', paymentMethod: 'Transferencia bancaria', fechaPago: at(bogota(-40)), status: 'APROBADO', appliedToQuotas: true,
    });
    expect(await owedOn(contract)).toEqual({ accrued: 6667, paid: 0, total: 6667 });
  });
});
