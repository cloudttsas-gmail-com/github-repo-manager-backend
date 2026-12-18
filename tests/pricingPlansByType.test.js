import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Lot from '../src/models/Lot.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import PricingPlan from '../src/models/PricingPlan.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { ensurePricingPlans, loadPlans } from '../src/services/pricing.service.js';
import { DEFAULT_PRICING_PLANS, plansFor, validateNewPlan } from '../src/services/pricingRules.js';

// Subscription plans per business type: each project is charged only with the plans of its product
describe('Pricing plans by business type', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const emails = { platform: `bt.plans.platform.${stamp}@example.com`, other: `bt.plans.other.${stamp}@example.com` };
  const ctx = {};
  const as = (token) => (req) => req.set('Authorization', `Bearer ${token}`);
  const POST = '/api/platform/plans';
  const basic = { businessType: 'residential_complex', name: 'Básico', base: 150000, includedUnits: 60, extraUnit: 2000, executives: 1, users: 5 };

  const register = (key, tenantName, companyName) => request(app).post('/api/auth/register').send({
    name: key, fullName: `Admin ${key}`, email: emails[key], password, confirmPassword: password, tenantName, companyName,
  });

  beforeAll(async () => {
    const platform = await register('platform', `Platform ${stamp}`, `Platform project ${stamp}`);
    const other = await register('other', `Inmobiliaria ${stamp}`, `Marbella ${stamp}`);
    // Start from the seed (after a request: the app opens the database connection)
    await PricingPlan.deleteMany({});
    ctx.projectId = other.body.data.company._id;

    const tokenFor = async (key, role) => {
      const account = await UserAccount.findOne({ email: emails[key] });
      const user = await User.findOne({ accountId: account._id });
      return { token: generateAccessToken({ accountId: account._id, userId: user._id, tenantId: user.tenantId, role }), user };
    };
    const sa = await tokenFor('platform', 'superadmin');
    await User.updateOne({ _id: sa.user._id }, { role: 'superadmin' });
    ctx.superadmin = as(sa.token);
    ctx.platformTenantId = sa.user.tenantId;
    ctx.tenantAdmin = as((await tokenFor('other', 'tenant_admin')).token);

    // A residential complex with one project and lots that must not count in this phase
    const tenant = await Tenant.create({ name: `Conjunto ${stamp}`, businessType: 'residential_complex' });
    ctx.complexTenantId = tenant._id;
    const complex = await Company.create({ tenantId: tenant._id, name: `Conjunto ${stamp}`, slug: `conjunto-bt-${stamp}`, propertyType: 'apartamentos' });
    ctx.complexId = complex._id;
    await Lot.insertMany(Array.from({ length: 3 }, (_, i) => ({
      tenantId: tenant._id, companyId: complex._id, lotNumber: `L${i}`, manzana: 'A', area: 100, price: 1000000, status: 'disponible',
    })));
  });

  afterAll(async () => {
    await PricingPlan.deleteMany({ key: { $regex: '^conjunto-' } });
    await PricingPlan.deleteMany({ name: { $in: ['Plan extra', 'Plan barato'] } });
    await Lot.deleteMany({ tenantId: ctx.complexTenantId });
    await PropertyUnit.deleteMany({ tenantId: ctx.complexTenantId });
    await Company.deleteMany({ tenantId: ctx.complexTenantId });
    await Tenant.deleteMany({ _id: ctx.complexTenantId });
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

  describe('pure rules', () => {
    it('plansFor keeps the plans of one product and counts a plan without the field as real_estate', () => {
      const plans = [{ key: 'a' }, { key: 'b', businessType: 'real_estate' }, { key: 'conjunto-c', businessType: 'residential_complex' }];
      expect(plansFor(plans, 'real_estate').map((p) => p.key)).toEqual(['a', 'b']);
      expect(plansFor(plans, 'residential_complex').map((p) => p.key)).toEqual(['conjunto-c']);
    });

    it('validateNewPlan builds the key, order and active flag, and refuses bad values', () => {
      const plans = [...DEFAULT_PRICING_PLANS, { key: 'conjunto-basico', name: 'Básico', order: 1, businessType: 'residential_complex' }];
      const ok = validateNewPlan({ ...basic, name: ' Premium Único ' }, plans);
      expect(ok.errors).toEqual([]);
      expect(ok.plan).toEqual({
        businessType: 'residential_complex', key: 'conjunto-premium-unico', name: 'Premium Único', order: 2, active: true,
        base: 150000, includedUnits: 60, extraUnit: 2000, executives: 1, users: 5,
      });
      const estate = validateNewPlan({ businessType: 'real_estate', name: 'Plus', base: 1, includedUnits: 1, extraUnit: 0 }, plans);
      expect(estate.plan).toMatchObject({ key: 'plus', order: 5, extraUnit: 0, executives: 0, users: 0 });

      // A missing extra unit price would mean free units: it is required, an explicit 0 is valid
      for (const businessType of ['real_estate', 'residential_complex']) {
        const { extraUnit, ...withoutExtra } = { ...basic, businessType, name: 'Sin extra' };
        expect(validateNewPlan(withoutExtra, plans).errors).toEqual(['extraUnit debe ser un número entero mayor o igual a 0']);
        expect(validateNewPlan({ ...withoutExtra, extraUnit: 0 }, plans).errors).toEqual([]);
      }
      // Only the key collides (another product's plan has it): the key gets a suffix
      expect(validateNewPlan({ ...basic, businessType: 'real_estate', name: 'Conjunto Básico' }, plans).plan.key).toBe('conjunto-basico-2');
      expect(validateNewPlan({ ...basic, name: 'BASICO' }, plans).errors).toEqual(['Ya existe un plan con ese nombre']);
      expect(validateNewPlan({ ...basic, name: 'Torre' }, plans).errors).toEqual([]);
      expect(validateNewPlan({ ...basic, businessType: 'other' }, plans).errors).toEqual(['El tipo de negocio no es válido']);
      expect(validateNewPlan({ ...basic, name: '  ' }, plans).errors).toEqual(['El nombre del plan es obligatorio (máximo 40 caracteres)']);
      expect(validateNewPlan({ ...basic, name: 'Otro', base: -1, includedUnits: 1.5, users: null }, plans).errors).toEqual([
        'base debe ser un número entero mayor o igual a 0',
        'includedUnits debe ser un número entero mayor o igual a 0',
        'users debe ser un número entero mayor o igual a 0',
      ]);
      expect(validateNewPlan({ ...basic, name: 'Cimiento', businessType: 'real_estate' }, plans).errors).toEqual(['Ya existe un plan con ese nombre']);
    });
  });

  it('a project without plans of its product is charged nothing and the monthly total survives', async () => {
    await ensurePricingPlans();
    const res = await ctx.superadmin(request(app).get('/api/platform/plans/projects'));
    expect(res.statusCode).toBe(200);
    const complex = res.body.data.projects.find((p) => String(p._id) === String(ctx.complexId));
    expect(complex.businessType).toBe('residential_complex');
    expect(complex.activeUnits.total).toBe(0);
    expect(complex.charge).toMatchObject({ planKey: null, total: 0 });
    const estate = res.body.data.projects.find((p) => String(p._id) === String(ctx.projectId));
    expect(estate.businessType).toBe('real_estate');
    expect(estate.charge).toMatchObject({ planKey: 'cimiento', total: 490000 });
    expect(Number.isFinite(res.body.data.monthlyTotal)).toBe(true);
  });

  it('a complex counts its active apartments, houses and shops as units, not parking, storage or inactive ones', async () => {
    const base = { tenantId: ctx.complexTenantId, companyId: ctx.complexId };
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => ({ ...base, number: `A${i}`, kind: 'apartment' })),
      ...Array.from({ length: 2 }, (_, i) => ({ ...base, number: `S${i}`, kind: 'commercial' })),
      ...Array.from({ length: 5 }, (_, i) => ({ ...base, number: `P${i}`, kind: 'parking' })),
      { ...base, number: 'I1', kind: 'apartment', status: 'inactive' },
    ];
    await PropertyUnit.insertMany(rows);
    try {
      const res = await ctx.superadmin(request(app).get(`${POST}/projects`));
      const complex = res.body.data.projects.find((p) => String(p._id) === String(ctx.complexId));
      expect(complex.activeUnits.total).toBe(12);
      const one = await ctx.superadmin(request(app).put(`${POST}/projects/${ctx.complexId}`)).send({ mode: 'auto' });
      expect(one.body.data.project.activeUnits.total).toBe(12);
    } finally {
      await PropertyUnit.deleteMany(base);
    }
  });

  it('GET plans answers only real estate plans unless a product is asked for; unknown types answer 400', async () => {
    const res = await ctx.superadmin(request(app).get(POST));
    expect(res.body.data.plans.map((p) => p.key)).toEqual(['cimiento', 'estructura', 'torre', 'ciudadela']);
    expect((await ctx.superadmin(request(app).get(`${POST}?businessType=residential_complex`))).body.data.plans).toEqual([]);
    expect((await ctx.superadmin(request(app).get(`${POST}?businessType=nope`))).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).get(`${POST}/quote?units=10&businessType=nope`))).statusCode).toBe(400);
    const quote = await ctx.superadmin(request(app).get(`${POST}/quote?units=10&businessType=residential_complex`));
    expect(quote.body.data).toMatchObject({ best: null, plans: [] });
  });

  it('POST creates a residential plan, audits it and keeps it apart from real estate', async () => {
    const res = await ctx.superadmin(request(app).post(POST)).send(basic);
    expect(res.statusCode).toBe(201);
    expect(res.body.data.plan).toMatchObject({
      key: 'conjunto-basico', name: 'Básico', businessType: 'residential_complex', order: 1, active: true, base: 150000, includedUnits: 60,
    });
    expect(res.body.data.plan.tiers).toBeUndefined();

    const log = await AuditLog.findOne({ action: 'PLATFORM_PLANS_CREATE_PLAN', targetId: 'conjunto-basico' });
    expect(log.module).toBe('PLATFORM_PLANS');
    expect(log.details).toMatchObject({ name: 'Básico', before: null, after: { businessType: 'residential_complex', base: 150000 } });

    // The seed still works and never gives plans to the residential product
    await PricingPlan.deleteOne({ key: 'torre' });
    const estate = (await ctx.superadmin(request(app).get(POST))).body.data.plans;
    expect(estate.map((p) => p.key)).toEqual(['cimiento', 'estructura', 'torre', 'ciudadela']);
    expect(await PricingPlan.countDocuments({ businessType: 'residential_complex' })).toBe(1);
    const residential = (await ctx.superadmin(request(app).get(`${POST}?businessType=residential_complex`))).body.data;
    expect(residential.plans.map((p) => p.key)).toEqual(['conjunto-basico']);
    expect(residential.crossovers).toEqual([]);
    const quote = await ctx.superadmin(request(app).get(`${POST}/quote?units=0&businessType=residential_complex`));
    expect(quote.body.data.best).toBe('conjunto-basico');
  });

  it('POST refuses a repeated name, bad amounts and unknown types, and only the superadmin may create', async () => {
    expect((await ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'BASICO' })).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'Plan extra', base: -5 })).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'Plan extra', base: 100.5 })).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'Plan extra', businessType: 'nope' })).statusCode).toBe(400);
    expect((await ctx.tenantAdmin(request(app).post(POST)).send({ ...basic, name: 'Plan extra' })).statusCode).toBe(403);
    expect(await PricingPlan.countDocuments({ name: 'Plan extra' })).toBe(0);
    // The same name in another product is fine
    const estate = await ctx.superadmin(request(app).post(POST)).send({ ...basic, businessType: 'real_estate', name: 'Básico' });
    expect(estate.statusCode).toBe(201);
    expect(estate.body.data.plan).toMatchObject({ key: 'basico', order: 5 });
    await PricingPlan.deleteOne({ key: 'basico' });
  });

  it('PUT refuses a name already used in the product, but not the plan own name or another product name', async () => {
    const put = (key, body) => ctx.superadmin(request(app).put(`${POST}/${key}`)).send(body);
    expect((await put('cimiento', { name: 'ESTRUCTURA' })).statusCode).toBe(400);
    expect((await put('cimiento', { name: 'Cimiento' })).statusCode).toBe(200);
    expect((await put('cimiento', { name: 'CIMIENTO', base: 490000 })).statusCode).toBe(200);
    expect((await put('conjunto-basico', { name: 'Cimiento' })).statusCode).toBe(200);
    expect((await put('conjunto-basico', { name: 'Básico' })).statusCode).toBe(200);
  });

  it('two parallel POSTs with the same name give one 201 and one 400', async () => {
    const send = () => ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'Plan extra' });
    const statuses = (await Promise.all([send(), send()])).map((r) => r.statusCode).sort();
    expect(statuses).toEqual([201, 400]);
    expect(await PricingPlan.countDocuments({ key: 'conjunto-plan-extra' })).toBe(1);
  });

  it('a cheaper residential plan never changes a real estate project, and the other way round', async () => {
    const complexUrl = `${POST}/projects/${ctx.complexId}`;
    const estateUrl = `${POST}/projects/${ctx.projectId}`;
    const before = (await ctx.superadmin(request(app).get(`${POST}/projects`))).body.data.projects.find((p) => String(p._id) === String(ctx.projectId));
    expect(before.charge).toMatchObject({ planKey: 'cimiento', total: 490000 });

    await ctx.superadmin(request(app).post(POST)).send({ ...basic, name: 'Plan barato', base: 1000, includedUnits: 100000 });
    const list = (await ctx.superadmin(request(app).get(`${POST}/projects`))).body.data.projects;
    expect(list.find((p) => String(p._id) === String(ctx.projectId)).charge).toMatchObject({ planKey: 'cimiento', total: 490000 });
    const complex = list.find((p) => String(p._id) === String(ctx.complexId));
    expect(complex.activeUnits.total).toBe(0);
    expect(complex.charge).toMatchObject({ planKey: 'conjunto-plan-barato', total: 1000 });
    expect(['cimiento', 'estructura', 'torre', 'ciudadela']).not.toContain(complex.charge.planKey);

    // Assigning a plan of the other product answers 400
    expect((await ctx.superadmin(request(app).put(estateUrl)).send({ mode: 'fixed', planKey: 'conjunto-basico' })).statusCode).toBe(400);
    expect((await ctx.superadmin(request(app).put(complexUrl)).send({ mode: 'fixed', planKey: 'torre' })).statusCode).toBe(400);
    const own = await ctx.superadmin(request(app).put(complexUrl)).send({ mode: 'fixed', planKey: 'conjunto-basico' });
    expect(own.statusCode).toBe(200);
    expect(own.body.data.project.charge).toMatchObject({ planKey: 'conjunto-basico', total: 150000 });
    expect(own.body.data.project.activeUnits.total).toBe(0);
  });

  it('a plan stored without businessType counts as real_estate', async () => {
    await PricingPlan.collection.updateMany({ key: 'cimiento' }, { $unset: { businessType: '' } });
    expect((await loadPlans('real_estate')).map((p) => p.key)).toContain('cimiento');
    expect((await loadPlans('residential_complex')).map((p) => p.key)).not.toContain('cimiento');
    expect((await ctx.superadmin(request(app).get(POST))).body.data.plans.map((p) => p.key)).toContain('cimiento');
    await PricingPlan.updateOne({ key: 'cimiento' }, { businessType: 'real_estate' });
  });

  it('a new plan of a seeded product keeps the seed working when residential plans exist first', async () => {
    await PricingPlan.deleteMany({});
    await ctx.superadmin(request(app).post(POST)).send(basic);
    const plans = await loadPlans();
    expect(plans.map((p) => p.key).sort()).toEqual(['cimiento', 'ciudadela', 'conjunto-basico', 'estructura', 'torre']);
  });
});
