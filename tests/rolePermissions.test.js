import 'dotenv/config';
import { jest } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { PERMISSIONS as P, hasPermission } from '../src/config/permissions.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';

jest.setTimeout(60000);

const ADMINS = ['tenant_admin', 'company_admin', 'administrador'];
const TEAM = [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable', 'ejecutivo_comercial', 'vendedor', 'agent'];
const SELLERS = ['ejecutivo_comercial', 'vendedor', 'agent'];

/**
 * What each role may do, area by area, as agreed with Sebastián on 30 nov 2026 and corrected the same
 * day: where his «Quién hace qué» list and his per-role tables disagreed, «Quién hace qué» wins. Roles left out of a permission's list must not have it.
 */
const EXPECTED = {
  // Inventario
  [P.LOTES_VIEW]: TEAM,
  [P.LOTES_EDIT]: [...ADMINS, 'gerente', 'contador'],
  [P.LOTES_DELETE]: [...ADMINS, 'gerente'],
  [P.LOTES_SALE]: TEAM,
  [P.LOTES_ASSIGN_SELLER]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.LOTES_RELEASE]: [...ADMINS, 'gerente'],
  [P.LOTES_CATALOG]: [...ADMINS, 'gerente', 'contador'],
  // Clientes y contratos
  [P.CLIENTES_VIEW]: TEAM,
  [P.CLIENTES_CREATE]: TEAM,
  [P.CLIENTES_DETAILS]: TEAM,
  [P.CLIENTES_EDIT]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.CLIENTES_EXPORT]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.CLIENTES_DELETE]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera'],
  [P.CONTRATOS_LEGAL]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador'],
  // Pagos
  [P.PAGOS_VIEW]: TEAM,
  [P.PAGOS_APPROVE]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.PAGOS_REJECT]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.PAGOS_CREATE]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  [P.PAGOS_EDIT]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable'],
  // Cartera y cobranza
  [P.CARTERA_DASHBOARD]: TEAM,
  [P.CARTERA_FOLLOWUP]: TEAM,
  [P.CARTERA_EXPORT]: TEAM,
  [P.COBRANZA_CAMPAIGNS]: [...ADMINS, 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'auxiliar_contable'],
  // Comisiones
  [P.COMISIONES_VIEW]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable', ...SELLERS],
  [P.COMISIONES_RADICAR]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable', ...SELLERS],
  [P.COMISIONES_APPROVE]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable'],
  [P.COMISIONES_REJECT]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable'],
  [P.COMISIONES_PAY]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable'],
  [P.COMISIONES_MANAGE]: [...ADMINS, 'gerente', 'contador', 'auxiliar_contable', ...SELLERS],
  // Equipo e importación
  [P.EQUIPO_VIEW]: [...ADMINS, 'gerente', 'jefe_cartera', 'contador'],
  [P.EQUIPO_MANAGE]: [...ADMINS, 'gerente', 'jefe_cartera'],
  [P.EQUIPO_ROLES]: [...ADMINS, 'gerente'],
  [P.EQUIPO_DELETE]: [...ADMINS, 'gerente'],
  [P.IMPORT_MANAGE]: [...ADMINS, 'gerente', 'jefe_cartera', 'contador'],
  // Configuración
  [P.CONFIG_TENANT]: ADMINS,
  [P.BANCOS_MANAGE]: [...ADMINS, 'gerente', 'jefe_cartera', 'contador', 'auxiliar_contable'],
  [P.SYSTEM_AUDIT]: [...ADMINS, 'gerente', 'contador'],
  [P.IA_CHAT]: TEAM,
};

describe('Permissions by role (30 nov 2026)', () => {
  Object.entries(EXPECTED).forEach(([permission, allowed]) => {
    it(`${permission}: ${allowed.length} roles`, () => {
      const actual = TEAM.filter((role) => hasPermission(role, permission));
      expect(actual.sort()).toEqual([...new Set(allowed)].sort());
    });
  });
});

describe('The API enforces each permission by role', () => {
  const stamp = Date.now();
  const password = 'Password123!';
  let org;
  const tokens = {};
  const memberIds = {};
  const fakeId = () => new mongoose.Types.ObjectId().toString();

  const member = async (role) => {
    const account = await UserAccount.create({ email: `${role}.${stamp}@roleperm.test`, passwordHash: password, fullName: `Miembro ${role}`, status: 'active' });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role, status: 'active' });
    await UserCompany.create({ userId: user._id, companyId: org.companyId, tenantId: org.tenantId, role });
    memberIds[role] = String(user._id);
    return generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role, companies: [{ id: org.companyId, role }] });
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@roleperm.test`, password, confirmPassword: password,
      tenantName: `Tenant roleperm ${stamp}`, companyName: `Company roleperm ${stamp}`,
    });
    if (!res.body.success) throw new Error(`Registration failed: ${JSON.stringify(res.body)}`);
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    tokens.tenant_admin = res.body.data.accessToken;
    for (const role of TEAM.filter((r) => r !== 'tenant_admin')) tokens[role] = await member(role);
  });

  afterAll(async () => {
    await UserCompany.deleteMany({ tenantId: org?.tenantId });
    await User.deleteMany({ tenantId: org?.tenantId });
    await Company.deleteMany({ tenantId: org?.tenantId });
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ email: /roleperm\.test$/ });
  });

  const q = () => `companyId=${org.companyId}`;
  // Each route is checked only for its permission: an allowed role gets past it (any answer but 403
  // from the permission check), a role without it gets 403. Unknown ids keep every call harmless.
  const ROUTES = [
    { permission: P.PAGOS_APPROVE, call: (r) => r.put(`/api/payments/${fakeId()}/approve?${q()}`) },
    { permission: P.PAGOS_REJECT, call: (r) => r.put(`/api/payments/${fakeId()}/reject?${q()}`).send({ reason: 'Prueba de permisos' }) },
    { permission: P.PAGOS_EDIT, call: (r) => r.put(`/api/payments/${fakeId()}/edit?${q()}`).send({}) },
    { permission: P.LOTES_SALE, call: (r) => r.post(`/api/lots/${fakeId()}/reserve?${q()}`).send({}) },
    { permission: P.LOTES_RELEASE, call: (r) => r.post(`/api/lots/${fakeId()}/release?${q()}`).send({}) },
    { permission: P.LOTES_ASSIGN_SELLER, call: (r) => r.post(`/api/lots/${fakeId()}/assign-seller?${q()}`).send({}) },
    { permission: P.CLIENTES_CREATE, call: (r) => r.post(`/api/clients?${q()}`).send({}) },
    { permission: P.CLIENTES_EDIT, call: (r) => r.put(`/api/clients/${fakeId()}?${q()}`).send({ name: 'X' }) },
    { permission: P.CLIENTES_EDIT, call: (r) => r.post(`/api/payment-schedule/simulate?${q()}`).send({}) },
    { permission: P.CLIENTES_EXPORT, call: (r) => r.get(`/api/import/export?${q()}`) },
    { permission: P.CLIENTES_DELETE, call: (r) => r.delete(`/api/clients/${fakeId()}?${q()}`) },
    { permission: P.CONTRATOS_LEGAL, call: (r) => r.post(`/api/contracts/${fakeId()}/initial-extension?${q()}`).send({}) },
    { permission: P.COBRANZA_CAMPAIGNS, call: (r) => r.get(`/api/campaigns/policy?${q()}`) },
    { permission: P.COMISIONES_RADICAR, call: (r) => r.post(`/api/commissions/${fakeId()}/radicar?${q()}`).send({}) },
    { permission: P.COMISIONES_MANAGE, call: (r) => r.post(`/api/commission-plans?${q()}`).send({}) },
    { permission: P.EQUIPO_VIEW, call: (r) => r.get('/api/admin-users/all') },
    { permission: P.EQUIPO_DELETE, call: (r) => r.delete(`/api/admin-users/delete/${fakeId()}`) },
    { permission: P.IMPORT_MANAGE, call: (r) => r.post(`/api/import/excel?${q()}`) },
    { permission: P.BANCOS_MANAGE, call: (r) => r.post(`/api/banks?${q()}`).send({}) },
    { permission: P.SYSTEM_AUDIT, call: (r) => r.get(`/api/audit?${q()}`) },
    { permission: P.CONFIG_TENANT, call: (r) => r.put(`/api/payment-plan/policy?${q()}`).send({ initialDeadlineDays: -1 }) },
  ];

  const as = (role, build) => build({
    get: (url) => request(app).get(url).set('Authorization', `Bearer ${tokens[role]}`),
    post: (url) => request(app).post(url).set('Authorization', `Bearer ${tokens[role]}`),
    put: (url) => request(app).put(url).set('Authorization', `Bearer ${tokens[role]}`),
    delete: (url) => request(app).delete(url).set('Authorization', `Bearer ${tokens[role]}`),
  });

  ROUTES.forEach(({ permission, call }, index) => {
    it(`#${index + 1} ${permission}`, async () => {
      const wrong = [];
      for (const role of TEAM) {
        const res = await as(role, call);
        const allowed = EXPECTED[permission].includes(role);
        // A 403 from the permission check says «permiso»; ownership or rank checks after it are another matter
        const blocked = res.status === 403 && /permis/i.test(res.body?.message || '');
        if (allowed === blocked) wrong.push(`${role}: ${res.status} ${res.body?.message || ''}`);
      }
      expect(wrong).toEqual([]);
    });
  });

  it('only roles with EQUIPO_ROLES change someone\'s role; editing the name still works with EQUIPO_MANAGE', async () => {
    const target = memberIds.agent;
    const byJefe = await request(app).put(`/api/admin-users/update/${target}`).set('Authorization', `Bearer ${tokens.jefe_cartera}`).send({ role: 'vendedor' });
    expect(byJefe.status).toBe(403);
    const renamed = await request(app).put(`/api/admin-users/update/${target}`).set('Authorization', `Bearer ${tokens.jefe_cartera}`).send({ fullName: 'Agente Renombrado' });
    expect(renamed.status).toBe(200);
    const byGerente = await request(app).put(`/api/admin-users/update/${target}`).set('Authorization', `Bearer ${tokens.gerente}`).send({ role: 'vendedor' });
    expect(byGerente.status).toBe(200);
    expect(byGerente.body.data?.role || (await User.findById(target)).role).toBe('vendedor');
    await User.updateOne({ _id: target }, { role: 'agent' });
    await UserCompany.updateMany({ userId: target }, { role: 'agent' });
  });

  it('the Gerente removes a member below him; the Jefe de Cartera cannot', async () => {
    const target = memberIds.vendedor;
    const byJefe = await request(app).delete(`/api/admin-users/delete/${target}`).set('Authorization', `Bearer ${tokens.jefe_cartera}`);
    expect(byJefe.status).toBe(403);
    const byGerente = await request(app).delete(`/api/admin-users/delete/${target}`).set('Authorization', `Bearer ${tokens.gerente}`);
    expect(byGerente.status).toBe(200);
  });

  it('only administrators configure the project; the Gerente cannot', async () => {
    const byGerente = await request(app).put(`/api/companies/${org.companyId}`).set('Authorization', `Bearer ${tokens.gerente}`).send({ address: 'Calle de prueba 1' });
    expect(byGerente.status).toBe(403);
    const byAdmin = await request(app).put(`/api/companies/${org.companyId}`).set('Authorization', `Bearer ${tokens.administrador}`).send({ address: 'Calle de prueba 1' });
    expect(byAdmin.status).toBe(200);
  });
});
