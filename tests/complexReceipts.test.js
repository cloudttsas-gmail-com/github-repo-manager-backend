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
import Charge from '../src/models/Charge.js';
import UnitPayment from '../src/models/UnitPayment.js';
import UsuryRate from '../src/models/UsuryRate.js';
import AuditLog from '../src/models/AuditLog.js';
import Counter from '../src/models/Counter.js';
import IdempotencyKey from '../src/models/IdempotencyKey.js';
import UserCompany from '../src/models/UserCompany.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { paymentReceipt } from '../src/services/complex/unitStatement.service.js';
import { pesosText, longDate } from '../src/utils/unitReceipt.js';
import { bogotaYmd } from '../src/utils/dates.js';

/** Reads a binary response (a PDF) into a Buffer. */
const binary = (res, done) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

describe('Complex receipts and account statement', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];
  let requestCount = 0;

  const makeMember = async (tenant, company, key, role) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@crec.test`, passwordHash: 'Password123!', fullName: `Member ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role });
    if (role !== 'tenant_admin') await UserCompany.create({ userId: user._id, companyId: company._id, tenantId: tenant._id, role });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role })}` };
  };
  const q = (company = ctx.company) => `companyId=${company._id}`;
  const post = (path, body, as = ctx.admin) => request(app).post(`/api/complex${path}?${q()}`).set(as).send(body);
  const get = (path, query = '', as = ctx.admin, company = ctx.company) => request(app).get(`/api/complex${path}?${q(company)}${query}`).set(as);
  const getPdf = (path, query = '', as = ctx.admin) => get(path, query, as).buffer(true).parse(binary);
  const base = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id });
  const scope = () => ({ ...base(), accountId: ctx.accountId });
  const noon = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
  const nextId = () => `rreq-${stamp}-${(requestCount += 1)}`;
  const pay = (unit, amount, paidAt, extra = {}) => post('/payments', {
    requestId: nextId(), unitId: String(unit._id), amount, paidAt, method: 'transfer', ...extra,
  });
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
  const twoPercent = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };
  const usury = () => jest.spyOn(UsuryRate, 'find').mockReturnValue({
    select: () => ({ lean: async () => [{ validFrom: noon('2020-01-01'), validTo: noon('2030-12-31'), usuryEA: 40 }] }),
  });

  beforeAll(async () => {
    await request(app).get('/api/health');
    await Promise.all([Charge.init(), UnitPayment.init(), IdempotencyKey.init(), UnitResident.init(), Counter.init()]);
    ctx.tenant = await Tenant.create({ name: `Conjunto Recibos ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Conjunto Otro ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id, other._id);
    // Neither has logo nor NIT
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Recibos ${stamp}`, slug: `crec-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Otro ${stamp}`, slug: `crec-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    const account = await UserAccount.create({ email: `admin.${stamp}@crec.test`, passwordHash: 'Password123!', fullName: 'Admin' });
    accountIds.push(account._id);
    const adminUser = await User.create({ accountId: account._id, tenantId: ctx.tenant._id, role: 'tenant_admin' });
    ctx.accountId = account._id;
    ctx.admin = { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: adminUser._id, tenantId: ctx.tenant._id, role: 'tenant_admin' })}` };
    ctx.viewer = await makeMember(ctx.tenant, ctx.company, 'viewer', 'contador');
    ctx.otherAdmin = await makeMember(other, ctx.otherCompany, 'other', 'tenant_admin');
    ctx.units = [];
    for (let n = 1; n <= 3; n += 1) {
      const unit = await PropertyUnit.create({ ...base(), block: 'C', number: String(300 + n), coefficient: 10 });
      ctx.units.push(unit);
      const person = await Client.create({ ...base(), name: `Propietario ${unit.number}`, idNumber: `900${n}` });
      await UnitResident.create({ ...base(), unitId: unit._id, clientId: person._id, role: 'owner', from: '2026-01-01', isBillingContact: true });
    }
  });

  afterAll(async () => {
    for (const Model of [UnitPayment, Charge, UnitResident, Client, PropertyUnit, AuditLog, User, UserCompany]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await Counter.deleteMany({ companyId: { $in: companyIds } });
    await IdempotencyKey.deleteMany({ key: new RegExp(`rreq-${stamp}-`) });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const Model of [UnitPayment, Charge, AuditLog]) await Model.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.updateMany({ tenantId: { $in: tenantIds } }, { $set: { openingBalance: null, openingBalanceChargeId: null } });
    await Company.updateOne({ _id: ctx.company._id }, { $unset: { interestPolicy: 1 } });
  });

  it('formats money and dates in Spanish', () => {
    expect(pesosText(1234567)).toBe('$ 1.234.567');
    expect(pesosText(0)).toBe('$ 0');
    expect(pesosText(-5000)).toBe('-$ 5.000');
    expect(longDate('2027-01-10')).toBe('10 de enero de 2027');
  });

  it('never repeats a receipt number when payments arrive at the same time', async () => {
    const [a, b, c] = ctx.units;
    await Promise.all([a, b, c].map((u) => charge(u, { due: '2026-11-10' })));
    const results = await Promise.all([pay(a, 100000, '2026-11-05'), pay(b, 100000, '2026-11-05'), pay(c, 100000, '2026-11-05'), pay(a, 50000, '2026-11-05')]);
    results.forEach((res) => expect(res.statusCode).toBe(201));
    const numbers = results.map((res) => res.body.data.payment.receiptNumber);
    numbers.forEach((n) => expect(n).toMatch(/^\d+$/));
    expect(new Set(numbers).size).toBe(4);
    const sorted = numbers.map(Number).sort((x, y) => x - y);
    expect(sorted[3] - sorted[0]).toBe(3);
  });

  it('keeps the number of a reversed payment and prints it as voided', async () => {
    const [unit] = ctx.units;
    await charge(unit, { due: '2026-11-10' });
    const first = await pay(unit, 100000, '2026-11-05');
    const number = Number(first.body.data.payment.receiptNumber);
    const reversed = await post(`/payments/${first.body.data.payment._id}/reverse`, { reason: 'Consignación devuelta' });
    expect(reversed.statusCode).toBe(200);
    expect(reversed.body.data.receiptNumber).toBe(String(number));
    const second = await pay(unit, 100000, '2026-11-06');
    expect(Number(second.body.data.payment.receiptNumber)).toBe(number + 1);

    const data = await get(`/payments/${first.body.data.payment._id}/receipt`, '&format=json');
    expect(data.statusCode).toBe(200);
    expect(data.body.data).toMatchObject({ receiptNumber: String(number), voided: true, status: 'reversed' });
    const pdf = await getPdf(`/payments/${first.body.data.payment._id}/receipt`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('the lines of a receipt plus its credit add up to the amount paid', async () => {
    usury();
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: twoPercent } });
    const [unit] = ctx.units;
    await charge(unit, { due: '2026-10-10' });
    await charge(unit, {
      due: '2026-11-15', conceptName: 'Administración', discount: { amount: 40000, until: noon('2026-11-10'), requiresNoDebt: false },
    });
    const res = await pay(unit, 1000000, '2026-11-09', { method: 'consignment', bank: 'Banco Uno', reference: 'ABC123' });
    expect(res.statusCode).toBe(201);

    const receipt = await paymentReceipt(scope(), res.body.data.payment._id);
    const total = receipt.lines.reduce((sum, l) => sum + l.total, 0);
    expect(receipt.linesTotal).toBe(total);
    expect(total + receipt.credit).toBe(1000000);
    expect(receipt.lines.some((l) => l.interest === 8000)).toBe(true);
    expect(receipt.lines.some((l) => l.discount === 40000)).toBe(true);
    expect(receipt.credit).toBe(1000000 - 408000 - 360000);
    expect(receipt).toMatchObject({
      methodLabel: 'Consignación', unitLabel: 'C-301', unitName: 'C 301', person: { name: 'Propietario 301', idNumber: '9001' }, voided: false, amount: 1000000,
    });
    expect(receipt.issuer).toMatchObject({ nit: '' });
    expect(receipt.issuer.logo).toBeUndefined();

    // Without logo nor NIT the PDF is made all the same
    const pdf = await getPdf(`/payments/${res.body.data.payment._id}/receipt`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.body.length).toBeGreaterThan(1000);
  });

  it('a receipt or a statement of another complex is a 404', async () => {
    const [unit] = ctx.units;
    await charge(unit, { due: '2026-11-10' });
    const res = await pay(unit, 100000, '2026-11-05');
    const foreign = await get(`/payments/${res.body.data.payment._id}/receipt`, '', ctx.otherAdmin, ctx.otherCompany);
    expect(foreign.statusCode).toBe(404);
    const statement = await get(`/units/${unit._id}/statement`, '', ctx.otherAdmin, ctx.otherCompany);
    expect(statement.statusCode).toBe(404);
    expect((await get('/payments/not-an-id/receipt')).statusCode).toBe(404);
  });

  it('the statement adds up to the balance of the unit, with overdue and credit', async () => {
    usury();
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: twoPercent } });
    const [, unit] = ctx.units;
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: { amount: 150000, dueDate: noon('2026-06-30') } } });
    const sep = await charge(unit, { due: '2026-09-10' });
    const oct = await charge(unit, { due: '2026-10-10' });
    const fine = await charge(unit, { due: '2026-10-20', conceptName: 'Multa por ruido', kind: 'fine' });
    const voided = await charge(unit, { due: '2026-10-25', conceptName: 'Cuota extraordinaria', kind: 'extraordinary' });
    await post(`/charges/${voided._id}/void`, { reason: 'Cobrada por error' });
    const future = await charge(unit, { due: '2099-01-10', period: '2099-01' });
    // Registering a payment turns the opening balance into a charge; leave one pending by adding it after
    const paid = await pay(unit, 300000, '2026-11-05');
    expect(paid.statusCode).toBe(201);
    await PropertyUnit.updateOne({ _id: ctx.units[2]._id }, { $set: { openingBalance: { amount: 70000, dueDate: noon('2026-06-30') } } });

    const detail = await get(`/units/${unit._id}`);
    expect(detail.statusCode).toBe(200);
    const { balance, overdue, credit } = detail.body.data;
    expect(credit).toBe(0);
    expect(overdue).toBeGreaterThan(0);

    const res = await get(`/units/${unit._id}/statement`);
    expect(res.statusCode).toBe(200);
    const s = res.body.data;
    // The PDF names the unit as the screens do
    expect(s.unitName).toBe(s.unitLabel.replace('-', ' '));
    expect(s.totals.balance).toBe(balance);
    expect(s.current).toMatchObject({ balance, overdue, credit });
    const rows = s.movements;
    expect(rows[rows.length - 1].balance).toBe(balance);
    // Overdue: the capital due before today plus the interest owed today
    const today = bogotaYmd();
    const overdueCapital = s.charges.filter((c) => c.status !== 'voided' && c.dueDate < today).reduce((sum, c) => sum + c.owed, 0);
    const interest = s.charges.reduce((sum, c) => sum + c.interestOwed, 0);
    expect(overdue).toBe(overdueCapital + interest);
    expect(s.current.interestOwed).toBe(interest);

    const byId = new Map(s.charges.map((c) => [c._id, c]));
    expect(byId.get(String(voided._id))).toMatchObject({ status: 'voided', canVoid: false, voidReason: 'Cobrada por error' });
    expect(byId.get(String(fine._id))).toMatchObject({ conceptName: 'Multa por ruido', canVoid: true, paid: 0 });
    expect(byId.get(String(future._id))).toMatchObject({ canVoid: true, interestOwed: 0 });
    expect(byId.get(String(sep._id)).canVoid).toBe(false);
    expect(s.charges.find((c) => c.origin === 'opening_balance')).toMatchObject({ amount: 150000 });
    expect(s.payments).toEqual([expect.objectContaining({ receiptNumber: paid.body.data.payment.receiptNumber, amount: 300000 })]);
    expect(s.payments[0].applied.length).toBeGreaterThan(0);
    expect(byId.get(String(oct._id))).toBeDefined();

    // The unit with an opening balance not charged yet: it counts too
    const pending = await get(`/units/${ctx.units[2]._id}/statement`);
    const pendingDetail = await get(`/units/${ctx.units[2]._id}`);
    expect(pending.body.data.totals.balance).toBe(70000);
    expect(pendingDetail.body.data.balance).toBe(70000);
    expect(pending.body.data.charges[0]).toMatchObject({ _id: null, pendingOpeningBalance: true, canVoid: false });

    // A range starts from the balance brought forward
    const ranged = await get(`/units/${unit._id}/statement`, '&from=2026-10-01&to=2026-10-31');
    expect(ranged.statusCode).toBe(200);
    const r = ranged.body.data;
    expect(r.openingBalance).toBe(150000 + 400000);
    expect(r.movements.every((m) => m.date >= '2026-10-01' && m.date <= '2026-10-31')).toBe(true);
    expect(r.totals.balance).toBe(r.openingBalance + r.totals.charged - r.totals.credited);
    expect((await get(`/units/${unit._id}/statement`, '&from=2026-11-01&to=2026-10-01')).statusCode).toBe(400);

    const pdf = await getPdf(`/units/${unit._id}/statement`, '&format=pdf');
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('shows the credit of a unit in its detail, the list and the statement; a viewer can read them', async () => {
    const [unit] = ctx.units;
    await charge(unit, { due: '2026-11-10' });
    const res = await pay(unit, 450000, '2026-11-05');
    expect(res.body.data.payment.creditRemaining).toBe(50000);
    const detail = await get(`/units/${unit._id}`, '', ctx.viewer);
    expect(detail.body.data).toMatchObject({ balance: 0, credit: 50000 });
    const list = await get('/units', '', ctx.viewer);
    expect(list.body.data.find((u) => u._id === String(unit._id))).toMatchObject({ balance: 0, credit: 50000 });
    const statement = await get(`/units/${unit._id}/statement`, '', ctx.viewer);
    expect(statement.statusCode).toBe(200);
    expect(statement.body.data.current.credit).toBe(50000);
    expect((await get(`/payments/${res.body.data.payment._id}/receipt`, '&format=json', ctx.viewer)).statusCode).toBe(200);
  });

  it('a payment without a number reads as such and the receipt never writes', async () => {
    const [unit] = ctx.units;
    const legacy = await UnitPayment.create({
      ...base(), unitId: unit._id, amount: 20000, paidAt: noon('2026-11-01'), creditRemaining: 20000,
    });
    const receipt = await paymentReceipt(scope(), legacy._id);
    expect(receipt.receiptNumber).toBeNull();
    expect(receipt.credit).toBe(20000);
    const pdf = await getPdf(`/payments/${legacy._id}/receipt`);
    expect(pdf.statusCode).toBe(200);
    expect((await UnitPayment.findById(legacy._id).lean()).receiptNumber).toBeNull();
  });

  it('warns when usury rates are missing, in the detail and the statement', async () => {
    jest.spyOn(UsuryRate, 'find').mockReturnValue({ select: () => ({ lean: async () => [] }) });
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: { late: { enabled: true, rateMode: 'maxLegal', startsOn: 'dueDate' } } } });
    const [unit] = ctx.units;
    await charge(unit, { due: '2026-10-10' });
    const detail = await get(`/units/${unit._id}`);
    expect(detail.body.data).toMatchObject({ missingUsury: true });
    const statement = await get(`/units/${unit._id}/statement`);
    expect(statement.body.data.current).toMatchObject({ missingUsury: true, interestOwed: 0 });
    const pdf = await getPdf(`/units/${unit._id}/statement`, '&format=pdf');
    expect(pdf.statusCode).toBe(200);

    await Company.updateOne({ _id: ctx.company._id }, { $unset: { interestPolicy: 1 } });
    expect((await get(`/units/${unit._id}`)).body.data).toMatchObject({ missingUsury: false, staleUsury: false });
  });
});
