import 'dotenv/config';
import { jest } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

// No R2 in tests
jest.unstable_mockModule('../src/utils/storage.js', () => ({
  buildObjectKey: (folder) => `${folder}/test`,
  uploadToR2: async (file, folder) => `https://files.test/${folder}/test.pdf`,
  deleteFromR2: async () => {},
  default: {},
}));
const { default: app } = await import('../src/app.js');
const {
  evaluateProject, evaluateContractLegalFollowUp, runLegalRequirementRound, resolveLegalRule, resolveRecipients,
  DEFAULT_RECIPIENT_ROLES, overdueText,
} = await import('../src/services/legalFollowUp.service.js');
const { DEFAULT_TEMPLATES, TEMPLATE_TRIGGERS } = await import('../src/services/whatsappTemplates.service.js');
const { whatsappService } = await import('../src/services/whatsapp.service.js');
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import AuditLog from '../src/models/AuditLog.js';

// The daily round walks every project in the shared test database: slower in a full run
jest.setTimeout(30000);

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@legalreq.test`;
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);
const isoDay = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Tenant legalreq ${name} ${stamp}`, companyName: `Company legalreq ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role, { key = role, phone } = {}) => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set(auth(owner.token))
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${key}`, email: email(key), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  if (phone) await UserAccount.updateOne({ email: email(key) }, { phone });
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(key), password });
  const account = await UserAccount.findOne({ email: email(key) });
  const user = await User.findOne({ tenantId: owner.tenantId, accountId: account._id });
  return { token: login.body.data.accessToken, userId: String(user._id), name: `Member ${key}` };
};

describe('«Alarma: para requerimiento»', () => {
  let a;
  let b;
  let jefe;
  let auxiliar;
  let contador;
  let vendedor;
  let otherVendedor;
  let gerente;
  let inactive;
  let counter = 0;
  const scope = () => ({ tenantId: a.tenantId, companyId: a.companyId });

  /** A sold lot with `overdue` overdue ordinary quotas (the oldest `oldestDays` ago) and two future ones. */
  const contractWith = async ({ overdue = 3, oldestDays = 100, status = 'ACTIVO', sellerId, project = a, extra = [] } = {}) => {
    counter += 1;
    const base = { tenantId: project.tenantId, companyId: project.companyId };
    const client = await Client.create({ ...base, name: `Comprador ${counter}`, idNumber: `LR${stamp}${counter}`, phone: '3009998877' });
    const lot = await Lot.create({ ...base, lotNumber: `L${counter}`, manzana: 'M1', area: 100, price: 10000000, status: 'vendido', sellerId });
    const contract = await Contract.create({
      ...base, client: client._id, lot: lot._id, totalValue: 10000000, contractDate: daysFromNow(-200), status, sellerId,
    });
    const quotas = [{ ...base, contract: contract._id, type: 'inicial', number: 1, value: 2000000, amountPaid: 2000000, status: 'pagado', dueDate: daysFromNow(-180) }];
    for (let i = 0; i < overdue; i += 1) {
      quotas.push({ ...base, contract: contract._id, type: 'normal', number: i + 1, value: 1000000, status: 'mora', dueDate: daysFromNow(-oldestDays + i * 30) });
    }
    quotas.push({ ...base, contract: contract._id, type: 'normal', number: overdue + 1, value: 1000000, status: 'pendiente', dueDate: daysFromNow(20) });
    quotas.push(...extra.map((q) => ({ ...base, contract: contract._id, ...q })));
    const saved = await Quota.insertMany(quotas);
    return { client, lot, contract, quotas: saved };
  };
  const reload = (contract) => Contract.findById(contract._id).lean();

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    jefe = await createMember(a, 'jefe_cartera', { phone: '3001110001' });
    auxiliar = await createMember(a, 'auxiliar_cartera', { phone: '3001110002' });
    contador = await createMember(a, 'contador');
    vendedor = await createMember(a, 'vendedor', { phone: '3001110003' });
    otherVendedor = await createMember(a, 'vendedor', { key: 'vendedor2', phone: '3001110004' });
    gerente = await createMember(a, 'gerente', { phone: '3001110005' });
    inactive = await createMember(a, 'auxiliar_contable', { key: 'inactive' });
    await User.updateOne({ _id: inactive.userId }, { status: 'inactive' });
  });

  afterAll(async () => {
    const tenantIds = [a?.tenantId, b?.tenantId].filter(Boolean);
    await PaymentAttempt.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /legalreq\.test$/ });
  });

  // Each test starts from a clean project: no contracts in follow-up, default settings
  beforeEach(async () => {
    await Contract.updateMany(scope(), { $unset: { legalFollowUp: 1 } });
    await Company.updateOne({ _id: a.companyId }, { $unset: { legalRequirementRule: 1, legalRequirementRecipients: 1, legalRequirementRunDay: 1, integrations: 1 } });
    await Contract.updateMany(scope(), { status: 'TERMINADO' });
  });

  describe('settings', () => {
    it('defaults: on, 3 overdue quotas, no days; the cartera, contabilidad, commercial and gerencia roles, everyone', async () => {
      expect(resolveLegalRule({})).toEqual({ enabled: true, overdueQuotas: 3, overdueDays: null });
      expect(DEFAULT_RECIPIENT_ROLES).toEqual(['auxiliar_cartera', 'jefe_cartera', 'contador', 'auxiliar_contable', 'ejecutivo_comercial', 'vendedor', 'gerente']);
      const { roles, perRole } = resolveRecipients({});
      expect(roles).toEqual(DEFAULT_RECIPIENT_ROLES);
      expect(Object.values(perRole).every((v) => v === 'all')).toBe(true);

      const res = await request(app).get(`/api/legal-requirement/settings?companyId=${a.companyId}`).set(auth(a.token));
      expect(res.statusCode).toBe(200);
      expect(res.body.data.rule).toEqual({ enabled: true, overdueQuotas: 3, overdueDays: null });
      expect(res.body.data.roleOptions.find((r) => r.role === 'auxiliar_cartera').label).toBe('Auxiliar de cartera');
      // Active people of the project only, without their phone
      const team = res.body.data.team;
      expect(team.some((m) => m._id === jefe.userId && m.whatsapp === true)).toBe(true);
      expect(team.some((m) => m._id === inactive.userId)).toBe(false);
      expect(team.every((m) => m.phone === undefined)).toBe(true);
    });

    it('only project configuration (CONFIG_TENANT) reads or changes it', async () => {
      const read = await request(app).get(`/api/legal-requirement/settings?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(read.statusCode).toBe(403);
      const write = await request(app).put(`/api/legal-requirement/settings?companyId=${a.companyId}`).set(auth(jefe.token)).send({ rule: { overdueQuotas: 2 } });
      expect(write.statusCode).toBe(403);
      const evaluate = await request(app).post(`/api/legal-requirement/evaluate?companyId=${a.companyId}`).set(auth(vendedor.token));
      expect(evaluate.statusCode).toBe(403);
    });

    it('saves the rule and specific people per role, and refuses bad values', async () => {
      const put = (body) => request(app).put(`/api/legal-requirement/settings?companyId=${a.companyId}`).set(auth(a.token)).send(body);
      expect((await put({ rule: { overdueQuotas: 0 } })).statusCode).toBe(400);
      expect((await put({ rule: { overdueDays: 'x' } })).statusCode).toBe(400);
      expect((await put({ recipients: { roles: ['cliente'] } })).statusCode).toBe(400);
      // Someone of another role cannot be picked for vendedor
      expect((await put({ recipients: { roles: ['vendedor'], perRole: { vendedor: [jefe.userId] } } })).statusCode).toBe(400);
      expect((await put({ recipients: { roles: ['vendedor'], perRole: { vendedor: [] } } })).statusCode).toBe(400);

      const ok = await put({ rule: { enabled: true, overdueQuotas: 2, overdueDays: 45 }, recipients: { roles: ['jefe_cartera', 'vendedor'], perRole: { jefe_cartera: 'all', vendedor: [vendedor.userId] } } });
      expect(ok.statusCode).toBe(200);
      expect(ok.body.data.rule).toEqual({ enabled: true, overdueQuotas: 2, overdueDays: 45 });
      expect(ok.body.data.recipients).toEqual({ roles: ['jefe_cartera', 'vendedor'], perRole: { jefe_cartera: 'all', vendedor: [vendedor.userId] } });
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'UPDATE_LEGAL_REQUIREMENT_SETTINGS' })).toBeGreaterThan(0);

      // overdueDays can go back to empty
      const cleared = await put({ rule: { overdueDays: null } });
      expect(cleared.body.data.rule.overdueDays).toBeNull();
    });
  });

  describe('evaluation', () => {
    it('3 overdue quotas: para_requerimiento (auto) with one alert; a second run alerts nobody', async () => {
      const { contract } = await contractWith({ overdue: 3 });
      const below = await contractWith({ overdue: 2 });
      const first = await evaluateProject(scope());
      expect(first.triggered).toBe(1);

      const saved = await reload(contract);
      expect(saved.legalFollowUp).toMatchObject({ stage: 'para_requerimiento', triggeredBy: 'auto', overdueQuotasAtTrigger: 3 });
      expect(saved.legalFollowUp.history).toHaveLength(1);
      expect(saved.legalFollowUp.history[0]).toMatchObject({ stage: 'para_requerimiento', auto: true, overdueQuotas: 3 });
      // Default recipients: active people of the default roles in the project (not the inactive one, not the owner);
      // the commercial roles only for their own sales, and this contract has no seller
      const told = saved.legalFollowUp.alerts.map((r) => String(r.userId)).sort();
      expect(told).toEqual([jefe, auxiliar, contador, gerente].map((m) => m.userId).sort());
      expect((await reload(below.contract)).legalFollowUp).toBeUndefined();

      const second = await evaluateProject(scope());
      expect(second.triggered).toBe(0);
      const again = await reload(contract);
      expect(again.legalFollowUp.history).toHaveLength(1);
      expect(String(again.legalFollowUp.alertedAt)).toBe(String(saved.legalFollowUp.alertedAt));
    });

    it('overdueDays fires first when set: 1 quota 50 days late with a 45-day rule', async () => {
      await Company.updateOne({ _id: a.companyId }, { legalRequirementRule: { overdueDays: 45 } });
      const late = await contractWith({ overdue: 1, oldestDays: 50 });
      const recent = await contractWith({ overdue: 1, oldestDays: 10 });
      await evaluateProject(scope());
      expect((await reload(late.contract)).legalFollowUp.stage).toBe('para_requerimiento');
      expect((await reload(recent.contract)).legalFollowUp).toBeUndefined();
      expect(overdueText({ overdueQuotas: 1, daysLate: 50 }, { overdueQuotas: 3 })).toBe('1 cuota vencida con 50 días de mora');
    });

    it('terminated contracts, cancelled quotas and paid quotas never count; a disabled rule sets nothing', async () => {
      const terminated = await contractWith({ overdue: 4, status: 'TERMINADO' });
      const cancelled = await contractWith({ overdue: 1, extra: [
        { type: 'normal', number: 10, value: 1000000, status: 'anulada', dueDate: daysFromNow(-90) },
        { type: 'normal', number: 11, value: 1000000, status: 'anulada', dueDate: daysFromNow(-60) },
        { type: 'normal', number: 12, value: 1000000, amountPaid: 1000000, status: 'pagado', dueDate: daysFromNow(-30) },
      ] });
      await evaluateProject(scope());
      expect((await reload(terminated.contract)).legalFollowUp).toBeUndefined();
      expect((await reload(cancelled.contract)).legalFollowUp).toBeUndefined();

      await Company.updateOne({ _id: a.companyId }, { legalRequirementRule: { enabled: false } });
      const behind = await contractWith({ overdue: 5 });
      expect((await evaluateProject(scope())).triggered).toBe(0);
      expect((await reload(behind.contract)).legalFollowUp).toBeUndefined();
    });

    it('initial quotas count as overdue too', async () => {
      const { contract } = await contractWith({ overdue: 1, extra: [
        { type: 'inicial', number: 2, value: 500000, amountPaid: 100000, status: 'mora', dueDate: daysFromNow(-150) },
        { type: 'inicial', number: 3, value: 500000, status: 'mora', dueDate: daysFromNow(-120) },
      ] });
      await evaluateProject(scope());
      expect((await reload(contract)).legalFollowUp.overdueQuotasAtTrigger).toBe(3);
    });

    it('auto para_requerimiento clears itself when the contract gets current; later stages never do', async () => {
      const auto = await contractWith({ overdue: 3 });
      const sent = await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      await Contract.updateOne({ _id: sent.contract._id }, { 'legalFollowUp.stage': 'requerimiento_enviado' });
      // Both pay two of their overdue quotas
      for (const { quotas } of [auto, sent]) {
        const overdue = quotas.filter((q) => q.status === 'mora').slice(0, 2);
        await Quota.updateMany({ _id: { $in: overdue.map((q) => q._id) } }, { status: 'pagado', amountPaid: 1000000 });
      }
      const result = await evaluateProject(scope());
      expect(result.cleared).toBe(1);
      const cleared = await reload(auto.contract);
      expect(cleared.legalFollowUp.stage).toBeNull();
      expect(cleared.legalFollowUp.history.at(-1)).toMatchObject({ stage: null, from: 'para_requerimiento', auto: true, note: 'Se puso al día' });
      expect((await reload(sent.contract)).legalFollowUp.stage).toBe('requerimiento_enviado');

      // Falling behind again later is a new trigger with a new alert
      await Quota.updateMany({ contract: auto.contract._id, status: 'pagado', type: 'normal' }, { status: 'mora', amountPaid: 0 });
      expect((await evaluateProject(scope())).triggered).toBe(1);
      expect((await reload(auto.contract)).legalFollowUp.history).toHaveLength(3);
    });

    it('a manual para_requerimiento is not cleared automatically', async () => {
      const { contract, quotas } = await contractWith({ overdue: 1 });
      const res = await request(app).put(`/api/contracts/${contract._id}/legal-follow-up?companyId=${a.companyId}`)
        .set(auth(jefe.token)).send({ stage: 'para_requerimiento', note: 'Lo pide jurídico' });
      expect(res.statusCode).toBe(200);
      await Quota.updateMany({ _id: { $in: quotas.map((q) => q._id) } }, { status: 'pagado', amountPaid: 1000000 });
      await evaluateProject(scope());
      expect((await reload(contract)).legalFollowUp).toMatchObject({ stage: 'para_requerimiento', triggeredBy: 'manual' });
    });

    it('two rounds at once alert only once', async () => {
      const { contract } = await contractWith({ overdue: 3 });
      const [x, y] = await Promise.all([evaluateProject(scope()), evaluateProject(scope())]);
      expect(x.triggered + y.triggered).toBe(1);
      expect((await reload(contract)).legalFollowUp.history).toHaveLength(1);
    });

    it('the daily round runs each project once per Bogotá day', async () => {
      const { contract } = await contractWith({ overdue: 3 });
      const noon = new Date(`${isoDay(new Date())}T12:00:00-05:00`);
      await Company.updateMany({ _id: { $ne: a.companyId } }, { legalRequirementRunDay: isoDay(noon) });
      const first = await runLegalRequirementRound(noon);
      expect(first.triggered).toBeGreaterThanOrEqual(1);
      expect((await reload(contract)).legalFollowUp.stage).toBe('para_requerimiento');
      expect((await Company.findById(a.companyId)).legalRequirementRunDay).toBe(isoDay(noon));
      const second = await runLegalRequirementRound(noon);
      expect(second.projects).toBe(0);
      // Before 7:00 nothing runs
      const early = await runLegalRequirementRound(new Date(`${isoDay(new Date())}T05:00:00-05:00`));
      expect(early.projects).toBe(0);
    });
  });

  describe('alerts', () => {
    it('specific people per role; only active members of this project', async () => {
      await Company.updateOne({ _id: a.companyId }, {
        legalRequirementRecipients: { roles: ['vendedor', 'auxiliar_contable', 'tenant_admin'], perRole: { vendedor: [otherVendedor.userId] } },
      });
      const { contract } = await contractWith({ overdue: 3, sellerId: otherVendedor.userId });
      await evaluateProject(scope());
      const alerts = (await reload(contract)).legalFollowUp.alerts;
      const ownerUser = await User.findOne({ tenantId: a.tenantId, role: 'tenant_admin' });
      expect(alerts.map((r) => String(r.userId)).sort()).toEqual([otherVendedor.userId, String(ownerUser._id)].sort());
    });

    it('commercial roles are only told about their own sales, with «Todos» or picked by name', async () => {
      const ejecutivo = await createMember(a, 'ejecutivo_comercial', { key: 'ejecutivo', phone: '3001110006' });
      const mine = await contractWith({ overdue: 3, sellerId: vendedor.userId });
      const ejecutivoSale = await contractWith({ overdue: 3, sellerId: ejecutivo.userId });
      const nobodys = await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      const told = async ({ contract }) => (await reload(contract)).legalFollowUp.alerts.map((r) => String(r.userId));

      const toMine = await told(mine);
      expect(toMine).toContain(vendedor.userId);
      expect(toMine).not.toContain(otherVendedor.userId);
      expect(toMine).not.toContain(ejecutivo.userId);
      // Other roles are told about every contract
      expect(toMine).toEqual(expect.arrayContaining([jefe.userId, gerente.userId]));
      const toEjecutivo = await told(ejecutivoSale);
      expect(toEjecutivo).toContain(ejecutivo.userId);
      expect(toEjecutivo).not.toContain(vendedor.userId);
      const toNobody = await told(nobodys);
      expect(toNobody).not.toEqual(expect.arrayContaining([vendedor.userId]));
      expect(toNobody).not.toContain(ejecutivo.userId);
      expect(toNobody).toContain(jefe.userId);

      // Picked by name: still only their own sales
      await Contract.updateMany(scope(), { $unset: { legalFollowUp: 1 } });
      await Company.updateOne({ _id: a.companyId }, {
        legalRequirementRecipients: { roles: ['vendedor', 'jefe_cartera'], perRole: { vendedor: [vendedor.userId, otherVendedor.userId] } },
      });
      const otherSale = await contractWith({ overdue: 3, sellerId: otherVendedor.userId });
      await evaluateProject(scope());
      expect((await told(otherSale)).sort()).toEqual([otherVendedor.userId, jefe.userId].sort());
      expect((await told(mine)).sort()).toEqual([vendedor.userId, jefe.userId].sort());
      await User.updateOne({ _id: ejecutivo.userId }, { status: 'inactive' });
    });

    it('WhatsApp from the project number with operix_alerta_requerimiento, to the team only; failures are reported, not thrown', async () => {
      await Company.updateOne({ _id: a.companyId }, {
        integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 't', whatsappPhoneId: `project-${stamp}`, whatsappWabaId: 'w' },
        legalRequirementRecipients: { roles: ['jefe_cartera', 'auxiliar_cartera', 'contador'] },
      });
      const calls = [];
      const spy = jest.spyOn(whatsappService, 'sendTemplateMessage').mockImplementation(async (account, to, name, language, components) => {
        calls.push({ phoneNumberId: account.phoneNumberId, to, name, components });
        if (to === auxiliar.phone || to === '3001110002') throw new Error('Template not approved');
        return { messages: [{ id: 'wamid.ok' }] };
      });
      const saved = process.env.ENABLE_NOTIFICATIONS;
      process.env.ENABLE_NOTIFICATIONS = 'true';
      try {
        const { contract, client } = await contractWith({ overdue: 3 });
        const result = await evaluateProject(scope());
        expect(result.triggered).toBe(1);
        // Never to the buyer, never from another number
        expect(calls.map((c) => c.to).sort()).toEqual(['3001110001', '3001110002']);
        expect(calls.every((c) => c.phoneNumberId === `project-${stamp}` && c.name === 'operix_alerta_requerimiento')).toBe(true);
        const jefeCall = calls.find((c) => c.to === '3001110001');
        const values = jefeCall.components[0].parameters.map((p) => p.text);
        expect(values[0]).toBe('Member jefe_cartera');
        expect(values[1]).toBe(client.name);
        expect(values[2]).toMatch(/^el lote L\d+ de la manzana M1 en el proyecto /);
        expect(values[3]).toBe('3 cuotas vencidas');
        expect(jefeCall.components[1].parameters[0].text).toBe(`${client._id}/contracts/${contract._id}`);

        const alerts = (await reload(contract)).legalFollowUp.alerts;
        const by = (m) => alerts.find((r) => String(r.userId) === m.userId);
        expect(by(jefe).whatsapp).toBe('sent');
        expect(by(auxiliar).whatsapp).toBe('failed');
        expect(by(auxiliar).error).toMatch(/Template not approved/);
        // No mobile: in Operix only
        expect(by(contador).whatsapp).toBe('missing');
      } finally {
        process.env.ENABLE_NOTIFICATIONS = saved;
        spy.mockRestore();
      }
    });

    it('the template is in the project catalog, UTILITY, for the team', () => {
      expect(DEFAULT_TEMPLATES.operix_alerta_requerimiento.category).toBe('UTILITY');
      const bodyText = DEFAULT_TEMPLATES.operix_alerta_requerimiento.components({ agency: 'X' }).find((c) => c.type === 'BODY').text;
      expect(bodyText).toContain('pasa a requerimiento');
      expect(TEMPLATE_TRIGGERS.operix_alerta_requerimiento.to).toMatch(/Equipo/);
    });

    it('in-app: a Pendientes row for each recipient until they open the list', async () => {
      await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      const pending = async (member) => {
        const res = await request(app).get(`/api/dashboard/pending?companyId=${a.companyId}`).set(auth(member.token));
        return res.body.data.items.find((i) => i.key === 'legal_requirement_alerts');
      };
      expect((await pending(jefe)).count).toBe(1);
      const seen = await request(app).post(`/api/legal-requirement/alerts/seen?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(seen.body.data.seen).toBe(1);
      expect((await pending(jefe)).count).toBe(0);
      expect((await pending(auxiliar)).count).toBe(1);
    });
  });

  describe('manual stages', () => {
    const move = (contract, body, token = jefe.token) => request(app)
      .put(`/api/contracts/${contract._id}/legal-follow-up?companyId=${a.companyId}`).set(auth(token)).send(body);

    it('roles that manage contracts (CONTRATOS_LEGAL) move it with date, note and document; sellers cannot', async () => {
      const { contract } = await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      expect((await move(contract, { stage: 'requerimiento_enviado' }, vendedor.token)).statusCode).toBe(403);
      expect((await move(contract, { stage: 'otra' })).statusCode).toBe(400);
      expect((await move(contract, { stage: 'para_requerimiento' })).statusCode).toBe(400);
      expect((await move(contract, { stage: 'requerimiento_enviado', date: isoDay(daysFromNow(3)) })).statusCode).toBe(400);

      const res = await request(app).put(`/api/contracts/${contract._id}/legal-follow-up?companyId=${a.companyId}`)
        .set(auth(auxiliar.token))
        .field('stage', 'requerimiento_enviado').field('date', isoDay(daysFromNow(-1))).field('note', 'Carta enviada por correo certificado')
        .attach('document', Buffer.from('%PDF-1.4 test'), { filename: 'requerimiento.pdf', contentType: 'application/pdf' });
      expect(res.statusCode).toBe(200);
      const saved = await reload(contract);
      expect(saved.legalFollowUp.stage).toBe('requerimiento_enviado');
      expect(saved.legalFollowUp.triggeredBy).toBe('auto');
      expect(saved.legalFollowUp.history.at(-1)).toMatchObject({
        stage: 'requerimiento_enviado', from: 'para_requerimiento', auto: false, note: 'Carta enviada por correo certificado',
        documentUrl: 'https://files.test/contracts/test.pdf', byRole: 'auxiliar_cartera',
      });
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'UPDATE_LEGAL_FOLLOW_UP', targetId: contract._id })).toBe(1);

      expect((await move(contract, { stage: 'plazo_vencido' })).statusCode).toBe(200);
      expect((await move(contract, { stage: 'terminacion_pendiente' })).statusCode).toBe(200);
      expect((await reload(contract)).legalFollowUp.history.map((h) => h.stage))
        .toEqual(['para_requerimiento', 'requerimiento_enviado', 'plazo_vencido', 'terminacion_pendiente']);
    });

    it('clearing by hand needs a note and holds the round until the contract gets current', async () => {
      const { contract, quotas } = await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      expect((await move(contract, { stage: null })).statusCode).toBe(400);
      expect((await move(contract, { stage: null, note: 'Acuerdo de pago firmado' })).statusCode).toBe(200);
      let saved = await reload(contract);
      expect(saved.legalFollowUp).toMatchObject({ stage: null, holdUntilCurrent: true });

      expect((await evaluateProject(scope())).triggered).toBe(0);
      expect((await reload(contract)).legalFollowUp.stage).toBeNull();

      // Gets current: the hold goes; falling behind again triggers once more
      const overdue = quotas.filter((q) => q.status === 'mora');
      await Quota.updateMany({ _id: { $in: overdue.map((q) => q._id) } }, { status: 'pagado', amountPaid: 1000000 });
      expect((await evaluateProject(scope())).released).toBe(1);
      await Quota.updateMany({ _id: { $in: overdue.map((q) => q._id) } }, { status: 'mora', amountPaid: 0 });
      expect((await evaluateProject(scope())).triggered).toBe(1);
      saved = await reload(contract);
      expect(saved.legalFollowUp.stage).toBe('para_requerimiento');
    });

    it('a terminated contract or one of another inmobiliaria cannot be moved', async () => {
      const terminated = await contractWith({ overdue: 3, status: 'TERMINADO' });
      expect((await move(terminated.contract, { stage: 'para_requerimiento' })).statusCode).toBe(409);
      const foreign = await contractWith({ overdue: 3, project: b });
      expect((await move(foreign.contract, { stage: 'para_requerimiento' })).statusCode).toBe(404);
    });
  });

  describe('payments', () => {
    it('a manual payment that brings it under the rule clears the auto stage at once', async () => {
      const { contract, quotas } = await contractWith({ overdue: 3 });
      await evaluateProject(scope());
      const first = quotas.find((q) => q.status === 'mora');
      const res = await request(app).post(`/api/payments/manual?companyId=${a.companyId}`).set(auth(a.token))
        .send({ quotaId: String(first._id), amount: 1000000, paymentMethod: 'Efectivo', paymentDate: isoDay(new Date()) });
      expect(res.statusCode).toBe(200);
      const saved = await reload(contract);
      expect(saved.legalFollowUp.stage).toBeNull();
      expect(saved.legalFollowUp.history.at(-1).note).toBe('Se puso al día');
    });

    it('the on-demand evaluation never throws', async () => {
      expect(await evaluateContractLegalFollowUp({ contractId: new mongoose.Types.ObjectId(), tenantId: a.tenantId, companyId: 'nope' })).toBeNull();
    });
  });

  describe('visibility', () => {
    it('summary by stage, contracts list, Excel, client and lot filters', async () => {
      const behind = await contractWith({ overdue: 3, sellerId: vendedor.userId });
      const other = await contractWith({ overdue: 4 });
      const fine = await contractWith({ overdue: 0 });
      await evaluateProject(scope());
      await Contract.updateOne({ _id: other.contract._id }, { 'legalFollowUp.stage': 'requerimiento_enviado' });

      const summary = await request(app).get(`/api/legal-requirement/summary?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(summary.body.data).toMatchObject({ para_requerimiento: 1, requerimiento_enviado: 1, plazo_vencido: 0, terminacion_pendiente: 0, total: 2 });
      // A seller sees only their own sales
      const mine = await request(app).get(`/api/legal-requirement/summary?companyId=${a.companyId}`).set(auth(vendedor.token));
      expect(mine.body.data.total).toBe(1);

      const list = await request(app).get(`/api/legal-requirement/contracts?companyId=${a.companyId}&stage=para_requerimiento`).set(auth(jefe.token));
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0]).toMatchObject({ overdueQuotas: 3, legalFollowUp: { stage: 'para_requerimiento', stageLabel: 'Para requerimiento' } });
      expect(list.body.data[0].legalFollowUp.alerts).toBeUndefined();

      const excel = await request(app).get(`/api/legal-requirement/export?companyId=${a.companyId}`).set(auth(jefe.token)).buffer(true)
        .parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
      expect(excel.statusCode).toBe(200);
      const XLSX = (await import('xlsx')).default;
      const rows = XLSX.utils.sheet_to_json(XLSX.read(excel.body).Sheets[XLSX.read(excel.body).SheetNames[0]]);
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r['ETAPA JURIDICA']).sort()).toEqual(['Comunicación de incumplimiento enviada', 'Para requerimiento']);

      // The main portfolio export carries the stage too (ETAPA JURIDICA, after Proceso Juridico)
      const portfolio = await request(app).get(`/api/import/export?companyId=${a.companyId}`).set(auth(a.token)).buffer(true)
        .parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
      expect(portfolio.statusCode).toBe(200);
      const book = XLSX.read(portfolio.body);
      const sheet = book.Sheets[book.SheetNames[0]];
      const header = XLSX.utils.sheet_to_json(sheet, { header: 1 })[0];
      expect(header.indexOf('ETAPA JURIDICA')).toBe(header.indexOf('Proceso Juridico') + 1);
      const byLot = Object.fromEntries(XLSX.utils.sheet_to_json(sheet).map((r) => [r.LOTE, r['ETAPA JURIDICA'] || '']));
      expect(byLot[behind.lot.lotNumber]).toBe('Para requerimiento');
      expect(byLot[other.lot.lotNumber]).toBe('Comunicación de incumplimiento enviada');
      expect(byLot[fine.lot.lotNumber]).toBe('');

      const clients = await request(app).get(`/api/clients?companyId=${a.companyId}&legalStage=para_requerimiento&limit=50`).set(auth(a.token));
      expect(clients.body.data.clients.map((c) => String(c._id))).toEqual([String(behind.client._id)]);
      const any = await request(app).get(`/api/clients?companyId=${a.companyId}&legalStage=any&limit=50`).set(auth(a.token));
      expect(any.body.data.clients).toHaveLength(2);
      const stats = await request(app).get(`/api/clients/stats?companyId=${a.companyId}`).set(auth(a.token));
      expect(stats.body.data.legalStages).toMatchObject({ para_requerimiento: 1, requerimiento_enviado: 1 });

      const lots = await request(app).get(`/api/lots?companyId=${a.companyId}&legalStage=any&limit=50`).set(auth(a.token));
      const lotIds = lots.body.data.lots.map((l) => String(l._id)).sort();
      expect(lotIds).toEqual([String(behind.lot._id), String(other.lot._id)].sort());
      expect(lots.body.data.lots.find((l) => String(l._id) === String(behind.lot._id)).legalStage).toBe('para_requerimiento');
      const all = await request(app).get(`/api/lots?companyId=${a.companyId}&limit=200`).set(auth(a.token));
      expect(all.body.data.lots.find((l) => String(l._id) === String(fine.lot._id)).legalStage).toBeNull();
    });

    it('«Evaluar ahora» evaluates the whole project and answers the counts', async () => {
      await contractWith({ overdue: 3 });
      const res = await request(app).post(`/api/legal-requirement/evaluate?companyId=${a.companyId}`).set(auth(a.token));
      expect(res.statusCode).toBe(200);
      expect(res.body.data.triggered).toBe(1);
      expect(res.body.data.counts.para_requerimiento).toBe(1);
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'EVALUATE_LEGAL_REQUIREMENT' })).toBe(1);
    });
  });
});
