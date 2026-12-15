import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE, businessTypeOf } from '../src/config/businessTypes.js';

const stamp = Date.now();
const password = 'Password123!';
const email = (key) => `${key}.${stamp}@btype.test`;
const cookiePair = (setCookie, name) => (setCookie || []).find((c) => c.startsWith(`${name}=`))?.split(';')[0];

describe('business type helper', () => {
  it('lists the two types and defaults to real estate', () => {
    expect(BUSINESS_TYPES).toEqual(['real_estate', 'residential_complex']);
    expect(DEFAULT_BUSINESS_TYPE).toBe('real_estate');
  });

  it('businessTypeOf falls back to real estate when the tenant or the field is missing', () => {
    expect(businessTypeOf(null)).toBe('real_estate');
    expect(businessTypeOf({})).toBe('real_estate');
    expect(businessTypeOf({ businessType: 'residential_complex' })).toBe('residential_complex');
  });
});

describe('business type through the API', () => {
  const ctx = {};

  const register = (key, extra = {}) => request(app).post('/api/auth/register').send({
    name: key, fullName: `Admin ${key}`, email: email(key), password, confirmPassword: password,
    tenantName: `Tenant ${key} ${stamp}`, companyName: `Project ${key} ${stamp}`, ...extra,
  });

  beforeAll(async () => {
    const res = await register('main', { businessType: 'residential_complex' });
    ctx.registered = res;
    ctx.tenantId = String(res.body.data.company.tenantId);
    ctx.companyId = res.body.data.company._id;
    ctx.cookies = res.headers['set-cookie'];

    // A second team makes the account a multi-tenant one (selection flow); this one is a residential complex
    const other = await register('other');
    ctx.otherTenantId = String(other.body.data.company.tenantId);
    await Tenant.updateOne({ _id: ctx.otherTenantId }, { $set: { businessType: 'residential_complex' } }, { overwriteImmutable: true });
    const account = await UserAccount.findOne({ email: email('main') });
    await User.create({ accountId: account._id, tenantId: ctx.otherTenantId, role: 'gerente' });
    ctx.account = account;

    const sa = await register('sa');
    const saAccount = await UserAccount.findOne({ email: email('sa') });
    const saUser = await User.findOne({ accountId: saAccount._id });
    await User.updateOne({ _id: saUser._id }, { role: 'superadmin' });
    ctx.superadmin = generateAccessToken({ accountId: saAccount._id, userId: saUser._id, tenantId: saUser.tenantId, role: 'superadmin' });
    ctx.saTenantId = String(saUser.tenantId);
    ctx.saRes = sa;

    const adminUser = await User.findOne({ accountId: ctx.account._id, tenantId: ctx.tenantId });
    ctx.adminToken = generateAccessToken({ accountId: ctx.account._id, userId: adminUser._id, tenantId: ctx.tenantId, role: 'tenant_admin' });
  });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: /@btype\.test$/ });
    const users = await User.find({ accountId: { $in: accounts.map((a) => a._id) } });
    const tenantId = { $in: users.map((u) => u.tenantId) };
    await Company.deleteMany({ tenantId });
    await User.deleteMany({ accountId: { $in: accounts.map((a) => a._id) } });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /@btype\.test$/ });
  });

  it('the tenant model rejects an unknown type and defaults to real estate', async () => {
    await expect(Tenant.create({ name: 'X', businessType: 'hotel' })).rejects.toThrow();
    const tenant = await Tenant.create({ name: `Default ${stamp}` });
    expect(tenant.businessType).toBe('real_estate');
    await Tenant.deleteOne({ _id: tenant._id });
  });

  it('public sign-up ignores the type sent in the body', () => {
    expect(ctx.registered.body.data.tenant.businessType).toBe('real_estate');
  });

  it('login with one team answers user.businessType', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: email('sa'), password });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.user.businessType).toBe('real_estate');
  });

  it('login with several teams lists the type of each and select-tenant answers user.businessType', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: email('main'), password });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.requiresTenantSelection).toBe(true);
    const byTenant = Object.fromEntries(res.body.data.memberships.map((m) => [String(m.tenantId), m.businessType]));
    expect(byTenant[ctx.tenantId]).toBe('real_estate');
    expect(byTenant[ctx.otherTenantId]).toBe('residential_complex');

    const selected = await request(app).post('/api/auth/select-tenant')
      .send({ selectionToken: res.body.data.selectionToken, tenantId: ctx.otherTenantId });
    expect(selected.statusCode).toBe(200);
    expect(selected.body.data.user.businessType).toBe('residential_complex');
  });

  it('refresh and /auth/me answer user.businessType', async () => {
    const refreshed = await request(app).post('/api/auth/refresh')
      .set('Cookie', cookiePair(ctx.cookies, 'refreshToken'))
      .send({ tenantId: ctx.otherTenantId });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.body.data.user.businessType).toBe('residential_complex');

    const otherToken = generateAccessToken({
      accountId: ctx.account._id,
      userId: (await User.findOne({ accountId: ctx.account._id, tenantId: ctx.otherTenantId }))._id,
      tenantId: ctx.otherTenantId,
      role: 'gerente',
    });
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${otherToken}`);
    expect(me.statusCode).toBe(200);
    expect(me.body.data.user.businessType).toBe('residential_complex');
    const meMain = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${ctx.adminToken}`);
    expect(meMain.body.data.user.businessType).toBe('real_estate');
  });

  it('superadmin cannot change the type after creation, and nothing is saved', async () => {
    const res = await request(app).put(`/api/tenants/${ctx.otherTenantId}`)
      .set('Authorization', `Bearer ${ctx.superadmin}`).send({ businessType: 'real_estate', name: 'Renamed' });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('El tipo de negocio no se puede cambiar después de crear la empresa.');
    const stored = await Tenant.findById(ctx.otherTenantId);
    expect(stored.businessType).toBe('residential_complex');
    expect(stored.name).not.toBe('Renamed');
  });

  it('superadmin sending the same type is accepted', async () => {
    const res = await request(app).put(`/api/tenants/${ctx.otherTenantId}`)
      .set('Authorization', `Bearer ${ctx.superadmin}`).send({ businessType: 'residential_complex', nit: '123' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.tenant.businessType).toBe('residential_complex');
  });

  it('the tenant admin cannot change the type through /tenants/me', async () => {
    const res = await request(app).put('/api/tenants/me')
      .set('Authorization', `Bearer ${ctx.adminToken}`).send({ businessType: 'residential_complex', city: 'Cali' });
    expect(res.statusCode).toBe(200);
    expect((await Tenant.findById(ctx.tenantId)).businessType).toBe('real_estate');
  });

  it('?scope=all gives tenantBusinessType on each project', async () => {
    const res = await request(app).get('/api/companies?scope=all').set('Authorization', `Bearer ${ctx.superadmin}`);
    expect(res.statusCode).toBe(200);
    const mine = res.body.data.companies.find((c) => String(c._id) === String(ctx.companyId));
    expect(mine.tenantBusinessType).toBe('real_estate');
    const other = res.body.data.companies.find((c) => String(c.tenantId) === ctx.otherTenantId);
    expect(other.tenantBusinessType).toBe('residential_complex');
  });
});
