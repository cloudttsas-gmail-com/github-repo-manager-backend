import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { protect, checkPermission, checkAnyPermission } from '../src/middleware/auth.js';
import { tenantMiddleware } from '../src/middleware/tenant.js';
import {
  PERMISSIONS as P, ROLE_PERMISSIONS, TEAM_ROLES_BY_TYPE, hasPermission, canAssignRole,
} from '../src/config/permissions.js';

const COMPLEX_PERMISSIONS = [
  'UNIDADES_VIEW', 'UNIDADES_MANAGE', 'COBROS_VIEW', 'COBROS_MANAGE', 'RECAUDOS_VIEW', 'RECAUDOS_MANAGE',
];
const SET_PERMISSIONS = {
  tenant_admin: ['BANCOS_VIEW', 'BANCOS_MANAGE', 'BANCOS_DELETE', 'EQUIPO_VIEW', 'EQUIPO_MANAGE', 'EQUIPO_ROLES', 'EQUIPO_DELETE', 'CONFIG_TENANT', 'SYSTEM_AUDIT', ...COMPLEX_PERMISSIONS],
  contador: ['BANCOS_VIEW', 'EQUIPO_VIEW', 'SYSTEM_AUDIT', 'UNIDADES_VIEW', 'COBROS_VIEW', 'RECAUDOS_VIEW'],
  auxiliar_cartera: ['BANCOS_VIEW', 'UNIDADES_VIEW', 'UNIDADES_MANAGE', 'COBROS_VIEW', 'RECAUDOS_VIEW', 'RECAUDOS_MANAGE'],
};
SET_PERMISSIONS.administrador = SET_PERMISSIONS.tenant_admin;

describe('permissions by business type (pure)', () => {
  it('keeps every role x permission answer when the type is omitted or real_estate', () => {
    for (const role of [...Object.keys(ROLE_PERMISSIONS), 'unknown']) {
      for (const permission of Object.values(P)) {
        const expected = (ROLE_PERMISSIONS[role] || []).includes(permission);
        expect(hasPermission(role, permission)).toBe(expected);
        expect(hasPermission(role, permission, 'real_estate')).toBe(expected);
      }
    }
  });

  it('a residential complex gives each role only its own set', () => {
    for (const role of Object.keys(ROLE_PERMISSIONS).filter((r) => r !== 'superadmin')) {
      const allowed = SET_PERMISSIONS[role] || [];
      for (const permission of Object.values(P)) {
        expect(hasPermission(role, permission, 'residential_complex')).toBe(allowed.includes(permission));
      }
    }
  });

  it('defines the six permissions of a residential complex', () => {
    for (const name of COMPLEX_PERMISSIONS) expect(P[name]).toBe(name);
  });

  it('gives the new permissions to each residential role as the table says', () => {
    const has = (role) => COMPLEX_PERMISSIONS.filter((p) => hasPermission(role, p, 'residential_complex'));
    expect(has('tenant_admin')).toEqual(COMPLEX_PERMISSIONS);
    expect(has('administrador')).toEqual(COMPLEX_PERMISSIONS);
    expect(has('auxiliar_cartera')).toEqual(['UNIDADES_VIEW', 'UNIDADES_MANAGE', 'COBROS_VIEW', 'RECAUDOS_VIEW', 'RECAUDOS_MANAGE']);
    expect(has('contador')).toEqual(['UNIDADES_VIEW', 'COBROS_VIEW', 'RECAUDOS_VIEW']);
    expect(has('vendedor')).toEqual([]);
    expect(has('superadmin')).toEqual(COMPLEX_PERMISSIONS);
  });

  it('no real estate role but superadmin has the new permissions', () => {
    for (const role of Object.keys(ROLE_PERMISSIONS).filter((r) => r !== 'superadmin')) {
      expect({ role, held: COMPLEX_PERMISSIONS.filter((p) => hasPermission(role, p)) }).toEqual({ role, held: [] });
      expect({ role, held: COMPLEX_PERMISSIONS.filter((p) => hasPermission(role, p, 'real_estate')) }).toEqual({ role, held: [] });
    }
  });

  it('answers the examples of the brief', () => {
    expect(hasPermission('tenant_admin', P.LOTES_VIEW, 'residential_complex')).toBe(false);
    expect(hasPermission('administrador', P.EQUIPO_MANAGE, 'residential_complex')).toBe(true);
    expect(hasPermission('gerente', P.CONFIG_TENANT, 'residential_complex')).toBe(false);
    expect(hasPermission('superadmin', P.LOTES_VIEW, 'residential_complex')).toBe(true);
  });

  it('lists the team roles of a residential complex', () => {
    expect(TEAM_ROLES_BY_TYPE.residential_complex).toEqual(['tenant_admin', 'administrador', 'auxiliar_cartera', 'contador']);
  });

  it('canAssignRole only hands out the roles of the type, also to a superadmin', () => {
    expect(canAssignRole('tenant_admin', 'vendedor', 'residential_complex')).toBe(false);
    expect(canAssignRole('tenant_admin', 'contador', 'residential_complex')).toBe(true);
    expect(canAssignRole('administrador', 'tenant_admin', 'residential_complex')).toBe(false);
    expect(canAssignRole('administrador', 'contador', 'residential_complex')).toBe(true);
    expect(canAssignRole('superadmin', 'vendedor', 'residential_complex')).toBe(false);
    expect(canAssignRole('superadmin', 'contador', 'residential_complex')).toBe(true);
  });

  it('canAssignRole is unchanged for real estate', () => {
    expect(canAssignRole('tenant_admin', 'vendedor')).toBe(true);
    expect(canAssignRole('tenant_admin', 'vendedor', 'real_estate')).toBe(true);
    expect(canAssignRole('superadmin', 'gerente')).toBe(true);
    expect(canAssignRole('administrador', 'tenant_admin')).toBe(false);
  });
});

describe('permissions by business type (API)', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];

  const makeMember = async (tenant, key, role) => {
    const account = await UserAccount.create({
      email: `${key}.${stamp}@btperm.test`, passwordHash: 'Password123!', fullName: `Member ${key}`,
    });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role });
    const token = generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role });
    return { account, user, token };
  };

  beforeAll(async () => {
    // The first request opens the database connection
    await request(app).get('/api/health');
    ctx.residential = await Tenant.create({ name: `Residential ${stamp}`, businessType: 'residential_complex', status: 'active' });
    ctx.realEstate = await Tenant.create({ name: `Real estate ${stamp}`, status: 'active' });
    tenantIds.push(ctx.residential._id, ctx.realEstate._id);
    ctx.resAdmin = await makeMember(ctx.residential, 'resadmin', 'tenant_admin');
    ctx.resAccountant = await makeMember(ctx.residential, 'resaccountant', 'contador');
    ctx.resSeller = await makeMember(ctx.residential, 'resseller', 'vendedor');
    ctx.reAdmin = await makeMember(ctx.realEstate, 'readmin', 'tenant_admin');
    ctx.root = await makeMember(ctx.realEstate, 'root', 'superadmin');
  });

  afterAll(async () => {
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  const body = (key, role) => ({ fullName: `New ${key}`, email: `new.${key}.${stamp}@btperm.test`, password: 'Password123!', role });
  const auth = (member) => ({ Authorization: `Bearer ${member.token}` });

  it('POST refuses a role outside the list in a residential tenant', async () => {
    const res = await request(app).post('/api/admin-users/create').set(auth(ctx.resAdmin)).send(body('a', 'vendedor'));
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toBe('No puedes asignar ese rol');
    expect(await UserAccount.findOne({ email: `new.a.${stamp}@btperm.test` })).toBeNull();
  });

  it('POST accepts a role of the list in a residential tenant', async () => {
    const res = await request(app).post('/api/admin-users/create').set(auth(ctx.resAdmin)).send(body('b', 'contador'));
    expect(res.statusCode).toBe(201);
  });

  it('PUT refuses a role outside the list in a residential tenant', async () => {
    const res = await request(app).put(`/api/admin-users/update/${ctx.resAccountant.user._id}`)
      .set(auth(ctx.resAdmin)).send({ role: 'vendedor' });
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toBe('No puedes asignar ese rol');
    expect((await User.findById(ctx.resAccountant.user._id)).role).toBe('contador');
  });

  it('a superadmin with the residential tenant selected is refused too', async () => {
    const post = await request(app).post('/api/admin-users/create').set(auth(ctx.root))
      .send({ ...body('c', 'vendedor'), tenantId: String(ctx.residential._id) });
    expect(post.statusCode).toBe(403);
    expect(post.body.message).toBe('No puedes asignar ese rol');
    const put = await request(app).put(`/api/admin-users/update/${ctx.resAccountant.user._id}?tenantId=${ctx.residential._id}`)
      .set(auth(ctx.root)).send({ role: 'vendedor' });
    expect(put.statusCode).toBe(403);
    expect(put.body.message).toBe('No puedes asignar ese rol');
  });

  it('a residential tenant_admin is refused a real estate permission on a route, a real estate one is not', async () => {
    const res = await request(app).get('/api/transactions').set(auth(ctx.resAdmin));
    expect(res.statusCode).toBe(403);
    const realEstate = await request(app).get('/api/transactions').set(auth(ctx.reAdmin));
    expect(realEstate.statusCode).not.toBe(403);
  });

  // Called directly, so the answer does not depend on what a route does besides the permission
  const run = (middleware, businessType) => {
    const req = { user: { role: 'tenant_admin', businessType } };
    return new Promise((resolve) => middleware(req, {}, resolve));
  };

  it('checkPermission answers by the business type in req.user', async () => {
    expect(await run(checkPermission(P.LOTES_VIEW), 'residential_complex')).toMatchObject({ statusCode: 403 });
    expect(await run(checkPermission(P.LOTES_VIEW), 'real_estate')).toBeUndefined();
    expect(await run(checkPermission(P.LOTES_VIEW), undefined)).toBeUndefined();
    expect(await run(checkPermission(P.EQUIPO_VIEW), 'residential_complex')).toBeUndefined();
  });

  it('checkAnyPermission answers by the business type in req.user', async () => {
    expect(await run(checkAnyPermission([P.LOTES_VIEW]), 'residential_complex')).toMatchObject({ statusCode: 403 });
    expect(await run(checkAnyPermission([P.LOTES_VIEW]), 'real_estate')).toBeUndefined();
    expect(await run(checkAnyPermission([P.LOTES_VIEW, P.EQUIPO_VIEW]), 'residential_complex')).toBeUndefined();
  });

  it('real estate keeps assigning its roles', async () => {
    const res = await request(app).post('/api/admin-users/create').set(auth(ctx.reAdmin)).send(body('d', 'vendedor'));
    expect(res.statusCode).toBe(201);
  });

  it('protect puts the business type of the tenant in req.user', async () => {
    for (const [member, type] of [[ctx.resAdmin, 'residential_complex'], [ctx.reAdmin, 'real_estate']]) {
      const req = { headers: { authorization: `Bearer ${member.token}` }, cookies: {} };
      const err = await new Promise((resolve) => protect(req, {}, resolve));
      expect(err).toBeUndefined();
      expect(req.user.businessType).toBe(type);
    }
  });

  it('protect still answers 401 with the same message when the access is deactivated', async () => {
    await User.updateOne({ _id: ctx.resSeller.user._id }, { status: 'inactive' });
    const req = { headers: { authorization: `Bearer ${ctx.resSeller.token}` }, cookies: {} };
    const err = await new Promise((resolve) => protect(req, {}, resolve));
    expect(err.statusCode).toBe(401);
    expect(err.message).toBe('Tu acceso a esta empresa está desactivado');
  });

  it('tenantMiddleware replaces it with the type of the resolved tenant', async () => {
    const req = {
      query: { tenantId: String(ctx.residential._id) }, body: {},
      user: { role: 'superadmin', tenantId: ctx.realEstate._id, businessType: 'real_estate' },
    };
    const err = await new Promise((resolve) => tenantMiddleware(req, {}, resolve));
    expect(err).toBeUndefined();
    expect(req.user.businessType).toBe('residential_complex');
  });
});
