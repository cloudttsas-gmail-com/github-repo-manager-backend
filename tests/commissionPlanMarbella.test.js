import 'dotenv/config';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import Commission from '../src/models/Commission.js';
import CommissionPlan from '../src/models/CommissionPlan.js';
import { evaluateCommissionMilestones } from '../src/services/commission.service.js';

// End-to-end check of the Marbella commission plan: a real sale through POST /lots/:id/sell, the
// quotas it generates, and the moment each commission installment is released as quotas get paid.
const stamp = Date.now();
const password = 'Password123!';
const PRICE = 100000000;

const MARBELLA_TIERS = [
  { initialQuotaPercentage: 10, milestones: [
    { key: 'INITIAL_QUOTA', amount: 2500000 },
    { key: 'QUOTA_NUMBER', quotaNumber: 6, amount: 2500000 },
  ] },
  { initialQuotaPercentage: 30, milestones: [{ key: 'INITIAL_QUOTA', amount: 5000000 }] },
];

describe('Marbella commission plan, end to end', () => {
  let org;
  let n = 0;
  const q = () => `companyId=${org.companyId}`;
  const auth = (r) => r.set('Authorization', `Bearer ${org.token}`);

  const newLot = () => {
    n += 1;
    return Lot.create({ tenantId: org.tenantId, companyId: org.companyId, lotNumber: `M-${n}-${stamp}`, area: 100, price: PRICE, status: 'disponible' });
  };
  const sell = async (body) => {
    const lot = await newLot();
    const res = await auth(request(app).post(`/api/lots/${lot._id}/sell?${q()}`)).send({
      clientData: { name: `Comprador ${lot.lotNumber}`, idNumber: lot.lotNumber },
      installmentsCount: 12, paymentDay: 5, sellerId: org.userId, ...body,
    });
    expect([res.statusCode, res.body.message]).toEqual([200, expect.anything()]);
    return Contract.findOne({ lot: lot._id });
  };
  const commissionOf = (contract) => Commission.findOne({ contractId: contract._id });
  const pay = async (contract, filter) => {
    await Quota.updateMany({ contract: contract._id, ...filter }, { status: 'pagado' });
    await evaluateCommissionMilestones({ contractId: contract._id, tenantId: org.tenantId, companyId: org.companyId });
    return commissionOf(contract);
  };
  const createPlan = (body) => auth(request(app).post(`/api/commission-plans?${q()}`)).send(body);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@marbella.test`, password, confirmPassword: password,
      tenantName: `Tenant marbella ${stamp}`, companyName: `Company marbella ${stamp}`,
    });
    const company = res.body.data.company;
    const account = await UserAccount.findOne({ email: `owner.${stamp}@marbella.test` });
    const user = await User.findOne({ accountId: account._id });
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId), userId: String(user._id) };
  });

  afterAll(async () => {
    const tenantId = org?.tenantId;
    if (!tenantId) return;
    await Commission.deleteMany({ tenantId });
    await CommissionPlan.deleteMany({ tenantId });
    await Quota.deleteMany({ tenantId });
    await Contract.deleteMany({ tenantId });
    await Client.deleteMany({ tenantId });
    await Lot.deleteMany({ tenantId });
    await UserCompany.deleteMany({ tenantId });
    await User.deleteMany({ tenantId });
    await Company.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /marbella\.test$/ });
  });

  describe('one plan with a range per initial quota %', () => {
    beforeAll(async () => {
      const res = await createPlan({ name: 'Marbella', baseType: 'fixed', baseValue: 5000000, tiers: MARBELLA_TIERS });
      expect(res.statusCode).toBe(201);
    });

    it('CI 10%: $2.5M when the initial quota is fully paid, $2.5M when ordinary quota #6 is paid', async () => {
      const contract = await sell({ initialQuotaPercentage: 10 });
      let c = await commissionOf(contract);
      expect(c.totalAmount).toBe(5000000);
      expect(c.installments.map((i) => [i.milestoneKey, i.quotaNumber ?? null, i.amount, i.status])).toEqual([
        ['INITIAL_QUOTA', null, 2500000, 'PENDING'],
        ['QUOTA_NUMBER', 6, 2500000, 'PENDING'],
      ]);

      c = await pay(contract, { type: 'inicial' });
      expect(c.installments.map((i) => i.status)).toEqual(['AVAILABLE', 'PENDING']);

      c = await pay(contract, { type: 'normal', number: { $lte: 5 } });
      expect(c.installments[1].status).toBe('PENDING');

      c = await pay(contract, { type: 'normal', number: 6 });
      expect(c.installments[1].status).toBe('AVAILABLE');
    });

    it('CI 30%: the whole $5M when the initial quota is fully paid', async () => {
      const contract = await sell({ initialQuotaPercentage: 30 });
      let c = await commissionOf(contract);
      expect(c.installments.map((i) => [i.milestoneKey, i.amount])).toEqual([['INITIAL_QUOTA', 5000000]]);
      c = await pay(contract, { type: 'inicial' });
      expect(c.installments[0].status).toBe('AVAILABLE');
    });

    it('a partial separation counts as part of the initial quota: release comes with the rest of it', async () => {
      // CI 10% of $100M = $10M: $2M separation on the day of the sale and $8M left
      const contract = await sell({ initialQuotaPercentage: 10, separationAmount: 2000000 });
      const initial = await Quota.find({ contract: contract._id, type: 'inicial' }).sort({ number: 1 });
      expect(initial.map((x) => [x.number, x.value, x.status])).toEqual([[0, 2000000, 'pagado'], [1, 8000000, 'pendiente']]);
      let c = await commissionOf(contract);
      expect(c.installments[0].status).toBe('PENDING');
      c = await pay(contract, { _id: initial[1]._id });
      expect(c.installments[0].status).toBe('AVAILABLE');
    });

    it('CI 20% (between ranges) uses the 10% range', async () => {
      const contract = await sell({ initialQuotaPercentage: 20 });
      const c = await commissionOf(contract);
      expect(c.installments.map((i) => i.amount)).toEqual([2500000, 2500000]);
    });

    it('CI 100% (contado) uses the 30% range', async () => {
      const contract = await sell({ initialQuotaPercentage: 100, installmentsCount: 0 });
      const c = await commissionOf(contract);
      expect(c.installments.map((i) => i.amount)).toEqual([5000000]);
    });

    it('CI 5% (below every range) creates no commission at all', async () => {
      const contract = await sell({ initialQuotaPercentage: 5 });
      expect(await commissionOf(contract)).toBeNull();
    });

    it('a separation that covers the whole initial quota releases the first payment right at the sale', async () => {
      // CI 10% of $100M = $10M, all of it paid as separation on the day of the sale
      const contract = await sell({ initialQuotaPercentage: 10, separationAmount: 10000000 });
      const c = await commissionOf(contract);
      expect(c.installments[0].status).toBe('AVAILABLE');
    });
  });

  describe('a project keeps a single active plan', () => {
    it('creating an active plan turns the previous active one off', async () => {
      const first = await createPlan({ name: 'Plan A', baseType: 'fixed', baseValue: 5000000, tiers: MARBELLA_TIERS });
      const second = await createPlan({ name: 'Plan B', baseType: 'fixed', baseValue: 3000000, milestones: [{ key: 'INITIAL_QUOTA', portion: 1 }] });
      expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
      const active = await CommissionPlan.find({ tenantId: org.tenantId, isActive: true });
      expect(active.map((p) => p.name)).toEqual(['Plan B']);
    });

    it('turning an old plan back on turns the current one off, and new sales use it', async () => {
      const planA = await CommissionPlan.findOne({ tenantId: org.tenantId, name: 'Plan A' });
      const res = await auth(request(app).put(`/api/commission-plans/${planA._id}?${q()}`)).send({
        name: planA.name, baseType: planA.baseType, baseValue: planA.baseValue, tiers: MARBELLA_TIERS, milestones: [], isActive: true,
      });
      expect(res.statusCode).toBe(200);
      const active = await CommissionPlan.find({ tenantId: org.tenantId, isActive: true });
      expect(active.map((p) => p.name)).toEqual(['Plan A']);
      const contract = await sell({ initialQuotaPercentage: 10 });
      const c = await commissionOf(contract);
      expect(c.installments.map((i) => i.amount)).toEqual([2500000, 2500000]);
    });

    it('an inactive plan never turns the active one off', async () => {
      await createPlan({ name: 'Borrador', baseType: 'fixed', baseValue: 1000000, isActive: false, milestones: [{ key: 'INITIAL_QUOTA', portion: 1 }] });
      const active = await CommissionPlan.find({ tenantId: org.tenantId, isActive: true });
      expect(active.map((p) => p.name)).toEqual(['Plan A']);
    });
  });
});
