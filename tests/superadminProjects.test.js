import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// The top bar picker of the superadmin lists real projects of every tenant (GET /companies?scope=all)
// and, with one of them chosen, the project screens answer with that project's data.
describe('Superadmin project picker', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const emails = { platform: `sa.platform.${stamp}@example.com`, other: `sa.other.${stamp}@example.com` };
  const ctx = {};

  const register = (key, tenantName, companyName) => request(app).post('/api/auth/register').send({
    name: key, fullName: `Admin ${key}`, email: emails[key], password, confirmPassword: password, tenantName, companyName,
  });

  beforeAll(async () => {
    const platform = await register('platform', `Platform ${stamp}`, `Platform project ${stamp}`);
    const other = await register('other', `Inmobiliaria ${stamp}`, `Reserva ${stamp}`);
    ctx.otherCompanyId = other.body.data.company._id;
    ctx.platformCompanyId = platform.body.data.company._id;

    const tokenFor = async (key, role) => {
      const account = await UserAccount.findOne({ email: emails[key] });
      const user = await User.findOne({ accountId: account._id });
      return { token: generateAccessToken({ accountId: account._id, userId: user._id, tenantId: user.tenantId, role }), user };
    };
    const sa = await tokenFor('platform', 'superadmin');
    await User.updateOne({ _id: sa.user._id }, { role: 'superadmin' });
    ctx.superadmin = sa.token;
    ctx.platformTenantId = sa.user.tenantId;
    const admin = await tokenFor('other', 'tenant_admin');
    ctx.tenantAdmin = admin.token;
    ctx.otherTenantId = admin.user.tenantId;
  });

  afterAll(async () => {
    for (const email of Object.values(emails)) {
      const account = await UserAccount.findOne({ email });
      if (!account) continue;
      const users = await User.find({ accountId: account._id });
      for (const u of users) {
        await Company.deleteMany({ tenantId: u.tenantId });
        await Tenant.deleteMany({ _id: u.tenantId });
      }
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
  });

  it('?scope=all gives the superadmin the projects of every tenant with the tenant name', async () => {
    const res = await request(app).get('/api/companies?scope=all').set('Authorization', `Bearer ${ctx.superadmin}`);
    expect(res.statusCode).toBe(200);
    const project = res.body.data.companies.find((c) => String(c._id) === String(ctx.otherCompanyId));
    expect(project).toBeDefined();
    expect(project.tenantName).toBe(`Inmobiliaria ${stamp}`);
    expect(String(project.tenantId)).toBe(String(ctx.otherTenantId));
    // Secrets never travel
    expect(project.integrations?.whatsappAccessToken).toBeUndefined();
  });

  it('without scope the superadmin still gets the tenants (Administrar inmobiliarias)', async () => {
    const res = await request(app).get('/api/companies').set('Authorization', `Bearer ${ctx.superadmin}`);
    expect(res.statusCode).toBe(200);
    const ids = res.body.data.companies.map((c) => String(c._id));
    expect(ids).toContain(String(ctx.otherTenantId));
    expect(ids).not.toContain(String(ctx.otherCompanyId));
  });

  it('?scope=all changes nothing for other roles: only their own projects', async () => {
    const res = await request(app).get('/api/companies?scope=all').set('Authorization', `Bearer ${ctx.tenantAdmin}`);
    expect(res.statusCode).toBe(200);
    const ids = res.body.data.companies.map((c) => String(c._id));
    expect(ids).toContain(String(ctx.otherCompanyId));
    expect(ids).not.toContain(String(ctx.platformCompanyId));
  });

  it('with a real project chosen, the superadmin reads that project (clients stats)', async () => {
    const res = await request(app)
      .get(`/api/clients/stats?companyId=${ctx.otherCompanyId}`)
      .set('Authorization', `Bearer ${ctx.superadmin}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
  });

  // The register route has a rate limit: these reuse the two sign-ups above
  it('the superadmin creates a project in the inmobiliaria given by tenantId', async () => {
    const res = await request(app).post('/api/companies').set('Authorization', `Bearer ${ctx.superadmin}`)
      .send({ name: `Nuevo ${stamp}`, propertyType: 'casas', tenantId: ctx.otherTenantId });
    expect(res.statusCode).toBe(201);
    expect(String(res.body.data.company.tenantId)).toBe(String(ctx.otherTenantId));
    expect(res.body.data.company.propertyType).toBe('casas');
  });

  it('a project without an inmobiliaria is refused (it would land in the platform tenant)', async () => {
    const res = await request(app).post('/api/companies').set('Authorization', `Bearer ${ctx.superadmin}`).send({ name: `Sin ${stamp}` });
    expect(res.statusCode).toBe(400);
    expect(await Company.countDocuments({ tenantId: ctx.platformTenantId, name: `Sin ${stamp}` })).toBe(0);
  });

  it('the superadmin saves the data of a project of another tenant (Configuración › Inmobiliaria y proyecto)', async () => {
    const res = await request(app).put(`/api/companies/${ctx.otherCompanyId}`)
      .set('Authorization', `Bearer ${ctx.superadmin}`)
      .send({ name: `Marbella ${stamp}`, address: 'Vereda Betania' });
    expect(res.statusCode).toBe(200);
    const saved = await Company.findById(ctx.otherCompanyId).lean();
    expect(saved.name).toBe(`Marbella ${stamp}`);
    expect(String(saved.tenantId)).toBe(String(ctx.otherTenantId));
  });

  it('a tenant admin still cannot save a project of another tenant', async () => {
    const res = await request(app).put(`/api/companies/${ctx.platformCompanyId}`)
      .set('Authorization', `Bearer ${ctx.tenantAdmin}`)
      .send({ name: 'x' });
    expect([403, 404]).toContain(res.statusCode);
  });
});
