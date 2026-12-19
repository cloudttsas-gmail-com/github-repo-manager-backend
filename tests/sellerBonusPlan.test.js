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
import Commission from '../src/models/Commission.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';

// Some contracts say "the seller grants the buyer a bonus of $1,000,000". The bonus is a discount on the
// financing plan, applied to something specific: the first monthly quota, the balance of the initial
// quota, a chosen quota or the last quotas (or only noted, for anything else). It lowers the value of
// the quotas it reaches and the value of the contract, and every other quota keeps its agreed value.
// The schedule endpoints use transactions: run this suite against a replica set.
const stamp = Date.now();
const password = 'Password123!';
const INITIAL = 2500000;
const INITIALS = 2;
const QUOTA = 1000000;
const COUNT = 20;
const TOTAL = INITIALS * INITIAL + COUNT * QUOTA; // 25,000,000
const BONUS = 1000000;
const monthsFromNow = (n) => { const d = new Date(); d.setMonth(d.getMonth() + n); return d; };

describe('The seller bonus is a discount on the financing plan', () => {
  let owner;
  let scope;
  let client;

  const auth = (req) => req.set('Authorization', `Bearer ${owner.token}`);
  const generate = (body) => auth(request(app).post(`/api/payment-schedule/generate?companyId=${owner.companyId}`)).send(body);

  // A signed contract with its plan: two initial quotas and twenty monthly quotas. The first initial
  // quota (the reservation) is paid when `reservationPaid`
  const signedContract = async ({ reservationPaid = true, secondInitialPaid = 0 } = {}) => {
    const contract = await Contract.create({
      ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: TOTAL,
      installmentsCount: COUNT, installmentValue: QUOTA, initialQuotasCount: INITIALS,
    });
    const docs = [];
    for (let n = 1; n <= INITIALS; n++) {
      const paid = n === 1 && reservationPaid ? INITIAL : n === 2 ? secondInitialPaid : 0;
      docs.push({
        ...scope, contract: contract._id, number: n, type: 'inicial', value: INITIAL,
        amountPaid: paid, status: paid >= INITIAL ? 'pagado' : 'pendiente', dueDate: monthsFromNow(n - 1),
      });
    }
    for (let n = 1; n <= COUNT; n++) {
      docs.push({
        ...scope, contract: contract._id, number: n, type: 'normal', value: QUOTA,
        amountPaid: 0, status: 'pendiente', dueDate: monthsFromNow(INITIALS + n - 1),
      });
    }
    await Quota.insertMany(docs);
    return contract;
  };

  const planBody = (contractId, extra = {}) => ({
    contractId, totalValue: TOTAL, installmentsCount: COUNT, installmentValue: QUOTA,
    initialQuotasCount: INITIALS, initialQuotaValue: INITIAL, reason: 'Bono del vendedor', ...extra,
  });
  const bonus = (target, extra = {}) => ({ value: BONUS, target, reference: 'Cláusula 4, campaña de lanzamiento', ...extra });
  const quotasOf = async (contractId) => Quota.find({ contract: contractId }).sort({ type: 1, number: 1 }).lean();
  const find = (quotas, type, number) => quotas.find((q) => q.type === type && q.number === number);
  const sum = (quotas) => quotas.reduce((acc, q) => acc + q.value, 0);
  const untouched = (quotas, except) => quotas
    .filter((q) => !except.some(([type, number]) => q.type === type && q.number === number))
    .every((q) => q.value === (q.type === 'inicial' ? INITIAL : QUOTA) && !q.bonusDiscount);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner bonus', fullName: 'Owner bonus', email: `owner.${stamp}@bonus.test`,
      password, confirmPassword: password,
      tenantName: `Tenant bonus ${stamp}`, companyName: `Company bonus ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    client = await Client.create({ ...scope, name: 'Bonus Buyer', idNumber: `B${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    const tenantId = owner?.tenantId;
    await Commission.deleteMany({ tenantId });
    await PaymentAttempt.deleteMany({ tenantId });
    await Quota.deleteMany({ tenantId });
    await Contract.deleteMany({ tenantId });
    await Client.deleteMany({ tenantId });
    await UserCompany.deleteMany({ tenantId });
    await User.deleteMany({ tenantId });
    await Company.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /bonus\.test$/ });
  });

  it('applied to the first monthly quota, it settles that quota and lowers the contract value', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('firstQuota') }));
    expect(res.statusCode).toBe(200);

    const quotas = await quotasOf(contract._id);
    expect(quotas).toHaveLength(INITIALS + COUNT);
    expect(find(quotas, 'normal', 1)).toMatchObject({ value: 0, bonusDiscount: BONUS, amountPaid: 0, status: 'pagado' });
    expect(find(quotas, 'normal', 1).bonusNote).toMatch(/Cláusula 4/);
    expect(untouched(quotas, [['normal', 1]])).toBe(true);
    expect(sum(quotas)).toBe(TOTAL - BONUS);

    const saved = await Contract.findById(contract._id).lean();
    expect(saved.totalValue).toBe(TOTAL - BONUS);
    expect(saved.bonusValue).toBe(BONUS);
    expect(saved.planBonus).toMatchObject({
      value: BONUS, target: 'firstQuota', reference: 'Cláusula 4, campaña de lanzamiento', contractValue: TOTAL,
    });
    expect(saved.planBonus.applied).toEqual([expect.objectContaining({ type: 'normal', number: 1, amount: BONUS })]);
    // It is not money: no payment and no receipt
    expect(await PaymentAttempt.countDocuments({ contractId: contract._id })).toBe(0);
  });

  it('a bonus larger than the first quota goes on to the next monthly quotas', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('firstQuota', { value: 1500000 }) }));
    expect(res.statusCode).toBe(200);
    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'normal', 1)).toMatchObject({ value: 0, bonusDiscount: QUOTA, status: 'pagado' });
    expect(find(quotas, 'normal', 2)).toMatchObject({ value: 500000, bonusDiscount: 500000, status: 'pendiente' });
    expect(sum(quotas)).toBe(TOTAL - 1500000);
  });

  it('applied to the balance of the initial quota, it lowers the initial quotas still owed', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('initialBalance') }));
    expect(res.statusCode).toBe(200);

    const quotas = await quotasOf(contract._id);
    // The reservation (initial 1) was paid: the bonus goes to the balance, initial 2
    expect(find(quotas, 'inicial', 1)).toMatchObject({ value: INITIAL, amountPaid: INITIAL, status: 'pagado' });
    expect(find(quotas, 'inicial', 2)).toMatchObject({ value: INITIAL - BONUS, bonusDiscount: BONUS, status: 'pendiente' });
    expect(untouched(quotas, [['inicial', 2]])).toBe(true);
    expect(sum(quotas)).toBe(TOTAL - BONUS);
    expect((await Contract.findById(contract._id).lean()).totalValue).toBe(TOTAL - BONUS);
  });

  it('a bonus that completes the initial quota counts for the commission milestone', async () => {
    // 1,500,000 already paid of the second initial quota: the bonus pays the rest
    const contract = await signedContract({ secondInitialPaid: 1500000 });
    await Commission.create({
      ...scope, planId: new mongoose.Types.ObjectId(), contractId: contract._id, sellerId: new mongoose.Types.ObjectId(),
      totalAmount: 500000,
      installments: [{ milestoneKey: 'INITIAL_QUOTA', amount: 500000, status: 'PENDING' }],
    });

    const res = await generate(planBody(contract._id, { bonus: bonus('initialBalance') }));
    expect(res.statusCode).toBe(200);

    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'inicial', 2)).toMatchObject({ value: 1500000, amountPaid: 1500000, bonusDiscount: BONUS, status: 'pagado' });
    const commission = await Commission.findOne({ contractId: contract._id }).lean();
    expect(commission.installments[0].status).toBe('AVAILABLE');
  });

  it('a bonus larger than the balance of the initial quota is refused and nothing changes', async () => {
    const contract = await signedContract({ secondInitialPaid: 2000000 });
    const res = await generate(planBody(contract._id, { bonus: bonus('initialBalance') }));
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/bono/i);
    const quotas = await quotasOf(contract._id);
    expect(quotas.every((q) => !q.bonusDiscount)).toBe(true);
    expect((await Contract.findById(contract._id).lean()).totalValue).toBe(TOTAL);
  });

  it('applied to a chosen quota, only that quota changes', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('quota', { quota: { type: 'normal', number: 5 } }) }));
    expect(res.statusCode).toBe(200);
    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'normal', 5)).toMatchObject({ value: 0, bonusDiscount: BONUS, status: 'pagado' });
    expect(untouched(quotas, [['normal', 5]])).toBe(true);
  });

  it('applied to the last quotas, it runs from the last one backwards', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('lastQuotas', { value: 1500000 }) }));
    expect(res.statusCode).toBe(200);
    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'normal', COUNT)).toMatchObject({ value: 0, bonusDiscount: QUOTA, status: 'pagado' });
    expect(find(quotas, 'normal', COUNT - 1)).toMatchObject({ value: 500000, bonusDiscount: 500000 });
    expect(untouched(quotas, [['normal', COUNT], ['normal', COUNT - 1]])).toBe(true);
  });

  it('a bonus for something else is only noted: no quota and not the contract value change', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('other', { reference: 'Gastos de escrituración' }) }));
    expect(res.statusCode).toBe(200);
    const quotas = await quotasOf(contract._id);
    expect(untouched(quotas, [])).toBe(true);
    const saved = await Contract.findById(contract._id).lean();
    expect(saved.totalValue).toBe(TOTAL);
    expect(saved.planBonus).toMatchObject({ value: BONUS, target: 'other', reference: 'Gastos de escrituración', applied: [] });
  });

  it('a bonus without a reference to the clause or campaign is refused', async () => {
    const contract = await signedContract();
    const res = await generate(planBody(contract._id, { bonus: bonus('firstQuota', { reference: '  ' }) }));
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/cláusula|campaña/i);
  });

  it('structuring the plan again with the same bonus does not discount it twice', async () => {
    const contract = await signedContract();
    expect((await generate(planBody(contract._id, { bonus: bonus('firstQuota') }))).statusCode).toBe(200);
    const again = await generate(planBody(contract._id, { bonus: bonus('firstQuota') }));
    expect(again.statusCode).toBe(200);

    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'normal', 1)).toMatchObject({ value: 0, bonusDiscount: BONUS });
    expect(sum(quotas)).toBe(TOTAL - BONUS);
    expect((await Contract.findById(contract._id).lean()).totalValue).toBe(TOTAL - BONUS);
  });

  it('a plan sent without bonus keeps the bonus the contract already has', async () => {
    const contract = await signedContract();
    expect((await generate(planBody(contract._id, { bonus: bonus('initialBalance') }))).statusCode).toBe(200);
    const again = await generate(planBody(contract._id));
    expect(again.statusCode).toBe(200);
    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'inicial', 2)).toMatchObject({ value: INITIAL - BONUS, bonusDiscount: BONUS });
    expect(sum(quotas)).toBe(TOTAL - BONUS);
  });

  it('a contract that already has a bonus from the sale or the import asks to confirm it is not discounted twice', async () => {
    const contract = await signedContract();
    // A sale in Operix took the catalog bonus off the total: the contract value may already be net
    await Contract.updateOne({ _id: contract._id }, { bonus: 'Bono lanzamiento', bonusValue: BONUS });
    const res = await generate(planBody(contract._id, { bonus: bonus('firstQuota') }));
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/dos veces/);
    expect(res.body.data).toMatchObject({ priorBonus: { name: 'Bono lanzamiento', value: BONUS } });
    expect((await quotasOf(contract._id)).every((q) => !q.bonusDiscount)).toBe(true);

    const confirmed = await generate(planBody(contract._id, { bonus: bonus('firstQuota', { confirmPriorBonus: true }) }));
    expect(confirmed.statusCode).toBe(200);
    expect(find(await quotasOf(contract._id), 'normal', 1)).toMatchObject({ value: 0, bonusDiscount: BONUS });
    // Once the plan carries the bonus, structuring it again asks nothing
    expect((await generate(planBody(contract._id, { bonus: bonus('firstQuota') }))).statusCode).toBe(200);
  });

  it('bonus: null takes the bonus off: the quotas go back to their agreed value', async () => {
    const contract = await signedContract({ secondInitialPaid: 1500000 });
    expect((await generate(planBody(contract._id, { bonus: bonus('initialBalance') }))).statusCode).toBe(200);
    const res = await generate(planBody(contract._id, { bonus: null }));
    expect(res.statusCode).toBe(200);

    const quotas = await quotasOf(contract._id);
    expect(find(quotas, 'inicial', 2)).toMatchObject({ value: INITIAL, amountPaid: 1500000 });
    expect(find(quotas, 'inicial', 2).status).not.toBe('pagado');
    expect(quotas.every((q) => !q.bonusDiscount)).toBe(true);
    const saved = await Contract.findById(contract._id).lean();
    expect(saved.totalValue).toBe(TOTAL);
    expect(saved.planBonus?.value).toBeFalsy();
  });
});
