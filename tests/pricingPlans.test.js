import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import PricingPlan from '../src/models/PricingPlan.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { ensurePricingPlans, activeUnitsByCompany } from '../src/services/pricing.service.js';

// Administración › Plataforma › Planes: Operix plans per project, superadmin only
describe('Pricing plans (platform)', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const emails = { platform: `plans.platform.${stamp}@example.com`, other: `plans.other.${stamp}@example.com` };
  const ctx = {};
  const as = (token) => (req) => req.set('Authorization', `Bearer ${token}`);

  const register = (key, tenantName, companyName) => request(app).post('/api/auth/register').send({
    name: key, fullName: `Admin ${key}`, email: emails[key], password, confirmPassword: password, tenantName, companyName,
  });

  beforeAll(async () => {
    const platform = await register('platform', `Platform ${stamp}`, `Platform project ${stamp}`);
    const other = await register('other', `Inmobiliaria ${stamp}`, `Marbella ${stamp}`);
    // Plans edited by earlier runs of this suite on the same database start from the seed again
    // (after a request: the app opens the database connection)
    await PricingPlan.deleteMany({});
    ctx.projectId = other.body.data.company._id;
    ctx.platformProjectId = platform.body.data.company._id;

    const tokenFor = async (key, role) => {
      const account = await UserAccount.findOne({ email: emails[key] });
      const user = await User.findOne({ accountId: account._id });
      return { token: generateAccessToken({ accountId: account._id, userId: user._id, tenantId: user.tenantId, role }), user };
    };
    const sa = await tokenFor('platform', 'superadmin');
    await User.updateOne({ _id: sa.user._id }, { role: 'superadmin' });
    ctx.superadmin = as(sa.token);
    const admin = await tokenFor('other', 'tenant_admin');
    ctx.tenantAdmin = as(admin.token);
    ctx.tenantId = admin.user.tenantId;

    // Marbella: 40 active units (20 available, 3 held, 2 reserved, 15 sold with something to collect)
    // and units that don't count: 4 sold and paid off, 2 deleted
    const scope = { tenantId: ctx.tenantId, companyId: ctx.projectId };
    const lot = (n, status, extra = {}) => ({ ...scope, lotNumber: `${n}`, manzana: 'A', area: 100, price: 1000000, status, ...extra });
    const lots = await Lot.insertMany([
      ...Array.from({ length: 20 }, (_, i) => lot(`D${i}`, 'disponible')),
      ...Array.from({ length: 3 }, (_, i) => lot(`AP${i}`, 'apartado')),
      ...Array.from({ length: 2 }, (_, i) => lot(`SE${i}`, 'separado')),
      ...Array.from({ length: 15 }, (_, i) => lot(`V${i}`, 'vendido')),
      ...Array.from({ length: 4 }, (_, i) => lot(`P${i}`, 'vendido')),
      ...Array.from({ length: 2 }, (_, i) => lot(`X${i}`, 'disponible', { isDeleted: true })),
    ]);
    const client = await Client.create({ ...scope, name: 'Plans Buyer', idNumber: `PL${stamp}`, phone: '3000000000' });
    const sold = lots.filter((l) => l.lotNumber.startsWith('V'));
    const paidOff = lots.filter((l) => l.lotNumber.startsWith('P'));
    // 10 sold lots have a contract with a quota to collect; 5 have no contract (they still count)
    for (const l of sold.slice(0, 10)) {
      const c = await Contract.create({ ...scope, client: client._id, lot: l._id, totalValue: 1000000 });
      await Quota.create({ ...scope, contract: c._id, number: 1, value: 500000, status: 'pagado', amountPaid: 500000 });
      await Quota.create({ ...scope, contract: c._id, number: 2, value: 500000, status: 'pendiente' });
    }
    for (const l of paidOff) {
      const c = await Contract.create({ ...scope, client: client._id, lot: l._id, totalValue: 1000000 });
      await Quota.create({ ...scope, contract: c._id, number: 1, value: 1000000, status: 'pagado', amountPaid: 1000000 });
    }
  });

  afterAll(async () => {
    for (const email of Object.values(emails)) {
      const account = await UserAccount.findOne({ email });
      if (!account) continue;
      const users = await User.find({ accountId: account._id });
      for (const u of users) {
        for (const Model of [Lot, Contract, Quota, Client, Company]) await Model.deleteMany({ tenantId: u.tenantId });
        await Tenant.deleteMany({ _id: u.tenantId });
      }
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
  });

  it('seeds the four plans once and never overwrites edited values', async () => {
    await ensurePricingPlans();
    await PricingPlan.updateOne({ key: 'cimiento' }, { base: 123000 });
    const again = await ensurePricingPlans();
    expect(again.created).toBe(0);
    expect((await PricingPlan.findOne({ key: 'cimiento' })).base).toBe(123000);
    await PricingPlan.updateOne({ key: 'cimiento' }, { base: 490000 });
    expect(await PricingPlan.countDocuments({ key: { $in: ['cimiento', 'estructura', 'torre', 'ciudadela'] } })).toBe(4);
  });

  it('counts the active units of a project (available, held, reserved, sold with something to collect)', async () => {
    const units = (await activeUnitsByCompany([ctx.projectId])).get(String(ctx.projectId));
    expect(units).toEqual({ total: 40, disponible: 20, separado: 5, vendido: 15 });
  });

  it('only the superadmin reaches the plans', async () => {
    for (const [method, path] of [['get', '/api/platform/plans'], ['get', '/api/platform/plans/quote?units=10'], ['get', '/api/platform/plans/projects'], ['put', '/api/platform/plans/cimiento'], ['put', `/api/platform/plans/projects/${ctx.projectId}`]]) {
      const res = await ctx.tenantAdmin(request(app)[method](path)).send({});
      expect(res.statusCode).toBe(403);
    }
    expect((await request(app).get('/api/platform/plans')).statusCode).toBe(401);
  });

  it('lists the plans in order with the crossovers', async () => {
    const res = await ctx.superadmin(request(app).get('/api/platform/plans'));
    expect(res.statusCode).toBe(200);
    const { plans, crossovers } = res.body.data;
    expect(plans.map((p) => p.key)).toEqual(['cimiento', 'estructura', 'torre', 'ciudadela']);
    expect(plans[3].tiers).toEqual({ size: 500, discountPct: 10, floor: 7000, reference: 10000 });
    expect(crossovers).toEqual([{ from: 'cimiento', to: 'estructura', units: 99 }, { from: 'estructura', to: 'torre', units: 287 }]);
  });

  it('quotes units against every plan', async () => {
    const res = await ctx.superadmin(request(app).get('/api/platform/plans/quote?units=150'));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.best).toBe('estructura');
    expect(res.body.data.plans.find((p) => p.key === 'estructura').cost).toBe(2290000);
    expect((await ctx.superadmin(request(app).get('/api/platform/plans/quote?units=abc'))).statusCode).toBe(400);
  });

  it('edits a plan, refuses invalid values and audits the change', async () => {
    const bad = await ctx.superadmin(request(app).put('/api/platform/plans/cimiento')).send({ base: 10.5 });
    expect(bad.statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).put('/api/platform/plans/nope')).send({ base: 1 })).statusCode).toBe(404);

    const res = await ctx.superadmin(request(app).put('/api/platform/plans/cimiento')).send({ base: 500000, includedUnits: 30 });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.plan.base).toBe(500000);
    const log = await AuditLog.findOne({ action: 'PLATFORM_PLANS_UPDATE_PLAN', targetId: 'cimiento' }).sort({ createdAt: -1 });
    expect(log.module).toBe('PLATFORM_PLANS');
    expect(log.details.before).toEqual({ base: 490000 });
    expect(log.details.after).toEqual({ base: 500000 });

    const tiers = await ctx.superadmin(request(app).put('/api/platform/plans/ciudadela')).send({ tiers: { floor: 6500 } });
    expect(tiers.statusCode).toBe(200);
    expect(tiers.body.data.plan.tiers.floor).toBe(6500);

    await ctx.superadmin(request(app).put('/api/platform/plans/cimiento')).send({ base: 490000 });
    await ctx.superadmin(request(app).put('/api/platform/plans/ciudadela')).send({ tiers: { floor: 7000 } });
  });

  it('lists every project with its inmobiliaria, active units, effective plan and estimate (auto by default)', async () => {
    const res = await ctx.superadmin(request(app).get('/api/platform/plans/projects'));
    expect(res.statusCode).toBe(200);
    const project = res.body.data.projects.find((p) => String(p._id) === String(ctx.projectId));
    expect(project.tenantName).toBe(`Inmobiliaria ${stamp}`);
    expect(project.activeUnits.total).toBe(40);
    expect(project.pricing).toEqual({ mode: 'auto' });
    expect(project.charge).toMatchObject({ mode: 'auto', planKey: 'cimiento', total: 490000 + 10 * 16000 });
    expect(typeof res.body.data.monthlyTotal).toBe('number');
  });

  it('assigns a fixed plan with negotiated values and audits it', async () => {
    const url = `/api/platform/plans/projects/${ctx.projectId}`;
    expect((await ctx.superadmin(request(app).put(url)).send({ mode: 'fixed', planKey: 'nope' })).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).put('/api/platform/plans/projects/123')).send({ mode: 'auto' })).statusCode).toBe(404);

    const res = await ctx.superadmin(request(app).put(url)).send({ mode: 'fixed', planKey: 'ciudadela', custom: { base: 5000000, floor: '' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.project.pricing).toMatchObject({ mode: 'fixed', planKey: 'ciudadela', custom: { base: 5000000 } });
    expect(res.body.data.project.charge).toMatchObject({ planKey: 'ciudadela', total: 5000000, custom: true });

    const company = await Company.findById(ctx.projectId).lean();
    expect(company.pricing.assignedBy).toBeDefined();
    expect(company.pricing.assignedAt).toBeDefined();
    const log = await AuditLog.findOne({ action: 'PLATFORM_PLANS_SET_PROJECT_PLAN', targetId: String(ctx.projectId) }).sort({ createdAt: -1 });
    expect(log.details.before).toEqual({ mode: 'auto' });
    expect(log.details.after).toMatchObject({ mode: 'fixed', planKey: 'ciudadela', custom: { base: 5000000 } });

    const back = await ctx.superadmin(request(app).put(url)).send({ mode: 'auto' });
    expect(back.statusCode).toBe(200);
    expect(back.body.data.project.charge.mode).toBe('auto');
    expect((await Company.findById(ctx.projectId).lean()).pricing.custom).toBeUndefined();
  });

  it('a tenant admin cannot set the plan through the project settings', async () => {
    await ctx.tenantAdmin(request(app).put(`/api/companies/${ctx.projectId}`)).send({ pricing: { mode: 'fixed', planKey: 'torre' } });
    expect((await Company.findById(ctx.projectId).lean()).pricing?.mode).not.toBe('fixed');
  });

  it('the superadmin chooses the plan when creating a project in an inmobiliaria (auto by default)', async () => {
    const create = (body) => ctx.superadmin(request(app).post('/api/companies')).send({ tenantId: ctx.tenantId, ...body });
    const fixed = await create({ name: `Torre ${stamp}`, pricing: { mode: 'fixed', planKey: 'torre' } });
    expect(fixed.statusCode).toBe(201);
    expect(fixed.body.data.company.pricing).toMatchObject({ mode: 'fixed', planKey: 'torre' });

    const auto = await create({ name: `Auto ${stamp}` });
    expect(auto.statusCode).toBe(201);
    expect(auto.body.data.company.pricing.mode).toBe('auto');

    const bad = await create({ name: `Bad ${stamp}`, pricing: { mode: 'fixed', planKey: 'nope' } });
    expect(bad.statusCode).toBe(400);
    expect(await Company.countDocuments({ name: `Bad ${stamp}` })).toBe(0);
  });

  it('a tenant admin creating a project always gets auto', async () => {
    const res = await ctx.tenantAdmin(request(app).post('/api/companies')).send({ name: `Own ${stamp}`, pricing: { mode: 'fixed', planKey: 'torre' } });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.company.pricing.mode).toBe('auto');
  });
});
