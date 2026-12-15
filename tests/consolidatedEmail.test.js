import { jest } from '@jest/globals';
import request from 'supertest';

// Only the delivery is replaced: the emails built by the API are kept to read them
const emails = [];
const notifications = await import('../src/utils/notifications.js');
jest.unstable_mockModule('../src/utils/notifications.js', () => ({
  ...notifications,
  sendEmail: async (to, subject, html) => {
    emails.push({ to, subject, html });
    return { success: true };
  },
}));
const { default: app } = await import('../src/app.js');
const { default: Client } = await import('../src/models/Client.js');
const { default: Lot } = await import('../src/models/Lot.js');
const { default: Contract } = await import('../src/models/Contract.js');
const { default: Quota } = await import('../src/models/Quota.js');
const { default: Company } = await import('../src/models/Company.js');
const { default: PaymentAttempt } = await import('../src/models/PaymentAttempt.js');

const stamp = Date.now();
const password = 'Password123!';
const DAY = 86400000;
const inDays = (days) => new Date(`${new Date(Date.now() + days * DAY).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' })}T12:00:00-05:00`);

// The rows of the table as the buyer reads them: [['Cuota 1', '$14.583.000'], …]
const rowsOf = (html) => [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
  .map(([, row]) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].slice(0, 2).map(([, cell]) => cell.trim()))
  .filter((cells) => cells.length === 2);

describe('Consolidated payment email', () => {
  let org;
  let owner;
  let buyer;
  let n = 0;

  const auth = (req) => req.set('Authorization', `Bearer ${owner}`);
  const manual = (quota, amount) => auth(request(app).post(`/api/payments/manual?companyId=${org.companyId}`))
    .send({ quotaId: String(quota._id), amount, bank: 'NEQUI', paymentMethod: 'Transferencia bancaria', requestId: `c-${Math.random()}` });
  const lastEmail = () => emails[emails.length - 1];

  const newContract = async (quotas) => {
    n += 1;
    const ids = { tenantId: org.tenantId, companyId: org.companyId };
    const lot = await Lot.create({ ...ids, manzana: 'E', lotNumber: `CE${stamp}-${n}`, area: 100, price: 1000, status: 'vendido' });
    const contract = await Contract.create({ ...ids, client: buyer._id, lot: lot._id, totalValue: quotas.reduce((sum, q) => sum + q.value, 0) });
    return Quota.insertMany(quotas.map((q) => ({ ...ids, contract: contract._id, status: 'pendiente', type: 'normal', ...q })));
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner email', fullName: 'Owner email', email: `owner.${stamp}@consolidated.test`,
      password, confirmPassword: password, tenantName: `Tenant email ${stamp}`, companyName: `Company email ${stamp}`,
    });
    const company = res.body.data.company;
    org = { companyId: String(company._id), tenantId: String(company.tenantId) };
    owner = res.body.data.accessToken;
    buyer = await Client.create({ ...org, name: 'Buyer Email', idNumber: `CE${stamp}`, email: `buyer.${stamp}@consolidated.test` });
  });

  beforeEach(() => {
    emails.length = 0;
  });

  afterAll(async () => {
    for (const model of [PaymentAttempt, Quota, Contract, Lot, Client]) await model.deleteMany({ tenantId: org.tenantId });
  });

  it('lists the quota left half paid and adds up to the whole payment', async () => {
    const [initial] = await newContract([
      { number: 1, type: 'inicial', value: 145000000, dueDate: inDays(5) },
      ...[1, 2, 3, 4, 5].map((number) => ({ number, value: 14583000, dueDate: inDays(30 * number) })),
    ]);
    expect((await manual(initial, 200000000)).statusCode).toBe(200);
    expect(emails).toHaveLength(1);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Cuota inicial 1', '$145.000.000'],
      ['Cuota 1', '$14.583.000'],
      ['Cuota 2', '$14.583.000'],
      ['Cuota 3', '$14.583.000'],
      ['Cuota 4', '$11.251.000'],
      ['TOTAL PAGADO:', '$200.000.000'],
    ]);
  });

  it('shows what this payment put on a quota, not what earlier ones did', async () => {
    const [first] = await newContract([
      { number: 1, value: 1000000, dueDate: inDays(5) },
      { number: 2, value: 1000000, dueDate: inDays(35) },
    ]);
    await manual(first, 400000);
    await manual(first, 900000);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Cuota 1', '$600.000'],
      ['Cuota 2', '$300.000'],
      ['TOTAL PAGADO:', '$900.000'],
    ]);
  });

  it('shows the money left over once the contract is paid', async () => {
    const [only] = await newContract([{ number: 1, value: 1000000, dueDate: inDays(5) }]);
    const reported = await PaymentAttempt.create({
      ...org, contractId: only.contract, clientId: buyer._id, quotas: [{ quotaId: only._id, amount: 1200000 }], amount: 1200000,
      paymentType: 'TOTAL', quotaValue: 1000000, banco: 'NEQUI', paymentMethod: 'Transferencia bancaria', fechaPago: new Date(), appliedToQuotas: false, status: 'PENDIENTE',
    });
    expect((await auth(request(app).put(`/api/payments/${reported._id}/approve?companyId=${org.companyId}`)).send({})).statusCode).toBe(200);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Cuota 1', '$1.000.000'],
      ['Sin aplicar a cuotas', '$200.000'],
      ['TOTAL PAGADO:', '$1.200.000'],
    ]);
  });

  it('shows the late interest the payment covered, also when it took all of it', async () => {
    await Company.updateOne({ _id: org.companyId }, { $set: { interestPolicy: {
      late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' },
    } } });
    const overdue = { number: 1, value: 1000000, status: 'mora', dueDate: inDays(-30) };
    const [first] = await newContract([overdue]);
    await manual(first, 500000);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Intereses de mora', '$20.000'],
      ['Cuota 1', '$480.000'],
      ['TOTAL PAGADO:', '$500.000'],
    ]);

    const [second] = await newContract([overdue]);
    await manual(second, 15000);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Intereses de mora', '$15.000'],
      ['TOTAL PAGADO:', '$15.000'],
    ]);
  });

  it('resends the whole payment, also when its first quota is only half paid', async () => {
    await Company.updateOne({ _id: org.companyId }, { $unset: { interestPolicy: 1 } });
    const quotas = [1, 2].map((number) => ({ number, value: 1000000, dueDate: inDays(30 * number) }));
    const resend = async (contractId) => {
      const payment = await PaymentAttempt.findOne({ contractId });
      emails.length = 0;
      return auth(request(app).post(`/api/payments/${payment._id}/resend-receipt?companyId=${org.companyId}`)).send({});
    };

    const [first] = await newContract(quotas);
    await manual(first, 1300000);
    expect((await resend(first.contract)).statusCode).toBe(200);
    expect(rowsOf(lastEmail().html)).toEqual([
      ['Cuota 1', '$1.000.000'],
      ['Cuota 2', '$300.000'],
      ['TOTAL PAGADO:', '$1.300.000'],
    ]);

    const [partial] = await newContract(quotas);
    await manual(partial, 250000);
    expect((await resend(partial.contract)).statusCode).toBe(200);
    expect(rowsOf(lastEmail().html)).toEqual([['Cuota 1', '$250.000'], ['TOTAL PAGADO:', '$250.000']]);
  });

  describe('every approved payment tells the buyer', () => {
    const lateInterest = { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' };
    const approveReported = async (quota, amount) => {
      const reported = await PaymentAttempt.create({
        ...org, contractId: quota.contract, clientId: buyer._id, quotas: [{ quotaId: quota._id, amount }], amount,
        paymentType: 'PARCIAL', quotaValue: quota.value, banco: 'NEQUI', paymentMethod: 'Transferencia bancaria', fechaPago: new Date(), appliedToQuotas: false, status: 'PENDIENTE',
      });
      return auth(request(app).put(`/api/payments/${reported._id}/approve?companyId=${org.companyId}`)).send({});
    };
    // The first quota is already paid: money reported for it goes on to the second one
    const withFirstPaid = () => newContract([
      { number: 1, value: 1000000, dueDate: inDays(5), status: 'pagado', amountPaid: 1000000 },
      { number: 2, value: 1000000, dueDate: inDays(35) },
    ]);
    const halfOfTheSecond = [['Cuota 2', '$300.000'], ['TOTAL PAGADO:', '$300.000']];

    it('when a reported payment goes entirely to late interest', async () => {
      await Company.updateOne({ _id: org.companyId }, { $set: { interestPolicy: { late: lateInterest } } });
      const [overdue] = await newContract([{ number: 1, value: 1000000, status: 'mora', dueDate: inDays(-30) }]);
      const res = await approveReported(overdue, 15000);
      await Company.updateOne({ _id: org.companyId }, { $unset: { interestPolicy: 1 } });
      expect(res.statusCode).toBe(200);
      expect(emails).toHaveLength(1);
      expect(rowsOf(lastEmail().html)).toEqual([['Intereses de mora', '$15.000'], ['TOTAL PAGADO:', '$15.000']]);
    });

    it('when a reported payment only half pays the quota after a paid one', async () => {
      const [paid] = await withFirstPaid();
      expect((await approveReported(paid, 300000)).statusCode).toBe(200);
      expect(emails).toHaveLength(1);
      expect(rowsOf(lastEmail().html)).toEqual(halfOfTheSecond);
    });

    it('when a manual payment only half pays the quota after a paid one', async () => {
      const [paid] = await withFirstPaid();
      expect((await manual(paid, 300000)).statusCode).toBe(200);
      expect(emails).toHaveLength(1);
      expect(rowsOf(lastEmail().html)).toEqual(halfOfTheSecond);
    });

    it('when the contract owed nothing and no quota took the money', async () => {
      const [paid] = await newContract([{ number: 1, value: 1000000, dueDate: inDays(5), status: 'pagado', amountPaid: 1000000 }]);
      expect((await approveReported(paid, 200000)).statusCode).toBe(200);
      expect(emails).toHaveLength(1);
      expect(rowsOf(lastEmail().html)).toEqual([['Sin aplicar a cuotas', '$200.000'], ['TOTAL PAGADO:', '$200.000']]);
    });
  });
});
