import {
  describe, it, expect, beforeAll, afterAll, afterEach, jest,
} from '@jest/globals';
import request from 'supertest';
import XLSX from 'xlsx';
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
import { getBusinessSummary, agingBucketOf } from '../src/services/complex/complexReports.service.js';
import { bogotaYmd, longDate } from '../src/utils/dates.js';

const binary = (res, done) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

/** A Bogotá day `days` away from `ymd`. */
const shift = (ymd, days) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('Complex summary and reports', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];
  let requestCount = 0;
  const today = bogotaYmd();
  const month = today.slice(0, 7);

  const makeMember = async (tenant, company, key, role) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@crep.test`, passwordHash: 'Password123!', fullName: `Member ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role });
    if (role !== 'tenant_admin') await UserCompany.create({ userId: user._id, companyId: company._id, tenantId: tenant._id, role });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role })}` };
  };
  const q = (company = ctx.company) => `companyId=${company._id}`;
  const post = (path, body, as = ctx.admin) => request(app).post(`/api/complex${path}?${q()}`).set(as).send(body);
  const get = (path, query = '', as = ctx.admin, company = ctx.company) => request(app).get(`/api/complex${path}?${q(company)}${query}`).set(as);
  const getXlsx = (path, query = '', as = ctx.admin) => get(path, `${query}&format=xlsx`, as).buffer(true).parse(binary);
  const base = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id });
  const noon = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
  const nextId = () => `repreq-${stamp}-${(requestCount += 1)}`;
  const pay = (unit, amount, paidAt = today, extra = {}) => post('/payments', {
    requestId: nextId(), unitId: String(unit._id), amount, paidAt, method: 'transfer', ...extra,
  });
  const charge = (unit, fields = {}) => Charge.create({
    ...base(),
    unitId: unit._id,
    conceptName: 'Administración',
    kind: 'ordinary',
    period: (fields.due || today).slice(0, 7),
    amount: 400000,
    dueDate: noon(fields.due || today),
    origin: 'run',
    ...fields,
  });
  const sheetRows = (buffer) => {
    const book = XLSX.read(buffer, { type: 'buffer' });
    return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
  };
  const twoPercent = { late: { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' } };
  const usury = () => jest.spyOn(UsuryRate, 'find').mockReturnValue({
    select: () => ({ lean: async () => [{ validFrom: noon('2020-01-01'), validTo: noon('2030-12-31'), usuryEA: 40 }] }),
  });

  beforeAll(async () => {
    await request(app).get('/api/health');
    await Promise.all([Charge.init(), UnitPayment.init(), IdempotencyKey.init(), UnitResident.init(), Counter.init()]);
    ctx.tenant = await Tenant.create({ name: `Conjunto Informes ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Conjunto Otro ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Informes ${stamp}`, slug: `crep-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Otro ${stamp}`, slug: `crep-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    const account = await UserAccount.create({ email: `admin.${stamp}@crep.test`, passwordHash: 'Password123!', fullName: 'Admin' });
    accountIds.push(account._id);
    const adminUser = await User.create({ accountId: account._id, tenantId: ctx.tenant._id, role: 'tenant_admin' });
    ctx.accountId = account._id;
    ctx.admin = { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: adminUser._id, tenantId: ctx.tenant._id, role: 'tenant_admin' })}` };
    ctx.contador = await makeMember(ctx.tenant, ctx.company, 'contador', 'contador');
    ctx.otherAdmin = await makeMember(other, ctx.otherCompany, 'other', 'tenant_admin');
    ctx.units = [];
    for (let n = 1; n <= 5; n += 1) {
      const unit = await PropertyUnit.create({ ...base(), block: 'B', number: String(100 + n), coefficient: 10 });
      ctx.units.push(unit);
      const person = await Client.create({ ...base(), name: `Propietaria ${unit.number}`, idNumber: `800${n}` });
      await UnitResident.create({ ...base(), unitId: unit._id, clientId: person._id, role: 'owner', from: '2026-01-01', isBillingContact: true });
    }
    ctx.otherUnit = await PropertyUnit.create({ tenantId: other._id, companyId: ctx.otherCompany._id, block: 'Z', number: '9' });
  });

  afterAll(async () => {
    for (const Model of [UnitPayment, Charge, UnitResident, Client, PropertyUnit, AuditLog, User, UserCompany]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await Counter.deleteMany({ companyId: { $in: companyIds } });
    await IdempotencyKey.deleteMany({ key: new RegExp(`repreq-${stamp}-`) });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const Model of [UnitPayment, Charge, AuditLog]) await Model.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.updateOne({ _id: ctx.company._id }, { $unset: { interestPolicy: 1 } });
  });

  it('puts each overdue day count in its aging bucket', () => {
    expect(agingBucketOf(1)).toBe('days1to30');
    expect(agingBucketOf(30)).toBe('days1to30');
    expect(agingBucketOf(31)).toBe('days31to60');
    expect(agingBucketOf(60)).toBe('days31to60');
    expect(agingBucketOf(61)).toBe('days61to90');
    expect(agingBucketOf(90)).toBe('days61to90');
    expect(agingBucketOf(91)).toBe('over90');
  });

  /**
   * One month issued for five units: A pays in full, B pays part (and owed an older month), C pays
   * ahead with its early payment discount and leaves credit, D's payment is reversed (and it owed a
   * month from long ago), E's charge is voided. A also has a charge not due yet.
   */
  const scenario = async () => {
    const [a, b, c, d, e] = ctx.units;
    await charge(b, { due: shift(today, -45), amount: 300000 });
    await charge(d, { due: shift(today, -100), amount: 200000 });
    await Promise.all([a, b, d].map((u) => charge(u, { due: shift(today, -5), period: month })));
    await charge(c, {
      due: shift(today, 10), period: month, discount: { amount: 40000, until: noon(shift(today, 5)), requiresNoDebt: true },
    });
    await charge(e, {
      due: shift(today, -5), period: month, status: 'voided', voidReason: 'Error', voidedAt: new Date(),
    });
    expect((await pay(a, 400000)).statusCode).toBe(201);
    expect((await pay(b, 150000)).statusCode).toBe(201);
    expect((await pay(c, 500000)).statusCode).toBe(201);
    const reversed = await pay(d, 100000);
    expect(reversed.statusCode).toBe(201);
    expect((await post(`/payments/${reversed.body.data.payment._id}/reverse`, { reason: 'Consignación devuelta' })).statusCode).toBe(200);
    await charge(a, {
      due: shift(today, 10), period: month, conceptName: 'Parqueadero', amount: 50000, origin: 'manual',
    });
    return {
      a, b, c, d, e,
    };
  };

  it('the summary, the aging, the collections and the statements agree', async () => {
    const { c } = await scenario();
    expect(await Charge.findOne({ unitId: c._id }).lean()).toMatchObject({ discountApplied: 40000, paidAmount: 360000, status: 'paid' });

    const summary = await get('/summary');
    expect(summary.statusCode).toBe(200);
    expect(summary.body.data).toMatchObject({
      month,
      asOf: today,
      // 400.000 + 150.000 + 500.000; the reversed 100.000 and the 40.000 discount are not collected
      collectedThisMonth: 1050000,
      // Four months of 400.000 and the parking lot; the voided one and older months are not
      issuedThisMonth: 1650000,
      // B: 150.000 + 400.000; D: 200.000 + 400.000. No interest: the policy is off
      overdue: 1150000,
      // A's parking lot, not due yet
      pending: 50000,
      balance: 1200000,
      interestOwed: 0,
      unitsOverdue: 2,
      credit: 140000,
    });

    // The same figures as each unit's detail and statement
    const details = await Promise.all(ctx.units.map((u) => get(`/units/${u._id}`)));
    const statements = await Promise.all(ctx.units.map((u) => get(`/units/${u._id}/statement`)));
    const sum = (list, pick) => list.reduce((total, res) => total + pick(res.body.data), 0);
    expect(sum(details, (u) => u.balance)).toBe(summary.body.data.balance);
    expect(sum(details, (u) => u.overdue)).toBe(summary.body.data.overdue);
    expect(sum(details, (u) => u.credit)).toBe(summary.body.data.credit);
    expect(sum(statements, (s) => s.totals.balance)).toBe(summary.body.data.balance);
    expect(details.filter((res) => res.body.data.overdue > 0)).toHaveLength(summary.body.data.unitsOverdue);

    const aging = await get('/reports/overdue');
    expect(aging.statusCode).toBe(200);
    expect(aging.body.data.totals).toEqual({
      days1to30: 800000, days31to60: 150000, days61to90: 0, over90: 200000, total: 1150000,
    });
    expect(aging.body.data.rows.map((r) => r.unitLabel)).toEqual(['B-102', 'B-104']);
    expect(aging.body.data.rows[1]).toMatchObject({ contactName: 'Propietaria 104', over90: 200000, total: 600000 });
    expect(aging.body.data.totals.total).toBe(summary.body.data.overdue);

    const collections = await get('/reports/collections', `&from=${month}-01&to=${today}`);
    expect(collections.statusCode).toBe(200);
    const { rows, totals } = collections.body.data;
    expect(rows).toHaveLength(3);
    expect(totals.amount).toBe(summary.body.data.collectedThisMonth);
    rows.forEach((r) => expect(r.capital + r.interest + r.credit).toBe(r.amount));
    expect(rows.find((r) => r.unitLabel === 'B-103')).toMatchObject({
      amount: 500000, capital: 360000, interest: 0, credit: 140000, personName: 'Propietaria 103', methodLabel: 'Transferencia', paidAt: today,
    });
    rows.forEach((r) => expect(r.receiptNumber).toMatch(/^\d+$/));
    expect(totals).toMatchObject({
      count: 3, amount: 1050000, capital: 910000, interest: 0, credit: 140000,
    });
  });

  it('counts late interest in the overdue figures the same way as the unit', async () => {
    usury();
    await Company.updateOne({ _id: ctx.company._id }, { $set: { interestPolicy: twoPercent } });
    const [a] = ctx.units;
    await charge(a, { due: shift(today, -40) });
    const summary = await get('/summary');
    const detail = await get(`/units/${a._id}`);
    expect(summary.body.data.interestOwed).toBeGreaterThan(0);
    expect(summary.body.data.overdue).toBe(400000 + summary.body.data.interestOwed);
    expect(summary.body.data.overdue).toBe(detail.body.data.overdue);
    const aging = await get('/reports/overdue');
    expect(aging.body.data.totals.total).toBe(summary.body.data.overdue);
    expect(aging.body.data.totals.days31to60).toBe(summary.body.data.overdue);
  });

  it('takes the month from `now` and counts a payment of the last month only there', async () => {
    const [a] = ctx.units;
    const lastMonthDay = shift(`${month}-01`, -1);
    await charge(a, { due: shift(lastMonthDay, -2) });
    expect((await pay(a, 100000, lastMonthDay)).statusCode).toBe(201);
    const scope = { ...base(), accountId: ctx.accountId };
    expect((await getBusinessSummary(scope)).collectedThisMonth).toBe(0);
    const then = await getBusinessSummary(scope, noon(lastMonthDay));
    expect(then).toMatchObject({ month: lastMonthDay.slice(0, 7), collectedThisMonth: 100000, issuedThisMonth: 400000 });
  });

  it('the contador sees and downloads them; numbers are numbers', async () => {
    await scenario();
    expect((await get('/summary', '', ctx.contador)).statusCode).toBe(200);
    const aging = await getXlsx('/reports/overdue', '', ctx.contador);
    expect(aging.statusCode).toBe(200);
    expect(aging.headers['content-type']).toMatch(/spreadsheetml/);
    expect(aging.headers['content-disposition']).toMatch(/filename="cartera_vencida_por_edades_\d{4}_\d{2}_\d{2}\.xlsx"/);
    const agingRows = sheetRows(aging.body);
    expect(agingRows[0]).toEqual([`Cartera vencida por edades al ${longDate(today)}`]);
    const header = agingRows.findIndex((r) => r[0] === 'Apartamento');
    expect(agingRows[header]).toEqual(['Apartamento', 'Contacto de cobro', '1 a 30 días', '31 a 60 días', '61 a 90 días', 'Más de 90 días', 'Total vencido']);
    expect(agingRows[header + 1]).toEqual(['B 102', 'Propietaria 102', 400000, 150000, 0, 0, 550000]);
    expect(agingRows[agingRows.length - 1]).toEqual(['Total', '', 800000, 150000, 0, 200000, 1150000]);

    const collections = await getXlsx('/reports/collections', `&from=${month}-01&to=${today}`, ctx.contador);
    expect(collections.statusCode).toBe(200);
    expect(collections.headers['content-disposition']).toMatch(/filename="recaudo_\d{4}_\d{2}_\d{2}_a_\d{4}_\d{2}_\d{2}\.xlsx"/);
    const payRows = sheetRows(collections.body);
    expect(payRows[0]).toEqual([`Recaudo del ${longDate(`${month}-01`)} al ${longDate(today)}`]);
    const head = payRows.findIndex((r) => r[0] === 'Recibo');
    expect(payRows[head]).toEqual(['Recibo', 'Fecha de pago', 'Apartamento', 'Persona', 'Forma de pago', 'Valor', 'Cargos', 'Mora', 'Saldo a favor']);
    const body = payRows.slice(head + 1, -1);
    expect(body).toHaveLength(3);
    body.forEach((r) => r.slice(5).forEach((cell) => expect(typeof cell).toBe('number')));
    expect(payRows[payRows.length - 1]).toEqual(['Total', '', '', '', '', 1050000, 910000, 0, 140000]);
  });

  it('checks the dates of the collections report and keeps to the complex', async () => {
    expect((await get('/reports/collections', '&from=2026-13-01')).statusCode).toBe(400);
    expect((await get('/reports/collections', '&from=2026-12-10&to=2026-12-01')).statusCode).toBe(400);
    const empty = await get('/reports/collections');
    expect(empty.statusCode).toBe(200);
    expect(empty.body.data).toMatchObject({ from: `${month}-01`, to: today, rows: [] });

    await scenario();
    const foreign = await get('/summary', '', ctx.otherAdmin, ctx.otherCompany);
    expect(foreign.statusCode).toBe(200);
    expect(foreign.body.data).toMatchObject({
      collectedThisMonth: 0, issuedThisMonth: 0, overdue: 0, balance: 0, unitsOverdue: 0, credit: 0,
    });
    expect((await get('/reports/overdue', '', ctx.otherAdmin, ctx.otherCompany)).body.data.rows).toEqual([]);
  });
});
