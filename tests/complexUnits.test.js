import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { generateUnits, BILLABLE_KINDS } from '../src/services/complex/units.service.js';

// Units of a residential complex
describe('Complex units', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];

  const makeAdmin = async (tenant, key) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@cunits.test`, passwordHash: 'Password123!', fullName: `Admin ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role: 'tenant_admin' })}` };
  };
  const url = (path = '', query = '') => `/api/complex/units${path}?companyId=${ctx.company._id}${query}`;

  beforeAll(async () => {
    await request(app).get('/api/health');
    const tenant = await Tenant.create({ name: `Complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Other complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: tenant._id, name: `Complex project ${stamp}`, slug: `cu-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Other project ${stamp}`, slug: `cu-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    ctx.admin = await makeAdmin(tenant, 'admin');
    ctx.otherAdmin = await makeAdmin(other, 'other');
  });

  afterAll(async () => {
    await PropertyUnit.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  describe('generateUnits', () => {
    it('numbers each floor by hundreds', () => {
      expect(generateUnits({ block: 'A', floors: 2, perFloor: 3 }).map((u) => u.number)).toEqual(['101', '102', '103', '201', '202', '203']);
      expect(generateUnits({ block: '', floors: 10, perFloor: 12 }).at(-1).number).toBe('1012');
      expect(generateUnits({ block: 'B', floors: 1, perFloor: 1, startFloor: 5, kind: 'commercial' })).toEqual([{ block: 'B', number: '501', kind: 'commercial' }]);
    });
    it('knows which kinds are billable', () => {
      expect(BILLABLE_KINDS).toEqual(['apartment', 'house', 'commercial']);
    });
  });

  describe('routes', () => {
    it('creates a unit with trimmed block and number and refuses a repeated one in the same block', async () => {
      const a = await request(app).post(url()).set(ctx.admin).send({ block: ' A ', number: ' 501 ', coefficient: 0.123456 });
      expect(a.statusCode).toBe(201);
      expect(a.body.data).toMatchObject({ block: 'A', number: '501', kind: 'apartment', status: 'active', coefficient: 0.123456, openingBalance: null, paymentLock: 0 });
      expect(String(a.body.data.companyId)).toBe(String(ctx.company._id));
      const b = await request(app).post(url()).set(ctx.admin).send({ block: 'B', number: '501' });
      expect(b.statusCode).toBe(201);
      const dup = await request(app).post(url()).set(ctx.admin).send({ block: 'a', number: '501 ' });
      expect(dup.statusCode).toBe(409);
      expect(dup.body.message).toMatch(/Ya existe/);
      // the same number as a parking lot is another unit
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'A', number: '501', kind: 'parking' })).statusCode).toBe(201);
    });

    it('refuses a coefficient of 0, negative or over 100 and allows null', async () => {
      for (const coefficient of [0, -1, 100.5, 'abc']) {
        const res = await request(app).post(url()).set(ctx.admin).send({ block: 'C', number: `c${coefficient}`, coefficient });
        expect(res.statusCode).toBe(400);
      }
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'C', number: 'ok1', coefficient: null })).statusCode).toBe(201);
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'C', number: 'ok2', coefficient: 100 })).statusCode).toBe(201);
      const put = await PropertyUnit.findOne({ companyId: ctx.company._id, number: 'ok1' });
      expect((await request(app).put(url(`/${put._id}`)).set(ctx.admin).send({ coefficient: 0 })).statusCode).toBe(400);
    });

    it('refuses a bad kind and a missing number', async () => {
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'D', number: '1', kind: 'lot' })).statusCode).toBe(400);
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'D', number: '  ' })).statusCode).toBe(400);
    });

    it('generates units, answers { created, existing } and only adds the missing ones', async () => {
      const first = await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'T', floors: 2, perFloor: 3 });
      expect(first.statusCode).toBe(200);
      expect(first.body.data).toEqual({ created: 6, existing: 0 });
      await PropertyUnit.deleteOne({ companyId: ctx.company._id, block: 'T', number: '202' });
      const again = await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'T', floors: 2, perFloor: 3 });
      expect(again.body.data).toEqual({ created: 1, existing: 5 });
      expect(await PropertyUnit.countDocuments({ companyId: ctx.company._id, block: 'T' })).toBe(6);
    });

    it('refuses to generate more than 1000 units or a bad shape', async () => {
      expect((await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'X', floors: 101, perFloor: 10 })).statusCode).toBe(400);
      expect((await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'X', floors: 0, perFloor: 3 })).statusCode).toBe(400);
      expect((await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'X', floors: 2, perFloor: 100 })).statusCode).toBe(400);
      expect(await PropertyUnit.countDocuments({ companyId: ctx.company._id, block: 'X' })).toBe(0);
      expect((await request(app).post(url('/generate')).set(ctx.admin).send({ block: 'X', floors: 100, perFloor: 10 })).body.data.created).toBe(1000);
    });

    it('lists with search, block, status and page, and returns the balance', async () => {
      const list = await request(app).get(url('', '&block=T')).set(ctx.admin);
      expect(list.statusCode).toBe(200);
      expect(list.body.data).toHaveLength(6);
      expect(list.body.data[0]).toMatchObject({ block: 'T', balance: 0 });
      expect(list.body.pagination).toMatchObject({ page: 1, total: 6 });
      expect((await request(app).get(url('', '&block=T&search=202')).set(ctx.admin)).body.data).toHaveLength(1);
      const paged = await request(app).get(url('', '&block=T&page=2&limit=4')).set(ctx.admin);
      expect(paged.body.data).toHaveLength(2);
      await PropertyUnit.updateOne({ companyId: ctx.company._id, block: 'T', number: '101' }, { status: 'inactive', openingBalance: { amount: 250000, dueDate: new Date() } });
      expect((await request(app).get(url('', '&block=T&status=inactive')).set(ctx.admin)).body.data).toHaveLength(1);
      const got = await request(app).get(url('', '&search=101&block=T&status=inactive')).set(ctx.admin);
      expect(got.body.data[0].balance).toBe(250000);
    });

    it('counts case-insensitively, sorts numbers by value and refuses non-text fields', async () => {
      await PropertyUnit.insertMany(['1012', '102', '20', '3'].map((number) => ({ tenantId: ctx.company.tenantId, companyId: ctx.company._id, block: 'Zeta', number })));
      const list = await request(app).get(url('', '&block=zeta')).set(ctx.admin);
      expect(list.body.data.map((u) => u.number)).toEqual(['3', '20', '102', '1012']);
      expect(list.body.pagination).toMatchObject({ total: 4, pages: 1 });
      for (const bad of [{ a: 1 }, ['x'], true]) {
        expect((await request(app).post(url()).set(ctx.admin).send({ block: bad, number: '1' })).statusCode).toBe(400);
        expect((await request(app).post(url()).set(ctx.admin).send({ block: 'Q', number: bad })).statusCode).toBe(400);
        expect((await request(app).post(url('/generate')).set(ctx.admin).send({ block: bad, floors: 1, perFloor: 1 })).statusCode).toBe(400);
      }
      expect((await request(app).post(url()).set(ctx.admin).send({ block: 'Q', number: 7 })).body.data.number).toBe('7');
    });

    it('gets and updates one unit, and an id of another complex answers 404', async () => {
      const unit = await PropertyUnit.findOne({ companyId: ctx.company._id, block: 'T', number: '103' });
      const one = await request(app).get(url(`/${unit._id}`)).set(ctx.admin);
      expect(one.statusCode).toBe(200);
      expect(one.body.data).toMatchObject({ number: '103', balance: 0 });
      const upd = await request(app).put(url(`/${unit._id}`)).set(ctx.admin).send({ unitType: 'Tipo 2', stage: 'Etapa 1', privateArea: 62.5, coefficient: 1.5, status: 'inactive' });
      expect(upd.statusCode).toBe(200);
      expect(upd.body.data).toMatchObject({ unitType: 'Tipo 2', stage: 'Etapa 1', privateArea: 62.5, coefficient: 1.5, status: 'inactive' });
      // not editable here
      await request(app).put(url(`/${unit._id}`)).set(ctx.admin).send({ paymentLock: 5, tenantId: ctx.otherCompany.tenantId, openingBalance: { amount: 1, dueDate: new Date() } });
      const stored = await PropertyUnit.findById(unit._id).lean();
      expect(stored.paymentLock).toBe(0);
      expect(String(stored.tenantId)).toBe(String(ctx.company.tenantId));
      expect(stored.openingBalance).toBeNull();
      // a change into an existing number answers 409
      expect((await request(app).put(url(`/${unit._id}`)).set(ctx.admin).send({ number: '102' })).statusCode).toBe(409);
      // other complex
      const other = await request(app).get(`/api/complex/units/${unit._id}?companyId=${ctx.otherCompany._id}`).set(ctx.otherAdmin);
      expect(other.statusCode).toBe(404);
      const otherPut = await request(app).put(`/api/complex/units/${unit._id}?companyId=${ctx.otherCompany._id}`).set(ctx.otherAdmin).send({ unitType: 'x' });
      expect(otherPut.statusCode).toBe(404);
      expect((await request(app).get(url('/not-an-id')).set(ctx.admin)).statusCode).toBe(404);
      expect((await request(app).get(url(`/${ctx.company._id}`)).set(ctx.admin)).statusCode).toBe(404);
    });

    it('a parent unit must belong to the same complex', async () => {
      const a = await PropertyUnit.findOne({ companyId: ctx.company._id, block: 'A', number: '501', kind: 'apartment' });
      const ok = await request(app).post(url()).set(ctx.admin).send({ block: 'A', number: 'P1', kind: 'parking', parentUnitId: a._id });
      expect(ok.statusCode).toBe(201);
      const foreign = await PropertyUnit.create({ tenantId: ctx.otherCompany.tenantId, companyId: ctx.otherCompany._id, number: '9' });
      const bad = await request(app).post(url()).set(ctx.admin).send({ block: 'A', number: 'P2', kind: 'parking', parentUnitId: foreign._id });
      expect(bad.statusCode).toBe(404);
    });

    it('refuses an unauthenticated request', async () => {
      expect((await request(app).get(url())).statusCode).toBe(401);
    });
  });
});
