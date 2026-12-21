import mongoose from 'mongoose';
import { as, organizations } from './helpers/organizations.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import AuditLog from '../src/models/AuditLog.js';
import Client from '../src/models/Client.js';
import CollectionAction from '../src/models/CollectionAction.js';
import Company from '../src/models/Company.js';
import Contract from '../src/models/Contract.js';
import Lot from '../src/models/Lot.js';
import Tenant from '../src/models/Tenant.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import { PERMISSIONS, ROLE_RANK, hasPermission, teamRolesOf } from '../src/config/permissions.js';

// «Ver como»: the superadmin works in a project with the permissions of one of its roles
describe('View as', () => {
  const orgs = organizations('viewas.test');
  const ctx = {};

  /** A session (as() of the helper) that sends the view headers in every call */
  const viewing = (token, { role, companyId, userId }) => Object.fromEntries(Object.entries(as(token)).map(([method, call]) => [
    method, (path) => {
      let req = call(path);
      if (role !== undefined) req = req.set('X-View-As-Role', role);
      if (companyId !== undefined) req = req.set('X-View-As-Company', String(companyId));
      if (userId !== undefined) req = req.set('X-View-As-User', String(userId));
      return req;
    },
  ]));
  const viewAs = (role, { org = ctx.estate, userId } = {}) => viewing(ctx.superadmin.token, { role, companyId: org.companyId, userId });
  const expectRejected = (res) => {
    expect(res.statusCode).toBe(403);
    expect(res.body.data?.code).toBe('VIEW_AS_REJECTED');
  };

  beforeAll(async () => {
    ctx.platform = await orgs.createOrganization('platform');
    ctx.estate = await orgs.createOrganization('estate');
    ctx.other = await orgs.createOrganization('other');
    ctx.complex = await orgs.createOrganization('complex');
    // The type is fixed when the tenant is created: written straight to the database
    await Tenant.collection.updateOne({ _id: new mongoose.Types.ObjectId(ctx.complex.tenantId) }, { $set: { businessType: 'residential_complex' } });
    ctx.superadmin = await orgs.addMember(ctx.platform, 'gerente');
    await User.updateOne({ _id: ctx.superadmin.userId }, { role: 'superadmin' });
    ctx.superadmin.token = generateAccessToken({ accountId: ctx.superadmin.accountId, userId: ctx.superadmin.userId, tenantId: ctx.platform.tenantId, role: 'superadmin' });
    ctx.owner = { token: ctx.estate.token };
    ctx.seller = await orgs.addMember(ctx.estate, 'vendedor');
    ctx.manager = await orgs.addMember(ctx.estate, 'gerente');
    ctx.otherSeller = await orgs.addMember(ctx.other, 'vendedor');

    const scope = { tenantId: ctx.estate.tenantId, companyId: ctx.estate.companyId };
    ctx.sellerClient = await Client.create({ ...scope, name: 'Cliente del asesor', idNumber: '7001', phone: '3000000011', createdBy: ctx.seller.userId });
    ctx.officeClient = await Client.create({ ...scope, name: 'Cliente de oficina', idNumber: '7002', phone: '3000000012' });
  });

  afterAll(async () => {
    const tenantId = { $in: [ctx.platform, ctx.estate, ctx.other, ctx.complex].map((o) => o.tenantId) };
    await Promise.all([Client, CollectionAction, Contract, Lot, AuditLog].map((model) => model.deleteMany({ tenantId })));
    await orgs.cleanup();
  });

  describe('who can use it', () => {
    it('no team role can, with any role it asks for', async () => {
      for (const token of [ctx.owner.token, ctx.manager.token, ctx.seller.token]) {
        for (const role of ['tenant_admin', 'vendedor', 'superadmin']) {
          expectRejected(await viewing(token, { role, companyId: ctx.estate.companyId }).get('/api/companies'));
        }
      }
    });

    it('a token that says superadmin is not enough: the access in the database decides', async () => {
      const forged = generateAccessToken({ accountId: ctx.manager.accountId, userId: ctx.manager.userId, tenantId: ctx.estate.tenantId, role: 'superadmin' });
      expectRejected(await viewing(forged, { role: 'tenant_admin', companyId: ctx.estate.companyId }).get('/api/companies'));
    });

    it('stops working at once when the superadmin access is taken away', async () => {
      expect((await viewAs('contador').get('/api/companies')).statusCode).toBe(200);
      await User.updateOne({ _id: ctx.superadmin.userId }, { role: 'gerente' });
      try {
        expectRejected(await viewAs('contador').get('/api/companies'));
      } finally {
        await User.updateOne({ _id: ctx.superadmin.userId }, { role: 'superadmin' });
      }
    });

    it('only the superadmin lists the people to pick', async () => {
      const url = `/api/platform/view-as?companyId=${ctx.estate.companyId}`;
      const res = await as(ctx.superadmin.token).get(url);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.people).toEqual([{ id: ctx.seller.userId, accountId: ctx.seller.accountId, role: 'vendedor', name: 'Member vendedor' }]);
      expect(res.body.data.tenant).toEqual({ name: expect.any(String), businessType: 'real_estate', activeModules: expect.any(Array) });
      expect((await as(ctx.owner.token).get(url)).statusCode).toBe(403);
      expect((await viewAs('tenant_admin').get(url)).statusCode).toBe(403);
    });
  });

  describe('what can be chosen', () => {
    it('never superadmin, the buyer, an unknown role or an incomplete view', async () => {
      const { companyId } = ctx.estate;
      for (const view of [
        { role: 'superadmin', companyId }, { role: 'cliente', companyId }, { role: 'nada', companyId }, { role: '', companyId },
        { role: 'constructor', companyId }, { role: 'contador' }, { companyId }, { role: 'contador', companyId: 'x' },
        { role: 'contador', companyId: '64b000000000000000000000' }, { userId: ctx.seller.userId },
      ]) expectRejected(await viewing(ctx.superadmin.token, view).get('/api/companies'));
    });

    it('only the roles of the business type of the project', async () => {
      expect(teamRolesOf('residential_complex')).toEqual(['tenant_admin', 'administrador', 'auxiliar_cartera', 'contador']);
      expect(teamRolesOf('real_estate').sort()).toEqual(Object.keys(ROLE_RANK).filter((r) => !['superadmin', 'cliente'].includes(r)).sort());
      for (const role of teamRolesOf('real_estate')) {
        const res = await viewAs(role, { org: ctx.complex }).get('/api/companies');
        if (teamRolesOf('residential_complex').includes(role)) expect(res.statusCode).toBe(200);
        else expectRejected(res);
      }
    });

    it('a person only with their own role, active and assigned to the project', async () => {
      const seen = (role, userId, org) => viewAs(role, { userId, org }).get('/api/companies');
      expect((await seen('vendedor', ctx.seller.userId)).statusCode).toBe(200);
      expectRejected(await seen('ejecutivo_comercial', ctx.seller.userId));
      expectRejected(await seen('gerente', ctx.manager.userId));
      expectRejected(await seen('vendedor', ctx.otherSeller.userId));
      expectRejected(await seen('vendedor', ''));
      await User.updateOne({ _id: ctx.seller.userId }, { status: 'inactive' });
      expectRejected(await seen('vendedor', ctx.seller.userId));
      await User.updateOne({ _id: ctx.seller.userId }, { status: 'active' });
      const assignment = await UserCompany.findOneAndDelete({ userId: ctx.seller.userId }).lean();
      expectRejected(await seen('vendedor', ctx.seller.userId));
      await UserCompany.create(assignment);
    });
  });

  describe('what the view can do', () => {
    // One read per permission, with the permission its route asks for
    const READS = [
      ['/api/clients', PERMISSIONS.CLIENTES_VIEW], ['/api/payments/all', PERMISSIONS.PAGOS_VIEW], ['/api/audit', PERMISSIONS.SYSTEM_AUDIT],
      ['/api/collection-actions', PERMISSIONS.CARTERA_FOLLOWUP], ['/api/complex/units', PERMISSIONS.UNIDADES_VIEW],
    ];

    it.each([['estate', 'real_estate'], ['complex', 'residential_complex']])('answers as each role of the project (%s)', async (key, type) => {
      const org = ctx[key];
      for (const role of teamRolesOf(type)) {
        for (const [path, permission] of READS) {
          const isComplexPath = path.startsWith('/api/complex');
          if (path !== '/api/audit' && isComplexPath !== (type === 'residential_complex')) continue;
          const { statusCode } = await viewAs(role, { org }).get(`${path}?companyId=${org.companyId}`);
          expect([role, path, statusCode]).toEqual([role, path, hasPermission(role, permission, type) ? 200 : 403]);
        }
      }
    });

    it('answers what the real role gets', async () => {
      for (const path of ['/api/clients', '/api/admin-users', '/api/reports/advisors', '/api/platform/plans', '/api/limits']) {
        const url = `${path}?companyId=${ctx.estate.companyId}`;
        const real = await as(ctx.manager.token).get(url);
        const seen = await viewAs('gerente').get(url);
        expect([path, seen.statusCode]).toEqual([path, real.statusCode]);
      }
    });

    it('closes the platform and the tenants to every role', async () => {
      for (const path of ['/api/platform/plans', '/api/platform/superadmins', '/api/tenants/all']) {
        expect((await viewAs('tenant_admin').get(path)).statusCode).toBe(403);
      }
    });

    it('stays in the inmobiliaria of the project', async () => {
      const { companyId, tenantId } = ctx.other;
      expect((await viewAs('tenant_admin').get(`/api/clients?companyId=${companyId}`)).statusCode).toBe(404);
      expect((await viewAs('tenant_admin').get(`/api/clients?companyId=${companyId}&tenantId=${tenantId}`)).statusCode).toBe(404);
      const list = await viewAs('tenant_admin').get(`/api/companies?scope=all&tenantId=${tenantId}`);
      expect(list.body.data.companies.map((c) => String(c._id))).toEqual([ctx.estate.companyId]);
    });

    it('a role that works by project only opens the one of the view', async () => {
      const second = await Company.create({ tenantId: ctx.estate.tenantId, name: 'Segundo', slug: `viewas-second-${Date.now()}` });
      expect((await viewAs('gerente').get(`/api/clients?companyId=${second._id}`)).statusCode).toBe(403);
      expect((await viewAs('tenant_admin').get(`/api/clients?companyId=${second._id}`)).statusCode).toBe(200);
      await Company.deleteOne({ _id: second._id });
    });

    it('never adds what the superadmin cannot do: deleting a project is only for its real owner', async () => {
      expect((await as(ctx.superadmin.token).delete(`/api/companies/${ctx.estate.companyId}`)).statusCode).toBe(403);
      expect((await viewAs('tenant_admin').delete(`/api/companies/${ctx.estate.companyId}`)).statusCode).toBe(403);
      expect((await Company.findById(ctx.estate.companyId)).status).toBe('active');
    });

    it('cannot make anyone superadmin nor touch an Operix account', async () => {
      const res = await viewAs('tenant_admin').put(`/api/admin-users/update/${ctx.manager.userId}?companyId=${ctx.estate.companyId}`).send({ role: 'superadmin' });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect((await User.findById(ctx.manager.userId)).role).toBe('gerente');
    });

    it('lists the banks of the project, and refuses a bad view there too', async () => {
      expect((await viewAs('contador').get(`/api/banks?companyId=${ctx.estate.companyId}&adminView=true`)).statusCode).toBe(200);
      expectRejected(await viewAs('superadmin').get('/api/banks'));
      expectRejected(await viewing(ctx.manager.token, { role: 'tenant_admin', companyId: ctx.estate.companyId }).get('/api/banks'));
    });
  });

  describe('a role that only sees its own records', () => {
    const names = async (session) => (await session.get(`/api/clients?companyId=${ctx.estate.companyId}`)).body.data.clients.map((c) => c.name);

    it('sees those of the chosen person, exactly as they do', async () => {
      expect(await names(viewAs('vendedor', { userId: ctx.seller.userId }))).toEqual(['Cliente del asesor']);
      expect(await names(as(ctx.seller.token))).toEqual(['Cliente del asesor']);
      expect((await names(viewAs('gerente'))).sort()).toEqual(['Cliente de oficina', 'Cliente del asesor']);
    });

    it('sees nothing without a person', async () => {
      await Client.create({ tenantId: ctx.estate.tenantId, companyId: ctx.estate.companyId, name: 'Creado por el superadmin', idNumber: '7003', phone: '3000000013', createdBy: ctx.superadmin.userId });
      for (const role of ['vendedor', 'ejecutivo_comercial', 'agent']) expect(await names(viewAs(role))).toEqual([]);
      await Client.deleteOne({ idNumber: '7003', tenantId: ctx.estate.tenantId });
    });

    it('reserves in the name of the chosen person, and not at all without one', async () => {
      const lot = await Lot.create({ tenantId: ctx.estate.tenantId, companyId: ctx.estate.companyId, manzana: 'V', numero: '1', area: 100, price: 50000000, status: 'disponible' });
      const reserve = (session) => session.post(`/api/lots/${lot._id}/reserve?companyId=${ctx.estate.companyId}`)
        .send({ type: 'separado', clientId: String(ctx.sellerClient._id), amount: 500000, sellerId: '' });
      const refused = await reserve(viewAs('vendedor'));
      expect([refused.statusCode, refused.body.message]).toEqual([400, expect.stringContaining('elige un asesor')]);
      const done = await reserve(viewAs('vendedor', { userId: ctx.seller.userId }));
      expect([done.statusCode, done.body.message]).toEqual([200, done.body.message]);
      expect(String((await Lot.findById(lot._id)).sellerId)).toBe(ctx.seller.userId);
      const entry = await AuditLog.findOne({ targetId: lot._id }).sort({ createdAt: -1 }).lean();
      expect([String(entry.userId), entry.role, entry.viewAs.role, String(entry.viewAs.userId)]).toEqual([ctx.superadmin.accountId, 'superadmin', 'vendedor', ctx.seller.userId]);
    });
  });

  describe('what is recorded', () => {
    it('the audit keeps the real person, their real role and the role of the view', async () => {
      const url = `/api/payment-plan/policy?companyId=${ctx.estate.companyId}`;
      const { body } = await viewAs('gerente').get(url);
      const res = await viewAs('gerente').put(url).send(body.data?.policy || body.data);
      expect(res.statusCode).toBe(200);
      const entry = await AuditLog.findOne({ tenantId: ctx.estate.tenantId, action: 'UPDATE_PAYMENT_PLAN_POLICY' }).sort({ createdAt: -1 }).lean();
      expect(String(entry.userId)).toBe(ctx.superadmin.accountId);
      expect(entry.role).toBe('superadmin');
      expect(entry.viewAs).toEqual({ role: 'gerente' });
    });

    it('a change whose action writes no entry of its own is recorded too, without its data', async () => {
      const url = `/api/admin-users/update/${ctx.manager.userId}?companyId=${ctx.estate.companyId}`;
      const res = await viewAs('tenant_admin').put(url).send({ fullName: 'Otro nombre' });
      expect([res.statusCode, res.body.message]).toEqual([200, res.body.message]);
      let entry = null;
      for (let i = 0; i < 40 && !entry; i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 25); });
        entry = await AuditLog.findOne({ action: 'VIEW_AS_CHANGE', tenantId: ctx.estate.tenantId }).lean();
      }
      expect([entry.role, entry.viewAs.role, String(entry.userId)]).toEqual(['superadmin', 'tenant_admin', ctx.superadmin.accountId]);
      expect(entry.details).toEqual({ method: 'PUT', path: url.split('?')[0] });
    });

    it('the settings of a tenant change as its owner in the view, never those of Operix', async () => {
      expect((await as(ctx.superadmin.token).put('/api/tenants/me').send({ name: 'Cambiado' })).statusCode).toBe(403);
      expect((await viewAs('gerente').put('/api/tenants/me').send({ name: 'Cambiado' })).statusCode).toBe(403);
      expect((await viewAs('tenant_admin').put('/api/tenants/me').send({ name: 'Nombre nuevo' })).statusCode).toBe(200);
      expect((await Tenant.findById(ctx.estate.tenantId)).name).toBe('Nombre nuevo');
      expect((await Tenant.findById(ctx.platform.tenantId)).name).not.toBe('Cambiado');
    });

    it('an entry outside a view has no view', async () => {
      const url = `/api/payment-plan/policy?companyId=${ctx.estate.companyId}`;
      const { body } = await as(ctx.owner.token).get(url);
      await as(ctx.owner.token).put(url).send(body.data?.policy || body.data);
      const entry = await AuditLog.findOne({ tenantId: ctx.estate.tenantId, action: 'UPDATE_PAYMENT_PLAN_POLICY' }).sort({ createdAt: -1 }).lean();
      expect(entry.role).toBe('tenant_admin');
      expect(entry.viewAs).toBeUndefined();
    });

    it('a collection action of the person seen is signed by the real one', async () => {
      const res = await viewAs('vendedor', { userId: ctx.seller.userId }).post(`/api/collection-actions?companyId=${ctx.estate.companyId}`)
        .send({ clientId: String(ctx.sellerClient._id), channel: 'llamada', result: 'no_contesta', notes: 'Prueba' });
      expect(res.statusCode).toBe(201);
      expect(String(res.body.data.createdBy)).toBe(ctx.superadmin.userId);
    });
  });

  describe('leaving it', () => {
    it('without the headers the same session is the superadmin again', async () => {
      await viewAs('vendedor').get('/api/companies');
      expect((await as(ctx.superadmin.token).get('/api/platform/plans')).statusCode).toBe(200);
      expect((await as(ctx.superadmin.token).get('/api/auth/businesses')).statusCode).toBe(200);
    });

    it('the browser may send the headers from the app', async () => {
      const res = await as(ctx.superadmin.token).get('/api/companies').set('Origin', 'http://localhost:3002');
      expect(res.statusCode).toBe(200);
      const { default: request } = await import('supertest');
      const { default: app } = await import('../src/app.js');
      const preflight = await request(app).options('/api/companies').set('Origin', 'http://localhost:3002')
        .set('Access-Control-Request-Method', 'GET').set('Access-Control-Request-Headers', 'x-view-as-role');
      expect(preflight.headers['access-control-allow-headers'].toLowerCase()).toContain('x-view-as-role');
    });
  });
});
