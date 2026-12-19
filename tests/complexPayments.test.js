import {
  describe, it, expect, beforeAll, afterAll, afterEach, jest,
} from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import UnitResident from '../src/models/UnitResident.js';
import ChargeConcept from '../src/models/ChargeConcept.js';
import Charge from '../src/models/Charge.js';
import BillingRun from '../src/models/BillingRun.js';
import UnitPayment from '../src/models/UnitPayment.js';
import UsuryRate from '../src/models/UsuryRate.js';
import AuditLog from '../src/models/AuditLog.js';
import IdempotencyKey from '../src/models/IdempotencyKey.js';
import UserCompany from '../src/models/UserCompany.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { draftRun, issueRun } from '../src/services/complex/billingRuns.service.js';
import { applyCredits } from '../src/services/complex/unitPayments.service.js';

const PAY_FIRST = 'Primero reversa el pago';

describe('Complex payments, late interest and credit', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];
  let requestCount = 0;

  const makeMember = async (tenant, company, key, role) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@cpay.test`, passwordHash: 'Password123!', fullName: `Member ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role });
    if (role !== 'tenant_admin') await UserCompany.create({ userId: user._id, companyId: company._id, tenantId: tenant._id, role });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role })}` };
  };
  const q = (company = ctx.company) => `companyId=${company._id}`;
  const post = (path, body, as = ctx.admin, company = ctx.company) => request(app).post(`/api/complex${path}?${q(company)}`).set(as).send(body);
  const get = (path, query = '', as = ctx.admin) => request(app).get(`/api/complex${path}?${q()}${query}`).set(as);
  const base = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id });
  const scope = () => ({ ...base(), accountId: ctx.accountId });
  const noon = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
  const nextId = () => `req-${stamp}-${(requestCount += 1)}`;
  const pay = (unit, amount, paidAt, extra = {}, as = ctx.admin) => post('/payments', {
    requestId: nextId(), unitId: String(unit._id), amount, paidAt, method: 'transfer', ...extra,
  }, as);
  const charge = (unit, fields = {}) => Charge.create({
    ...base(),
    unitId: unit._id,
    conceptName: 'Administración',
    kind: 'ordinary',
    period: (fields.due || '2026-11-10').slice(0, 7),
    amount: 400000,
    dueDate: noon(fields.due || '2026-11-10'),
    origin: 'manual',
    ...fields,
  });
  const reload = (doc) => Charge.findById(doc._id).lean();
  const twoPercent = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };
  const usury = (rates) => jest.spyOn(UsuryRate, 'find').mockReturnValue({ select: () => ({ lean: async () => rates }) });
  const highUsury = [{ validFrom: noon('2020-01-01'), validTo: noon('2030-12-31'), usuryEA: 40 }];

  beforeAll(async () => {
    await request(app).get('/api/health');
    await Promise.all([Charge.init(), BillingRun.init(), UnitPayment.init(), IdempotencyKey.init(), UnitResident.init()]);
    ctx.tenant = await Tenant.create({ name: `Pay complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Pay other ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Pay project ${stamp}`, slug: `cpay-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Pay other project ${stamp}`, slug: `cpay-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    const account = await UserAccount.create({ email: `admin.${stamp}@cpay.test`, passwordHash: 'Password123!', fullName: 'Admin' });
    accountIds.push(account._id);
    const adminUser = await User.create({ accountId: account._id, tenantId: ctx.tenant._id, role: 'tenant_admin' });
    ctx.accountId = account._id;
    ctx.admin = { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: adminUser._id, tenantId: ctx.tenant._id, role: 'tenant_admin' })}` };
    ctx.viewer = await makeMember(ctx.tenant, ctx.company, 'viewer', 'contador');
    ctx.otherAdmin = await makeMember(other, ctx.otherCompany, 'other', 'tenant_admin');
    ctx.units = [];
    for (let n = 1; n <= 4; n += 1) {
      const unit = await PropertyUnit.create({ ...base(), block: 'B', number: String(200 + n), coefficient: 25 });
      ctx.units.push(unit);
      const person = await Client.create({ ...base(), name: `Propietaria ${unit.number}` });
      await UnitResident.create({ ...base(), unitId: unit._id, clientId: person._id, role: 'owner', from: '2026-01-01', isBillingContact: true });
    }
    ctx.otherUnit = await PropertyUnit.create({ tenantId: other._id, companyId: ctx.otherCompany._id, block: 'Z', number: '1' });
  });

  afterAll(async () => {
    for (const Model of [UnitPayment, Charge, BillingRun, ChargeConcept, UnitResident, Client, PropertyUnit, AuditLog, User, UserCompany]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await IdempotencyKey.deleteMany({ key: new RegExp(`req-${stamp}-`) });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const Model of [UnitPayment, Charge, BillingRun, ChargeConcept, AuditLog]) await Model.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.updateMany({ tenantId: { $in: tenantIds } }, { $set: { status: 'active' } });
    await Company.updateOne({ _id: ctx.company._id }, { $unset: { interestPolicy: 1, complexBilling: 1 } });
  });

  it('applies interest first: 8.000 owed, 5.000 only lowers it and 403.000 settles the rest', async () => {
    usury(highUsury);
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: twoPercent } });
    const [unit] = ctx.units;
    const oct = await charge(unit, { due: '2026-10-10' });

    const preview = await post('/payments/preview', { unitId: String(unit._id), amount: 408000, paidAt: '2026-11-09' });
    expect(preview.statusCode).toBe(200);
    expect(preview.body.data.applied).toEqual([expect.objectContaining({ chargeId: String(oct._id), interest: 8000, capital: 400000, discount: 0 })]);
    expect(preview.body.data.credit).toBe(0);
    expect(await UnitPayment.countDocuments({ unitId: unit._id })).toBe(0);

    const small = await pay(unit, 5000, '2026-11-09');
    expect(small.statusCode).toBe(201);
    expect(await reload(oct)).toMatchObject({ paidAmount: 0, interestPaid: 5000, status: 'pending' });
    const rest = await pay(unit, 403000, '2026-11-09');
    expect(rest.body.data.payment.applied).toEqual([expect.objectContaining({ interest: 3000, capital: 400000 })]);
    expect(await reload(oct)).toMatchObject({ paidAmount: 400000, interestPaid: 8000, status: 'paid' });
  });

  it('pays January first and the rest to February; the owner may choose', async () => {
    const [, unit] = ctx.units;
    const jan = await charge(unit, { due: '2026-09-10' });
    const feb = await charge(unit, { due: '2026-10-10' });
    const res = await pay(unit, 500000, '2026-11-01');
    expect(res.statusCode).toBe(201);
    expect(await reload(jan)).toMatchObject({ paidAmount: 400000, status: 'paid' });
    expect(await reload(feb)).toMatchObject({ paidAmount: 100000, status: 'partial' });

    const unit3 = ctx.units[2];
    const old = await charge(unit3, { due: '2026-09-10' });
    const chosen = await charge(unit3, { due: '2026-10-10' });
    const asked = await pay(unit3, 400000, '2026-11-01', { firstChargeIds: [String(chosen._id)] });
    expect(asked.statusCode).toBe(201);
    expect(await reload(chosen)).toMatchObject({ paidAmount: 400000, status: 'paid' });
    expect(await reload(old)).toMatchObject({ paidAmount: 0, status: 'pending' });
    const audit = await AuditLog.findOne({ action: 'REGISTER_UNIT_PAYMENT', targetId: String(asked.body.data.payment._id) }).lean();
    expect(audit.details.firstChargeIds).toEqual([String(chosen._id)]);
    // A charge of another unit cannot be asked for
    const wrong = await pay(unit3, 1000, '2026-11-01', { firstChargeIds: [String(jan._id)] });
    expect(wrong.statusCode).toBe(404);
  });

  it('gives the early payment discount by the date paid, not the date registered', async () => {
    const [unit, unit2] = ctx.units;
    const discount = { amount: 40000, until: noon('2026-11-10'), requiresNoDebt: true };
    const nov = await charge(unit, { due: '2026-11-15', discount });
    const res = await pay(unit, 360000, '2026-11-09');
    expect(res.statusCode).toBe(201);
    expect(await reload(nov)).toMatchObject({ paidAmount: 360000, discountApplied: 40000, status: 'paid' });

    // 180.000 on day 5 and 180.000 on day 9 settle it; reversing the first takes the discount away
    const split = await charge(unit2, { due: '2026-11-15', discount });
    const first = await pay(unit2, 180000, '2026-11-05');
    await pay(unit2, 180000, '2026-11-09');
    expect(await reload(split)).toMatchObject({ paidAmount: 360000, discountApplied: 40000, status: 'paid' });
    const reversed = await post(`/payments/${first.body.data.payment._id}/reverse`, { reason: 'Consignación devuelta' });
    expect(reversed.statusCode).toBe(200);
    expect(await reload(split)).toMatchObject({ paidAmount: 180000, discountApplied: 0, status: 'partial' });
    const second = await UnitPayment.findOne({ unitId: unit2._id, status: 'approved' }).lean();
    expect(second.applied[0].discount).toBe(0);
  });

  it('leaves the surplus as credit, uses it when the next month is issued and reverses all of it', async () => {
    const [unit] = ctx.units;
    await ChargeConcept.create({
      ...base(), name: 'Administración', kind: 'ordinary', rates: [{ from: '2026-11', amountMode: 'equal', equalAmount: 400000 }], startsOn: '2026-11', dueDay: 10,
    });
    const nov = await draftRun(scope(), '2026-11');
    await issueRun(scope(), nov._id);
    const res = await pay(unit, 1000000, '2026-11-20');
    expect(res.statusCode).toBe(201);
    expect(res.body.data.payment.creditRemaining).toBe(600000);
    expect(res.body.data.payment.receiptNumber).toMatch(/^\d+$/);

    const dec = await draftRun(scope(), '2026-12');
    const issued = await post(`/runs/${dec._id}/issue`, {});
    expect(issued.statusCode).toBe(200);
    const decCharge = await Charge.findOne({ runId: dec._id, unitId: unit._id }).lean();
    expect(decCharge).toMatchObject({ paidAmount: 400000, status: 'paid' });
    let payment = await UnitPayment.findById(res.body.data.payment._id).lean();
    expect(payment.creditRemaining).toBe(200000);
    expect(payment.applied).toHaveLength(2);
    expect(payment.applied[1]).toMatchObject({ fromCredit: true, capital: 400000 });
    expect(await AuditLog.exists({ action: 'APPLY_UNIT_CREDIT', targetId: String(payment._id) })).toBeTruthy();

    // Resuming the issue never applies the credit twice
    await applyCredits(scope(), { runId: dec._id });
    payment = await UnitPayment.findById(payment._id).lean();
    expect(payment).toMatchObject({ creditRemaining: 200000 });
    expect(payment.applied).toHaveLength(2);

    // November was paid with real money: its month cannot be voided, and the answer names the receipt
    const blocked = await post(`/runs/${nov._id}/void`, { reason: 'Error' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body.message).toBe(`${PAY_FIRST} (recibo ${payment.receiptNumber})`);

    const reversed = await post(`/payments/${payment._id}/reverse`, { reason: 'Cheque sin fondos' });
    expect(reversed.statusCode).toBe(200);
    const novCharge = await Charge.findOne({ runId: nov._id, unitId: unit._id }).lean();
    expect(novCharge).toMatchObject({ paidAmount: 0, status: 'pending' });
    expect(await Charge.findById(decCharge._id).lean()).toMatchObject({ paidAmount: 0, status: 'pending' });
    expect(await UnitPayment.findById(payment._id).lean()).toMatchObject({ status: 'reversed', creditRemaining: 0, reverseReason: 'Cheque sin fondos' });
    expect(await AuditLog.exists({ action: 'REVERSE_UNIT_PAYMENT', targetId: String(payment._id) })).toBeTruthy();
    const again = await post(`/payments/${payment._id}/reverse`, { reason: 'Otra vez' });
    expect(again.statusCode).toBe(409);
  });

  it('two payments at once on the same unit: one settles, the other is credit', async () => {
    const unit = ctx.units[3];
    const nov = await charge(unit);
    const [a, b] = await Promise.all([pay(unit, 400000, '2026-11-20'), pay(unit, 400000, '2026-11-20')]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(await reload(nov)).toMatchObject({ paidAmount: 400000, status: 'paid' });
    const credits = [a, b].map((r) => r.body.data.payment.creditRemaining).sort((x, y) => x - y);
    expect(credits).toEqual([0, 400000]);
  });

  it('refuses a repeated request, a future date and amounts that are not whole pesos', async () => {
    const [unit] = ctx.units;
    await charge(unit);
    const body = { requestId: nextId(), unitId: String(unit._id), amount: 1000, paidAt: '2026-11-20' };
    expect((await post('/payments', body)).statusCode).toBe(201);
    expect((await post('/payments', body)).statusCode).toBe(409);
    const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
    expect((await pay(unit, 1000, tomorrow)).statusCode).toBe(400);
    for (const amount of [0, -1000, 1000.5, '1000']) expect((await pay(unit, amount, '2026-11-20')).statusCode).toBe(400);
    expect((await post('/payments', { unitId: String(unit._id), amount: 1000, paidAt: '2026-11-20' })).statusCode).toBe(400);
    expect(await UnitPayment.countDocuments({ unitId: unit._id })).toBe(1);
  });

  it('refuses an inactive unit and a unit of another complex', async () => {
    const [unit] = ctx.units;
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { status: 'inactive' } });
    expect((await pay(unit, 1000, '2026-11-20')).statusCode).toBe(409);
    expect((await pay(ctx.otherUnit, 1000, '2026-11-20')).statusCode).toBe(404);
  });

  it('maxLegal without a usury rate loaded charges no interest and says so', async () => {
    usury([]);
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: { late: { enabled: true, rateMode: 'maxLegal', startsOn: 'dueDate' } } } });
    const [unit] = ctx.units;
    const oct = await charge(unit, { due: '2026-10-10' });
    const res = await pay(unit, 400000, '2026-11-20');
    expect(res.statusCode).toBe(201);
    expect(res.body.data.missingUsury).toBe(true);
    expect(await reload(oct)).toMatchObject({ paidAmount: 400000, interestPaid: 0, status: 'paid' });
  });

  it('lists the payments; an accountant sees them and cannot register one', async () => {
    const [unit] = ctx.units;
    await charge(unit);
    await pay(unit, 400000, '2026-11-20');
    const list = await get('/payments', `&unitId=${unit._id}`, ctx.viewer);
    expect(list.statusCode).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ amount: 400000, unitLabel: expect.stringContaining('201') });
    // Each applied entry names the concept and month it paid, as the statement does
    expect(list.body.data[0].applied[0]).toMatchObject({ conceptName: expect.any(String), period: expect.stringMatching(/^\d{4}-\d{2}$/), capital: 400000 });
    expect((await pay(unit, 1000, '2026-11-20', {}, ctx.viewer)).statusCode).toBe(403);
    expect((await get('/payments', '', ctx.otherAdmin)).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('previews without writing: a pending opening balance is shown, and only registering converts it', async () => {
    const [unit] = ctx.units;
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: { amount: 250000, dueDate: noon('2026-09-30') }, openingBalanceChargeId: null } });
    const preview = await post('/payments/preview', { unitId: String(unit._id), amount: 300000, paidAt: '2026-11-20' });
    expect(preview.statusCode).toBe(200);
    expect(preview.body.data.applied).toEqual([expect.objectContaining({ capital: 250000, conceptName: 'Saldo anterior' })]);
    expect(preview.body.data.credit).toBe(50000);
    // The opening balance says so: its id lives only in this preview
    expect(preview.body.data.charges).toEqual([expect.objectContaining({ conceptName: 'Saldo anterior', origin: 'opening_balance' })]);
    expect(await Charge.countDocuments({ unitId: unit._id })).toBe(0);
    expect((await PropertyUnit.findById(unit._id).lean()).openingBalanceChargeId).toBeNull();

    const res = await pay(unit, 300000, '2026-11-20');
    expect(res.statusCode).toBe(201);
    const opening = await Charge.findOne({ unitId: unit._id, origin: 'opening_balance' }).lean();
    expect(opening).toMatchObject({ paidAmount: 250000, status: 'paid' });
    expect(String(opening.createdBy)).toBe(String(ctx.accountId));
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: null, openingBalanceChargeId: null } });
  });

  it('judges "up to date" on the payment date: a later-dated payment registered first does not count', async () => {
    const [, unit] = ctx.units;
    const oct = await charge(unit, { due: '2026-10-10' });
    const nov = await charge(unit, { due: '2026-11-15', discount: { amount: 40000, until: noon('2026-11-10'), requiresNoDebt: true } });
    expect((await pay(unit, 400000, '2026-11-20')).statusCode).toBe(201);
    expect(await reload(oct)).toMatchObject({ status: 'paid' });
    // Dated 9 November, when October was still owed: no discount
    expect((await pay(unit, 360000, '2026-11-09')).statusCode).toBe(201);
    expect(await reload(nov)).toMatchObject({ paidAmount: 360000, discountApplied: 0, status: 'partial' });
  });

  it('reversing a payment takes away a later discount that needed the unit up to date', async () => {
    const unit = ctx.units[2];
    const oct = await charge(unit, { due: '2026-10-10' });
    const nov = await charge(unit, { due: '2026-11-15', discount: { amount: 40000, until: noon('2026-11-10'), requiresNoDebt: true } });
    const first = await pay(unit, 400000, '2026-11-01');
    const second = await pay(unit, 360000, '2026-11-09');
    expect(await reload(nov)).toMatchObject({ discountApplied: 40000, status: 'paid' });
    const reversed = await post(`/payments/${first.body.data.payment._id}/reverse`, { reason: 'Consignación devuelta' });
    expect(reversed.statusCode).toBe(200);
    expect(await reload(oct)).toMatchObject({ paidAmount: 0, status: 'pending' });
    expect(await reload(nov)).toMatchObject({ paidAmount: 360000, discountApplied: 0, status: 'partial' });
    expect((await UnitPayment.findById(second.body.data.payment._id).lean()).applied[0].discount).toBe(0);
    const audit = await AuditLog.findOne({ action: 'REVERSE_UNIT_PAYMENT', targetId: String(first.body.data.payment._id) }).lean();
    expect(audit.details.discountsRemoved).toEqual([
      { chargeId: String(nov._id), amount: 40000, paymentId: String(second.body.data.payment._id), reason: 'not_up_to_date' },
    ]);
  });

  it('a credit used at issue earns the discount only if the charge existed by its discount day', async () => {
    const [unit, unit2] = ctx.units;
    await ChargeConcept.create({
      ...base(), name: 'Administración', kind: 'ordinary', rates: [{ from: '2026-12', amountMode: 'equal', equalAmount: 400000 }],
      startsOn: '2026-12', dueDay: 10, earlyPayment: { mode: 'amount', value: 40000, untilDay: 5 },
    });
    // Both paid before December's discount day; December is issued after it, January before
    const early = await pay(unit, 1000000, '2026-12-01');
    const early2 = await pay(unit2, 1000000, '2026-12-01');
    const dec = await draftRun(scope(), '2026-12');
    await issueRun(scope(), dec._id);
    expect(await Charge.findOne({ runId: dec._id, unitId: unit._id }).lean()).toMatchObject({ paidAmount: 400000, discountApplied: 0, status: 'paid' });
    const jan = await draftRun(scope(), '2027-01');
    await issueRun(scope(), jan._id);
    expect(await Charge.findOne({ runId: jan._id, unitId: unit._id }).lean()).toMatchObject({ paidAmount: 360000, discountApplied: 40000, status: 'paid' });
    expect((await UnitPayment.findById(early.body.data.payment._id).lean()).creditRemaining).toBe(240000);
    expect((await UnitPayment.findById(early2.body.data.payment._id).lean()).creditRemaining).toBe(240000);
  });

  it('a charge with only a discount applied cannot be voided', async () => {
    const [unit] = ctx.units;
    const odd = await charge(unit, { discountApplied: 40000 });
    const res = await post(`/charges/${odd._id}/void`, { reason: 'Error' });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(PAY_FIRST);
  });

  it('opens the interest policy to the complex', async () => {
    const read = await request(app).get(`/api/interest/policy?${q()}`).set(ctx.viewer);
    expect(read.statusCode).toBe(200);
    const saved = await request(app).put(`/api/interest/policy?${q()}`).set(ctx.admin).send({ scope: 'project', policy: { late: { graceDays: 5 } } });
    expect(saved.statusCode).toBe(200);
    expect((await Company.findById(ctx.company._id).lean()).interestPolicy.late.graceDays).toBe(5);
    const refused = await request(app).put(`/api/interest/policy?${q()}`).set(ctx.viewer).send({ scope: 'project', policy: { late: { graceDays: 1 } } });
    expect(refused.statusCode).toBe(403);
  });

  // ---------------------------------------------------------------- credit, voids and new debt

  const monthlyAdministration = (from = '2026-11') => ChargeConcept.create({
    ...base(), name: 'Administración', kind: 'ordinary', rates: [{ from, amountMode: 'equal', equalAmount: 400000 }], startsOn: from, dueDay: 10,
  });
  const issueMonth = async (period) => {
    const run = await draftRun(scope(), period);
    return issueRun(scope(), run._id);
  };
  const paymentOf = (res) => UnitPayment.findById(res.body.data.payment._id).lean();

  it('voiding a month paid only by credit gives the credit back, and issuing it again uses it again', async () => {
    const [unit] = ctx.units;
    await monthlyAdministration();
    const res = await pay(unit, 1000000, '2026-11-01');
    expect(res.body.data.payment.creditRemaining).toBe(1000000);
    const nov = await issueMonth('2026-11');
    const novCharge = await Charge.findOne({ runId: nov._id, unitId: unit._id }).lean();
    expect(novCharge).toMatchObject({ paidAmount: 400000, status: 'paid' });
    expect((await paymentOf(res)).creditRemaining).toBe(600000);

    const voided = await post(`/runs/${nov._id}/void`, { reason: 'Se emitió con el valor equivocado' });
    expect(voided.statusCode).toBe(200);
    expect(await Charge.findById(novCharge._id).lean()).toMatchObject({
      status: 'voided', paidAmount: 0, interestPaid: 0, discountApplied: 0,
    });
    const back = await paymentOf(res);
    expect(back.creditRemaining).toBe(1000000);
    expect(back.applied).toHaveLength(0);
    const audit = await AuditLog.findOne({ action: 'VOID_BILLING_RUN', targetId: String(nov._id) }).lean();
    expect(audit.details.creditRestored).toEqual([
      expect.objectContaining({ paymentId: String(res.body.data.payment._id), unitId: String(unit._id), amount: 400000 }),
    ]);

    const again = await issueMonth('2026-11');
    expect(await Charge.findOne({ runId: again._id, unitId: unit._id }).lean()).toMatchObject({ paidAmount: 400000, status: 'paid' });
    expect((await paymentOf(res)).creditRemaining).toBe(600000);
  });

  it('a fine on a unit with credit is paid at once, with no interest, and the unit is not overdue', async () => {
    usury(highUsury);
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: twoPercent } });
    const [unit] = ctx.units;
    const res = await pay(unit, 500000, '2026-11-01');
    const fine = await post('/charges', {
      requestId: nextId(), unitIds: [String(unit._id)], kind: 'fine', conceptName: 'Multa por ruido', amount: 300000, dueDate: '2026-11-05',
    });
    expect(fine.statusCode).toBe(201);
    // The answer already shows it paid
    expect(fine.body.data.charges[0]).toMatchObject({ paidAmount: 300000, status: 'paid' });
    const saved = await Charge.findById(fine.body.data.charges[0]._id).lean();
    expect(saved).toMatchObject({ paidAmount: 300000, interestPaid: 0, status: 'paid' });
    const payment = await paymentOf(res);
    expect(payment.creditRemaining).toBe(200000);
    expect(payment.applied).toEqual([expect.objectContaining({ chargeId: saved._id, capital: 300000, interest: 0, fromCredit: true })]);
    expect(await AuditLog.exists({ action: 'APPLY_UNIT_CREDIT', targetId: String(payment._id) })).toBeTruthy();
    const overdue = await get('/reports/overdue');
    expect(overdue.body.data.unitsOverdue).toBe(0);
    expect((await get('/summary')).body.data.unitsOverdue).toBe(0);

    // A charge paid only by credit can be voided: the credit comes back
    const voided = await post(`/charges/${saved._id}/void`, { reason: 'La multa se anuló en asamblea' });
    expect(voided.statusCode).toBe(200);
    expect(await Charge.findById(saved._id).lean()).toMatchObject({ status: 'voided', paidAmount: 0 });
    const back = await paymentOf(res);
    expect(back.creditRemaining).toBe(500000);
    expect(back.applied).toHaveLength(0);
    const audit = await AuditLog.findOne({ action: 'VOID_CHARGE', targetId: String(saved._id) }).lean();
    expect(audit.details.creditRestored).toEqual([expect.objectContaining({ paymentId: String(payment._id), amount: 300000 })]);
  });

  it('the statement offers «Anular» on a charge paid only by credit, as voiding allows, and not on one paid with money', async () => {
    const [unit, unit2] = ctx.units;
    const res = await pay(unit, 500000, '2026-11-01');
    const fine = await post('/charges', {
      requestId: nextId(), unitIds: [String(unit._id)], kind: 'fine', conceptName: 'Multa por ruido', amount: 300000, dueDate: '2026-11-05',
    });
    const fineId = String(fine.body.data.charges[0]._id);
    const statement = await get(`/units/${unit._id}/statement`);
    expect(statement.body.data.charges.find((c) => c._id === fineId)).toMatchObject({ paid: 300000, status: 'paid', canVoid: true });
    expect((await post(`/charges/${fineId}/void`, { reason: 'Se anuló en asamblea' })).statusCode).toBe(200);
    expect((await paymentOf(res)).creditRemaining).toBe(500000);

    const paidWithMoney = await charge(unit2, { due: '2026-11-10' });
    await pay(unit2, 400000, '2026-11-05');
    const other = await get(`/units/${unit2._id}/statement`);
    expect(other.body.data.charges.find((c) => c._id === String(paidWithMoney._id)).canVoid).toBe(false);
  });

  it('a month with one charge paid with real money is not voided: it names the receipt and changes nothing', async () => {
    const [unit, unit2] = ctx.units;
    await monthlyAdministration();
    const credit = await pay(unit2, 400000, '2026-11-01');
    const nov = await issueMonth('2026-11');
    const real = await pay(unit, 400000, '2026-11-05');
    const receipt = real.body.data.payment.receiptNumber;
    const res = await post(`/runs/${nov._id}/void`, { reason: 'Error' });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(`${PAY_FIRST} (recibo ${receipt})`);
    expect(await Charge.countDocuments({ runId: nov._id, status: 'voided' })).toBe(0);
    expect(await Charge.findOne({ runId: nov._id, unitId: unit2._id }).lean()).toMatchObject({ paidAmount: 400000, status: 'paid' });
    expect((await paymentOf(credit)).creditRemaining).toBe(0);
    const one = await post(`/charges/${(await Charge.findOne({ runId: nov._id, unitId: unit._id }).lean())._id}/void`, { reason: 'Error' });
    expect(one.statusCode).toBe(409);
    expect(one.body.message).toBe(`${PAY_FIRST} (recibo ${receipt})`);
  });

  it('a reversal that reopens January is paid at once by the credit of another payment', async () => {
    const [, unit] = ctx.units;
    const jan = await charge(unit, { due: '2026-10-10' });
    const a = await pay(unit, 400000, '2026-10-05');
    const b = await pay(unit, 500000, '2026-10-06');
    expect(b.body.data.payment.creditRemaining).toBe(500000);
    const reversed = await post(`/payments/${a.body.data.payment._id}/reverse`, { reason: 'Consignación devuelta' });
    expect(reversed.statusCode).toBe(200);
    expect(await reload(jan)).toMatchObject({ paidAmount: 400000, status: 'paid' });
    const paymentB = await paymentOf(b);
    expect(paymentB.creditRemaining).toBe(100000);
    expect(paymentB.applied).toEqual([expect.objectContaining({ chargeId: jan._id, capital: 400000, fromCredit: true })]);
    const audit = await AuditLog.findOne({ action: 'REVERSE_UNIT_PAYMENT', targetId: String(a.body.data.payment._id) }).lean();
    expect(audit.details.creditUsed).toBe(400000);
  });

  it('an opening balance turned into a charge is paid at once by the unit credit', async () => {
    const [unit] = ctx.units;
    const res = await pay(unit, 300000, '2026-11-01');
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: { amount: 250000, dueDate: noon('2026-09-30') }, openingBalanceChargeId: null } });
    await monthlyAdministration('2027-01');
    await draftRun(scope(), '2027-01');
    expect(await Charge.findOne({ unitId: unit._id, origin: 'opening_balance' }).lean()).toMatchObject({ paidAmount: 250000, status: 'paid' });
    expect((await paymentOf(res)).creditRemaining).toBe(50000);
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: null, openingBalanceChargeId: null } });
  });

  it('the preview refuses an inactive unit as registering does', async () => {
    const [unit] = ctx.units;
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { status: 'inactive' } });
    const preview = await post('/payments/preview', { unitId: String(unit._id), amount: 1000, paidAt: '2026-11-20' });
    const register = await pay(unit, 1000, '2026-11-20');
    expect(preview.statusCode).toBe(409);
    expect(preview.body.message).toBe(register.body.message);
  });

  it('the statement refuses a day that does not exist', async () => {
    const [unit] = ctx.units;
    expect((await get(`/units/${unit._id}/statement`, '&from=2026-02-30')).statusCode).toBe(400);
    expect((await get(`/units/${unit._id}/statement`, '&from=2026-02-28')).statusCode).toBe(200);
  });
});
