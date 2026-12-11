import request from 'supertest';
import app from '../src/app.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Tenant from '../src/models/Tenant.js';
import UsuryRate from '../src/models/UsuryRate.js';
import AuditLog from '../src/models/AuditLog.js';
import { parseBusinessDate } from '../src/utils/dates.js';
import {
  INTEREST_DEFAULTS, resolveInterestPolicy, validateInterestPolicy, flatOnQuotaEA,
} from '../src/services/interestPolicy.service.js';

// Configuración › Intereses: what each agency and project charges (phase 1 only stores it)
const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@interest.test`;
const USURY = 29.27;

describe('Interest policy (rules)', () => {
  it('resolves field by field: project, then agency, then Operix defaults', () => {
    expect(resolveInterestPolicy(undefined, undefined)).toEqual(INTEREST_DEFAULTS);
    const agency = { late: { enabled: true, graceDays: 30 } };
    expect(resolveInterestPolicy(agency, {}).late).toMatchObject({ enabled: true, graceDays: 30, rateMode: 'maxLegal' });
    expect(resolveInterestPolicy(agency, { late: { graceDays: 5 } }).late.graceDays).toBe(5);
    expect(resolveInterestPolicy(agency, { late: { graceDays: 5 } }).late.enabled).toBe(true);
  });

  it('null in a project field goes back to the agency value', () => {
    const { policy } = validateInterestPolicy({ late: { graceDays: null } }, { stored: { late: { graceDays: 5 } }, base: { late: { graceDays: 30 } }, usuryEA: USURY });
    expect(policy.late?.graceDays).toBeUndefined();
    expect(resolveInterestPolicy({ late: { graceDays: 30 } }, policy).late.graceDays).toBe(30);
  });

  it('never above the usury rate, and warns near it', () => {
    const check = (late) => validateInterestPolicy({ late }, { usuryEA: USURY });
    expect(() => check({ rateMode: 'fixed', rateEA: 30 })).toThrow(/usura/);
    expect(() => check({ rateMode: 'fixed' })).toThrow(/tasa/);
    expect(check({ rateMode: 'fixed', rateEA: 28.5 }).warnings).toHaveLength(1);
    expect(check({ rateMode: 'fixed', rateEA: USURY }).warnings).toHaveLength(1);
    expect(check({ rateMode: 'fixed', rateEA: 20 }).warnings).toHaveLength(0);
    expect(() => check({ graceDays: 400 })).toThrow(/gracia/);
    expect(() => check({ graceDays: 2.5 })).toThrow(/gracia/);
    expect(() => check({ rateMode: 'other' })).toThrow();
    expect(() => validateInterestPolicy({ late: { rateMode: 'fixed', rateEA: 20 } }, { usuryEA: null })).toThrow(/usura/);
  });

  it('checks financing and the default clause', () => {
    const check = (input) => validateInterestPolicy(input, { usuryEA: USURY });
    expect(() => check({ financing: { method: 'french' } })).toThrow(/tasa/);
    expect(() => check({ financing: { method: 'german', rateEA: 35 } })).toThrow(/usura/);
    expect(check({ financing: { method: 'french', rateEA: 19.56 } }).policy.financing).toMatchObject({ method: 'french', rateEA: 19.56 });
    expect(() => check({ financing: { method: 'flatOnQuota', ratePerQuota: 0 } })).toThrow();
    expect(() => check({ financing: { method: 'flatOnQuota', ratePerQuota: 30 } })).toThrow(/usura/);
    expect(check({ financing: { method: 'flatOnQuota', ratePerQuota: 10 } }).policy.financing.ratePerQuota).toBe(10);
    expect(() => check({ default: { afterDays: 0 } })).toThrow();
    expect(() => check({ default: { penaltyText: 'x'.repeat(301) } })).toThrow();
    expect(check({ default: { afterDays: 60, penaltyText: ' 20 % del precio ' } }).policy.default).toEqual({ afterDays: 60, penaltyText: '20 % del precio' });
  });

  it('rejects keys that are not fields, including prototype keys', () => {
    const check = (input) => validateInterestPolicy(input, { usuryEA: USURY });
    expect(() => check(JSON.parse('{"__proto__":{"hasOwnProperty":null}}'))).toThrow(/No se reconoce/);
    expect(() => check({ late: JSON.parse('{"__proto__":{"x":1}}') })).toThrow(/No se reconoce/);
    expect(() => check({ late: { constructor: 5 } })).toThrow(/No se reconoce/);
    expect(() => check({ constructor: { a: 1 } })).toThrow(/No se reconoce/);
    expect(typeof Object.prototype.hasOwnProperty).toBe('function');
  });

  it('each project chooses how arrears are settled: monthly rate, day basis, holidays and start', () => {
    const check = (late, usuryEA = USURY) => validateInterestPolicy({ late }, { usuryEA });
    expect(INTEREST_DEFAULTS.late).toMatchObject({ dayBasis: 'actual365', shiftNonBusinessDue: true, startsOn: 'dueDate', rateMonthly: null });

    // Marbella: 2 % monthly, rate ÷ 30 per calendar day, from the due date even on a Sunday
    const marbella = { enabled: true, rateMode: 'fixedMonthly', rateMonthly: 2, dayBasis: 'monthly30', shiftNonBusinessDue: false, startsOn: 'dueDate' };
    const { policy, effective, warnings } = check(marbella);
    expect(policy.late).toEqual(marbella);
    expect(effective.late).toMatchObject({ ...marbella, graceDays: 0, graceMode: 'fromDueDate' });
    expect(warnings).toHaveLength(0);

    // 2 % monthly is 26.82 % E.A.: over a 26 % usury, near a 27.5 % one
    expect(() => check({ rateMode: 'fixedMonthly', rateMonthly: 2 }, 26)).toThrow(/26,82 % E.A.*usura/);
    expect(check({ rateMode: 'fixedMonthly', rateMonthly: 2 }, 27.5).warnings).toHaveLength(1);
    expect(() => check({ rateMode: 'fixedMonthly' })).toThrow(/tasa mensual/);
    expect(() => check({ rateMode: 'fixedMonthly', rateMonthly: 0 })).toThrow(/mensual/);
    expect(() => check({ rateMode: 'fixedMonthly', rateMonthly: 2 }, null)).toThrow(/usura/);
    // A monthly rate stored without that mode is not checked against usury
    expect(check({ rateMonthly: 5 }).policy.late.rateMonthly).toBe(5);

    expect(() => check({ dayBasis: 'days360' })).toThrow(/días/);
    expect(() => check({ shiftNonBusinessDue: 'no' })).toThrow(/festivo/);
    expect(check({ startsOn: '2026-12-15' }).policy.late.startsOn).toBe('2026-12-15');
    expect(() => check({ startsOn: '2026-02-30' })).toThrow(/fecha/);
    expect(() => check({ startsOn: 'ayer' })).toThrow(/fecha/);
  });

  it('turning arrears on counts them from that day unless a start is chosen', () => {
    const today = '2026-12-11';
    const on = validateInterestPolicy({ late: { enabled: true } }, { usuryEA: USURY, today });
    expect(on.policy.late.startsOn).toBe(today);
    const chosen = validateInterestPolicy({ late: { enabled: true, startsOn: 'dueDate' } }, { usuryEA: USURY, today });
    expect(chosen.policy.late.startsOn).toBe('dueDate');
    // Already on (by the agency): the project does not get a new start
    const inherited = validateInterestPolicy({ late: { graceDays: 5 } }, { base: { late: { enabled: true, startsOn: '2026-11-01' } }, usuryEA: USURY, today });
    expect(inherited.policy.late.startsOn).toBeUndefined();
  });

  it('a 10 % charge on each quota is about 19.5 % E.A.', () => {
    const ea = flatOnQuotaEA(10);
    expect(ea).toBeGreaterThan(19.3);
    expect(ea).toBeLessThan(19.6);
  });
});

describe('Interest policy (API)', () => {
  let owner;
  let gerente;
  let auxiliar;
  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const put = (who, body) => request(app).put(`/api/interest/policy?companyId=${owner.companyId}`).set(auth(who.token)).send(body);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner interest', email: email('owner'), password, confirmPassword: password,
      tenantName: `Tenant interest ${stamp}`, companyName: `Company interest ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    const member = async (role) => {
      await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`).set(auth(owner.token))
        .send({ password, companyIds: [owner.companyId], fullName: `Member ${role}`, email: email(role), role });
      const login = await request(app).post('/api/auth/admin/login').send({ email: email(role), password });
      return { token: login.body.data.accessToken };
    };
    gerente = await member('gerente');
    auxiliar = await member('auxiliar_cartera');
    await UsuryRate.deleteMany({});
    const today = new Date();
    await UsuryRate.create({
      validFrom: new Date(today.getTime() - 5 * 86400000), validTo: new Date(today.getTime() + 25 * 86400000),
      ibcEA: 19.51, usuryEA: USURY, resolution: '1908', source: 'manual',
    });
  });

  afterAll(() => UsuryRate.deleteMany({}));

  it('serves the defaults, the agency and project values and the usury', async () => {
    const res = await request(app).get(`/api/interest/policy?companyId=${owner.companyId}`).set(auth(gerente.token));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.effective).toEqual(INTEREST_DEFAULTS);
    expect(res.body.data.usury).toMatchObject({ usuryEA: USURY });
  });

  it('only the owner changes the agency values; the project needs CONFIG_TENANT', async () => {
    expect((await put(gerente, { scope: 'tenant', policy: { late: { enabled: true } } })).statusCode).toBe(403);
    expect((await put(auxiliar, { scope: 'project', policy: { late: { enabled: true } } })).statusCode).toBe(403);

    const agency = await put(owner, { scope: 'tenant', policy: { late: { enabled: true, graceDays: 30 } } });
    expect(agency.statusCode).toBe(200);
    expect(agency.body.data.effective.late).toMatchObject({ enabled: true, graceDays: 30 });

    const project = await put(gerente, { scope: 'project', policy: { late: { graceDays: 5, rateMode: 'fixed', rateEA: 28.5 } } });
    expect(project.statusCode).toBe(200);
    expect(project.body.data.effective.late).toMatchObject({ enabled: true, graceDays: 5, rateEA: 28.5 });
    expect(project.body.data.warnings).toHaveLength(1);
    expect(await AuditLog.findOne({ action: 'UPDATE_INTEREST_POLICY', tenantId: owner.tenantId })).not.toBeNull();

    const back = await put(gerente, { scope: 'project', policy: { late: { graceDays: null } } });
    expect(back.body.data.effective.late.graceDays).toBe(30);
    expect(back.body.data.project.late.graceDays).toBeUndefined();
    expect((await Tenant.findById(owner.tenantId).lean()).interestPolicy.late.graceDays).toBe(30);
  });

  it('the agency cannot leave a project with an incomplete policy', async () => {
    await put(owner, { scope: 'tenant', policy: { financing: { method: 'french', rateEA: 20 } } });
    expect((await put(gerente, { scope: 'project', policy: { financing: { method: 'french' } } })).statusCode).toBe(200);
    const res = await put(owner, { scope: 'tenant', policy: { financing: { method: null, rateEA: null } } });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/Company interest/);
    expect((await Tenant.findById(owner.tenantId).lean()).interestPolicy.financing.rateEA).toBe(20);
    await put(gerente, { scope: 'project', policy: { financing: { method: null } } });
    expect((await put(owner, { scope: 'tenant', policy: { financing: { method: null, rateEA: null } } })).statusCode).toBe(200);
  });

  it('rejects a rate above usury and an unknown scope', async () => {
    const res = await put(gerente, { scope: 'project', policy: { late: { rateMode: 'fixed', rateEA: 30 } } });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/usura/);
    expect((await put(gerente, { scope: 'x', policy: {} })).statusCode).toBe(400);
  });

  it('a sale keeps a copy of the policy in force', async () => {
    const client = await Client.create({ tenantId: owner.tenantId, companyId: owner.companyId, name: 'Interest Buyer', idNumber: `IN${stamp}`, phone: '3000000000', email: email('buyer') });
    const lot = await Lot.create({ tenantId: owner.tenantId, companyId: owner.companyId, lotNumber: `I${stamp}`, manzana: 'M1', area: 100, price: 10000000, status: 'disponible' });
    const sold = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${owner.companyId}`).set(auth(owner.token))
      .send({ clientId: String(client._id), totalValue: 10000000, initialQuotaPercentage: 30, installmentsCount: 4, contractDate: '2027-01-10', paymentDay: 5 });
    expect(sold.statusCode).toBe(200);
    const contract = await Contract.findOne({ lot: lot._id }).lean();
    expect(contract.interestPolicy.late).toMatchObject({ enabled: true, graceDays: 30, rateMode: 'fixed', rateEA: 28.5 });
    expect(contract.interestPolicy.default.afterDays).toBe(90);
  });

  it('without a usury rate a fixed rate cannot be saved', async () => {
    await UsuryRate.deleteMany({});
    const res = await put(gerente, { scope: 'project', policy: { late: { rateMode: 'fixed', rateEA: 20 } } });
    expect(res.statusCode).toBe(409);
    await UsuryRate.create({ validFrom: parseBusinessDate('2026-12-01'), validTo: parseBusinessDate('2026-12-31'), ibcEA: 19.51, usuryEA: USURY, source: 'manual' });
  });
});
