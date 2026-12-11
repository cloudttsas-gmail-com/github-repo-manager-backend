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
const rules = await import('../src/services/paymentPlanRules.js');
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

// The initial quota's deadline: 15 or 30 days chosen at the sale
const { buildSalePlan, toCalendarDate, toISODate, addDays } = rules;
const { resolveNewDeadline } = await import('../src/services/paymentPlan.service.js');
const { deadlineNoticeEmail } = await import('../src/services/deadlineNotice.service.js');
const { whatsappService } = await import('../src/services/whatsapp.service.js');
const fromToday = (n) => toISODate(addDays(toCalendarDate(new Date()), n));
const iso = (date) => toISODate(toCalendarDate(date));
const compare = (date, isoDay) => rules.compareCalendar(toCalendarDate(date), toCalendarDate(isoDay));
const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@deadline.test`;

describe('Initial quota deadline chosen at the sale (rules)', () => {
  const plan = (initialDeadlineDays, policy = {}) => buildSalePlan({
    saleDate: '2027-01-10', totalValue: 10000000, initialQuotaPercentage: 30, installmentsCount: 4, paymentDay: 5,
    policy, initialDeadlineDays,
  });

  it('15 or 30 days from the sale', () => {
    expect(iso(plan(15).initialDeadline)).toBe('2027-01-25');
    expect(plan(15).policy.initialDeadlineDays).toBe(15);
    expect(iso(plan(30).initialDeadline)).toBe('2027-02-09');
    expect(iso(plan('15').initialDeadline)).toBe('2027-01-25');
  });

  it('without a choice, the project policy', () => {
    expect(iso(plan(undefined).initialDeadline)).toBe('2027-02-09');
    expect(plan(undefined).policy.initialDeadlineDays).toBe(30);
  });

  it('only 15, 30 or the project policy', () => {
    expect(() => plan(20)).toThrow('El plazo de la cuota inicial debe ser 15 o 30 días');
    expect(iso(plan(45, { initialDeadlineDays: 45 }).initialDeadline)).toBe('2027-02-24');
  });
});

describe('resolveNewDeadline', () => {
  const today = '2027-03-01';
  const base = { contractDate: '2027-02-10', currentDeadline: '2027-03-12', today };
  it('15 or 30 days from the contract date', () => {
    expect(iso(resolveNewDeadline({ ...base, option: '15' }))).toBe('2027-02-25');
    expect(iso(resolveNewDeadline({ ...base, option: '30' }))).toBe('2027-03-12');
  });
  it('more days over the current deadline, or over today once it has passed', () => {
    expect(iso(resolveNewDeadline({ ...base, option: 'more', extraDays: 10 }))).toBe('2027-03-22');
    expect(iso(resolveNewDeadline({ ...base, currentDeadline: '2027-03-01', option: 'more', extraDays: 5 }))).toBe('2027-03-06');
    expect(iso(resolveNewDeadline({ ...base, currentDeadline: '2027-02-20', option: 'more', extraDays: 5 }))).toBe('2027-03-06');
  });
  it('rejects an unknown option or a bad number of days', () => {
    expect(() => resolveNewDeadline({ ...base, option: '45' })).toThrow('Elige 15 días, 30 días o más días');
    expect(() => resolveNewDeadline({ ...base, option: 'more', extraDays: 0 })).toThrow('Los días adicionales deben ser un número entre 1 y 365');
    expect(() => resolveNewDeadline({ ...base, option: 'more', extraDays: 2.5 })).toThrow('Los días adicionales deben ser un número entre 1 y 365');
    expect(() => resolveNewDeadline({ ...base, option: 'more', extraDays: 366 })).toThrow('Los días adicionales deben ser un número entre 1 y 365');
  });
});

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Tenant deadline ${name} ${stamp}`, companyName: `Company deadline ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role, extra = {}) => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${role}`, email: email(`${role}${extra.suffix || ''}`), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(`${role}${extra.suffix || ''}`), password });
  const user = await User.findOne({ tenantId: owner.tenantId, role }).sort({ createdAt: -1 });
  return { token: login.body.data.accessToken, userId: String(user._id) };
};

describe('Initial quota deadline (API)', () => {
  let a;
  let b;
  let client;
  let lotCounter = 0;

  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const newLot = () => Lot.create({
    tenantId: a.tenantId, companyId: a.companyId, lotNumber: `D${stamp}-${++lotCounter}`, manzana: 'M1', area: 100, price: 10000000, status: 'disponible',
  });
  const sale = (lot, body = {}) => ({
    clientId: client._id.toString(), totalValue: 10000000, initialQuotaPercentage: 30, installmentsCount: 4, contractDate: '2027-01-10', paymentDay: 5, ...body,
  });

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    client = await Client.create({ tenantId: a.tenantId, companyId: a.companyId, name: 'Deadline Buyer', idNumber: `DL${stamp}`, phone: '3000000000' });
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
    await UserAccount.deleteMany({ email: /deadline\.test$/ });
  });

  describe('sale', () => {
    it('the preview and the sale use the chosen days', async () => {
      const lot = await newLot();
      const preview = await request(app).post(`/api/lots/${lot._id}/sale-preview?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 15 }));
      expect(preview.statusCode).toBe(200);
      expect(preview.body.data.initialDeadline).toBe('2027-01-25');

      const sold = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 15 }));
      expect(sold.statusCode).toBe(200);
      const contract = await Contract.findById(sold.body.data.contract._id);
      expect(iso(contract.initialDeadline)).toBe('2027-01-25');
      expect(contract.planPolicy.initialDeadlineDays).toBe(15);
    });

    it('another number of days is rejected before creating anything', async () => {
      const lot = await newLot();
      const res = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 20 }));
      expect(res.statusCode).toBe(400);
      expect(await Contract.countDocuments({ lot: lot._id })).toBe(0);
    });
  });

  describe('change after the sale', () => {
    let gerente;
    let vendedor;
    let inactive;
    let outsider;

    beforeAll(async () => {
      gerente = await createMember(a, 'gerente');
      vendedor = await createMember(a, 'vendedor');
      inactive = await createMember(a, 'jefe_cartera');
      await User.updateOne({ _id: inactive.userId }, { status: 'inactive' });
      outsider = await createMember(b, 'gerente', { suffix: '-b' });
    });

    const sell = async (body = {}) => {
      const lot = await newLot();
      const res = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token)).send(sale(lot, body));
      if (res.statusCode !== 200) throw new Error(`sell failed: ${JSON.stringify(res.body)}`);
      return res.body.data.contract._id;
    };
    const change = (contractId, body, token = a.token) => request(app)
      .post(`/api/contracts/${contractId}/initial-deadline?companyId=${a.companyId}`).set(auth(token))
      .send({ reason: 'El cliente pidió más tiempo', authorizedBy: gerente.userId, ...body });
    const deadlineOf = async (id) => iso((await Contract.findById(id)).initialDeadline);

    it('shortens 30 days to 15 and records who did it and who authorized it', async () => {
      const id = await sell({ contractDate: fromToday(-2), initialDeadlineDays: 30 });
      const res = await change(id, { option: '15' });
      expect(res.statusCode).toBe(200);
      expect(await deadlineOf(id)).toBe(fromToday(13));
      const contract = await Contract.findById(id);
      const entry = contract.planHistory[contract.planHistory.length - 1];
      expect(entry.kind).toBe('deadline_change');
      expect(entry.reason).toBe('El cliente pidió más tiempo');
      expect(entry.recordedByName).toBeTruthy();
      expect(entry.recordedByRole).toBe('tenant_admin');
      expect(entry.authorizedByName).toBe('Member gerente');
      expect(entry.authorizedByRole).toBe('gerente');
      expect(entry.deadlineOption).toBe('15');
      expect(entry.summary).toContain('(15 días)');
      const initial = await Quota.find({ contract: id, type: 'inicial', number: { $gt: 0 } });
      expect(initial.map((q) => iso(q.dueDate))).toEqual([fromToday(13)]);
      expect(await AuditLog.countDocuments({ targetId: id, action: 'CHANGE_INITIAL_DEADLINE' })).toBe(1);
    });

    it('extends 15 days to 30', async () => {
      const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 15 });
      expect((await change(id, { option: '30' })).statusCode).toBe(200);
      expect(await deadlineOf(id)).toBe(fromToday(29));
    });

    it('more days over a future deadline, or over today once it has passed', async () => {
      const future = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 15 });
      const res = await change(future, { option: 'more', extraDays: 10 });
      expect(res.statusCode).toBe(200);
      expect(await deadlineOf(future)).toBe(fromToday(24));
      const entry = (await Contract.findById(future)).planHistory.pop();
      expect(entry.extraDays).toBe(10);
      expect(entry.summary).toContain('(+10 días)');

      const overdue = await sell({ contractDate: fromToday(-40), initialDeadlineDays: 30 });
      expect((await change(overdue, { option: 'more', extraDays: 10 })).statusCode).toBe(200);
      expect(await deadlineOf(overdue)).toBe(fromToday(10));
    });

    it('rejects the same date, a date before today, and missing data', async () => {
      const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
      expect((await change(id, { option: '30' })).body.message).toMatch(/igual al actual/);
      const old = await sell({ contractDate: fromToday(-20), initialDeadlineDays: 30 });
      const past = await change(old, { option: '15' });
      expect(past.statusCode).toBe(400);
      expect(past.body.message).toBe('La nueva fecha límite no puede ser anterior a hoy');
      expect(await deadlineOf(old)).toBe(fromToday(10));
      expect((await change(id, { option: '15', reason: '  ' })).statusCode).toBe(400);
      expect((await change(id, { option: '15', authorizedBy: undefined })).statusCode).toBe(400);
      expect(await deadlineOf(id)).toBe(fromToday(29));
    });

    it('the authorizer must be an active member of the project with CONTRATOS_LEGAL', async () => {
      const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
      for (const who of [vendedor, inactive, outsider]) {
        const res = await change(id, { option: '15', authorizedBy: who.userId });
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Quien autoriza debe ser del equipo del proyecto y poder gestionar contratos');
      }
      expect(await deadlineOf(id)).toBe(fromToday(29));
    });

    it('fixed initial quotas after a shorter deadline move to it with the same value', async () => {
      await Company.updateOne({ _id: a.companyId }, { $set: { 'paymentPlanPolicy.initialDeadlineDays': 100, 'paymentPlanPolicy.initialQuotaMode': 'fixed' } });
      let id;
      try {
        id = await sell({ contractDate: fromToday(-2), initialQuotaMode: 'fixed', initialQuotasCount: 3 });
      } finally {
        await Company.updateOne({ _id: a.companyId }, { $unset: { 'paymentPlanPolicy.initialDeadlineDays': 1, 'paymentPlanPolicy.initialQuotaMode': 1 } });
      }
      const before = await Quota.find({ contract: id }).sort({ type: 1, number: 1 });
      const total = before.reduce((sum, q) => sum + q.amount, 0);
      expect((await change(id, { option: '30' })).statusCode).toBe(200);
      const initial = await Quota.find({ contract: id, type: 'inicial', number: { $gt: 0 } }).sort({ number: 1 });
      expect(initial).toHaveLength(3);
      initial.forEach((q) => expect(compare(q.dueDate, fromToday(28))).toBeLessThanOrEqual(0));
      expect(iso(initial[2].dueDate)).toBe(fromToday(28));
      expect(initial.map((q) => q.amount)).toEqual(before.filter((q) => q.type === 'inicial' && q.number > 0).map((q) => q.amount));
      const after = await Quota.find({ contract: id });
      expect(after.reduce((sum, q) => sum + q.amount, 0)).toBe(total);
    });

    it('nothing to change once the initial quota is paid', async () => {
      const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
      await Quota.updateMany({ contract: id, type: 'inicial' }, { status: 'pagado' });
      const res = await change(id, { option: '15' });
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(/La cuota inicial ya está pagada/);
    });
    describe('notice to the authorizer and who can change it', () => {
      const pendingCount = async (token) => {
        const res = await request(app).get(`/api/dashboard/pending?companyId=${a.companyId}`).set(auth(token));
        return res.body.data.items.find((item) => item.key === 'deadline_changes_authorized')?.count;
      };
      const mine = (token) => request(app).get(`/api/contracts/deadline-changes/mine?companyId=${a.companyId}`).set(auth(token));
      const seen = (token) => request(app).post(`/api/contracts/deadline-changes/seen?companyId=${a.companyId}`).set(auth(token));

      it('the authorizer sees the change in Pendientes until opening the list', async () => {
        expect((await seen(gerente.token)).statusCode).toBe(200);
        expect(await pendingCount(gerente.token)).toBe(0);
        const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        expect((await change(id, { option: '15' })).statusCode).toBe(200);
        expect(await pendingCount(gerente.token)).toBe(1);

        const list = await mine(gerente.token);
        expect(list.statusCode).toBe(200);
        const row = list.body.data.find((item) => item.contractId === id);
        expect(row).toMatchObject({ recordedByRole: 'tenant_admin', reason: 'El cliente pidió más tiempo', seen: false, clientName: 'Deadline Buyer' });
        expect(row.summary).toContain('(15 días)');
        expect(row.clientId).toBe(client._id.toString());

        expect((await seen(gerente.token)).statusCode).toBe(200);
        expect(await pendingCount(gerente.token)).toBe(0);
        expect((await mine(gerente.token)).body.data.find((item) => item.contractId === id).seen).toBe(true);
      });

      it('a change the authorizer records himself does not count', async () => {
        const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        expect((await change(id, { option: '15' }, gerente.token)).statusCode).toBe(200);
        expect(await pendingCount(gerente.token)).toBe(0);
        expect((await mine(gerente.token)).body.data.some((item) => item.contractId === id)).toBe(false);
      });

      it('a seller changes it only on their own sales', async () => {
        const other = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        const res = await change(other, { option: '15' }, vendedor.token);
        expect(res.statusCode).toBe(404);
        expect(await deadlineOf(other)).toBe(fromToday(29));

        const lot = await newLot();
        const own = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(vendedor.token))
          .send(sale(lot, { clientId: undefined, clientData: { name: 'Seller Buyer', idNumber: `SB${stamp}`, phone: '3000000001' }, contractDate: fromToday(0) }));
        expect(own.statusCode).toBe(200);
        expect((await change(own.body.data.contract._id, { option: '15' }, vendedor.token)).statusCode).toBe(200);
      });

      it('a seller cannot change a contract of a client they created but someone else sold', async () => {
        const lead = await Client.create({ tenantId: a.tenantId, companyId: a.companyId, name: 'Lead Buyer', idNumber: `LB${stamp}`, phone: '3000000002', createdBy: vendedor.userId });
        const lot = await newLot();
        const sold = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token))
          .send(sale(lot, { clientId: lead._id.toString(), contractDate: fromToday(-1), initialDeadlineDays: 30 }));
        expect(sold.statusCode).toBe(200);
        const res = await change(sold.body.data.contract._id, { option: '15' }, vendedor.token);
        expect(res.statusCode).toBe(404);
        expect(await deadlineOf(sold.body.data.contract._id)).toBe(fromToday(29));
      });

      it('quotas and history move together: an invalid contract changes nothing', async () => {
        const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        await Contract.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { legalStatus: 'not-a-status' } });
        const res = await change(id, { option: '15' });
        const quota = await Quota.findOne({ contract: id, type: 'inicial', number: { $gt: 0 } });
        const history = (await Contract.collection.findOne({ _id: new mongoose.Types.ObjectId(id) })).planHistory || [];
        const recorded = history.some((entry) => entry.kind === 'deadline_change');
        if (res.statusCode === 200) {
          expect(recorded).toBe(true)
        } else {
          expect(iso(quota.dueDate)).toBe(fromToday(29));
          expect(recorded).toBe(false);
        }
      });

      it('two changes at the same moment keep both history entries', async () => {
        const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        const results = await Promise.all([
          change(id, { option: 'more', extraDays: 3, reason: 'Primera' }),
          change(id, { option: 'more', extraDays: 5, reason: 'Segunda' }),
        ]);
        const ok = results.filter((r) => r.statusCode === 200).length;
        const entries = (await Contract.findById(id)).planHistory.filter((entry) => entry.kind === 'deadline_change');
        expect(entries).toHaveLength(ok);
      });

      it('the answer says who is told and by which channel; nobody when the authorizer records it', async () => {
        const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        const res = await change(id, { option: '15' });
        expect(res.statusCode).toBe(200);
        // The server in tests sends no email (disabled); no WhatsApp: no mobile and no number in the project
        expect(res.body.data.notice).toEqual({ to: { name: 'Member gerente', role: 'gerente' }, email: 'disabled', whatsapp: 'missing' });

        const own = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
        const self = await change(own, { option: '15' }, gerente.token);
        expect(self.body.data.notice).toEqual({ self: true });
      });

      it('WhatsApp goes from the project number with operix_cambio_plazo, the data and the contract link', async () => {
        await UserAccount.updateOne({ email: email('gerente') }, { phone: '3001112233' });
        await Company.updateOne({ _id: a.companyId }, {
          integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 't', whatsappPhoneId: 'p', whatsappWabaId: 'w' },
        });
        const spy = jest.spyOn(whatsappService, 'sendTemplateMessage').mockResolvedValue({ messages: [{ id: 'wamid.ok' }] });
        const saved = process.env.ENABLE_NOTIFICATIONS;
        process.env.ENABLE_NOTIFICATIONS = 'true';
        try {
          const id = await sell({ contractDate: fromToday(-1), initialDeadlineDays: 30 });
          const res = await change(id, { option: 'more', extraDays: 5, reason: 'Pidió más tiempo\n\npor   el banco' });
          expect(res.statusCode).toBe(200);
          expect(res.body.data.notice.whatsapp).toBe('sent');
          const [, to, name, , components] = spy.mock.calls[0];
          expect([to, name]).toEqual(['3001112233', 'operix_cambio_plazo']);
          const values = components[0].parameters.map((p) => p.text);
          expect(values[0]).toBe('Member gerente');
          expect(values[2]).toBe('Dueño de la inmobiliaria');
          expect(values[3]).toBe('Deadline Buyer');
          expect(values[4]).toMatch(/^el lote D\d+-\d+ de la manzana M1/);
          expect(values[6]).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
          // Meta takes no line breaks or long runs of spaces in a value
          expect(values[7]).toBe('Pidió más tiempo por el banco');
          expect(components[1].parameters[0].text).toBe(`${client._id}/contracts/${id}`);

          const list = await request(app).get(`/api/contracts/deadline-authorizers?companyId=${a.companyId}`).set(auth(a.token));
          expect(list.body.data.find((u) => u._id === gerente.userId).channels).toEqual({ email: true, whatsapp: true, phone: true, projectWhatsapp: true });
        } finally {
          process.env.ENABLE_NOTIFICATIONS = saved;
          spy.mockRestore();
          await Company.updateOne({ _id: a.companyId }, { $unset: { integrations: 1 } });
        }
      });

      it('the email escapes what people typed and links to the contract', () => {
        const { subject, html } = deadlineNoticeEmail({
          name: 'Ana', authorizerRole: 'Gerente', recordedByName: 'Luis <b>', recordedByRole: 'Auxiliar de cartera', clientName: 'Laura',
          property: 'el lote 1', from: '01/01/2027', to: '16/01/2027', option: '15 días', reason: 'línea 1\n<script>x</script>',
          recordedAt: '08/12/2026', agency: 'Inmo', link: 'https://app.test/admin/clients/c/contracts/k',
        });
        expect(subject).toBe('Cambio de plazo de la cuota inicial: Laura');
        expect(html).toContain('Luis &lt;b&gt;');
        expect(html).toContain('línea 1<br>&lt;script&gt;');
        expect(html).not.toContain('<script>');
        expect(html).toContain('href="https://app.test/admin/clients/c/contracts/k"');
      });

      it('team members keep a WhatsApp mobile, in E.164 with its country code, for the notices', async () => {
        const created = await request(app).post(`/api/admin-users/create?companyId=${a.companyId}`).set(auth(a.token))
          .send({ password, companyIds: [a.companyId], fullName: 'Member phone', email: email('phone'), role: 'jefe_cartera', phone: '+57 300 123 4567' });
        expect(created.statusCode).toBe(201);
        expect(created.body.data.user.phone).toBe('+573001234567');
        const bad = await request(app).post(`/api/admin-users/create?companyId=${a.companyId}`).set(auth(a.token))
          .send({ password, companyIds: [a.companyId], fullName: 'Member bad', email: email('phone-bad'), role: 'jefe_cartera', phone: '12345' });
        expect(bad.statusCode).toBe(400);
        expect(bad.body.message).toContain('celular');

        const edited = await request(app).put(`/api/admin-users/update/${created.body.data.user.id}?companyId=${a.companyId}`).set(auth(a.token))
          .send({ phone: '310 555 0000' });
        expect(edited.statusCode).toBe(200);
        expect(edited.body.data.user.phone).toBe('+573105550000');
        // The team list brings it back, so «Editar» shows it and saving another change keeps it
        const list = await request(app).get(`/api/admin-users/all?companyId=${a.companyId}&limit=100`).set(auth(a.token));
        expect(list.body.data.users.find((u) => u.id === created.body.data.user.id).phone).toBe('+573105550000');

        const profile = await request(app).put(`/api/admin-users/profile?companyId=${a.companyId}`).set(auth(gerente.token))
          .send({ fullName: 'Member gerente', phone: '' });
        expect(profile.statusCode).toBe(200);
        expect(profile.body.data.phone).toBe('');
      });

      it('lists who can authorize: legal roles of the project only', async () => {
        const res = await request(app).get(`/api/contracts/deadline-authorizers?companyId=${a.companyId}`).set(auth(vendedor.token));
        expect(res.statusCode).toBe(200);
        const ids = res.body.data.map((u) => String(u._id));
        expect(ids).toContain(gerente.userId);
        expect(res.body.data.find((u) => u.role === 'tenant_admin')).toBeTruthy();
        expect(ids).not.toContain(vendedor.userId);
        expect(ids).not.toContain(inactive.userId);
        expect(res.body.data.find((u) => u._id === gerente.userId)).toMatchObject({
          name: 'Member gerente', role: 'gerente', isMe: false, email: email('gerente'), channels: { email: true },
        });
        expect(res.body.data.some((u) => 'phone' in u)).toBe(false);
        const asGerente = await request(app).get(`/api/contracts/deadline-authorizers?companyId=${a.companyId}`).set(auth(gerente.token));
        expect(asGerente.body.data.find((u) => u._id === gerente.userId).isMe).toBe(true);
      });
    });
  });
});
