import mongoose from 'mongoose';
import CallLog from '../src/models/CallLog.js';
import Client from '../src/models/Client.js';
import Company from '../src/models/Company.js';
import Tenant from '../src/models/Tenant.js';
import User from '../src/models/User.js';
import Limit from '../src/models/Limit.js';
import Usage from '../src/models/Usage.js';
import Bank from '../src/models/Bank.js';
import Escalation from '../src/models/Escalation.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import AuditLog from '../src/models/AuditLog.js';
import { as, organizations } from './helpers/organizations.js';

/** Each piece of data, asked for with the session of a buyer, a seller and the owner of another company */
describe('Who sees and changes each piece of data', () => {
  const { stamp, createOrganization, addMember, addBuyer, cleanup } = organizations('dataaccess.test');
  let a;
  let b;
  let seller;
  let collections;
  let buyer;
  let neighbor;

  beforeAll(async () => {
    a = await createOrganization('a');
    b = await createOrganization('b');
    seller = await addMember(a, 'vendedor');
    collections = await addMember(a, 'jefe_cartera');
    buyer = await addBuyer(a);
    neighbor = await addBuyer(a, { idNumber: `7${stamp}`, name: 'Vecino de Prueba', phone: '3000000002' });
  });
  afterAll(() => cleanup(CallLog, Escalation, KnowledgeBase));

  describe('call history', () => {
    const historyOf = (client) => `/api/ai/call-logs/client/${client._id}`;
    const call = (client, conversationId) => ({ clientId: client._id, conversationId, durationSeconds: 40, transcript: [{ role: 'user', message: 'Pago el viernes' }] });

    beforeAll(async () => {
      await CallLog.create({ client: neighbor.client._id, tenantId: a.tenantId, companyId: a.companyId, conversationId: `call-${stamp}`, status: 'completed', durationSeconds: 90 });
    });

    it('a buyer reads no call history, not even their own', async () => {
      expect((await as(buyer.token).get(historyOf(neighbor.client))).statusCode).toBe(403);
      expect((await as(buyer.token).get(historyOf(buyer.client))).statusCode).toBe(403);
    });

    it('a buyer records no calls', async () => {
      expect((await as(buyer.token).post('/api/ai/call-logs').send(call(neighbor.client, `buyer-${stamp}`))).statusCode).toBe(403);
    });

    it('a seller of the company reads it and the owner of another one does not', async () => {
      const mine = await as(seller.token).get(historyOf(neighbor.client));
      expect(mine.statusCode).toBe(200);
      expect(mine.body.data.callLogs).toHaveLength(1);
      expect((await as(b.token).get(historyOf(neighbor.client))).statusCode).toBe(403);
    });

    it('a seller who does not work in the project does not read it', async () => {
      const project = await Company.create({ tenantId: a.tenantId, name: 'Otro proyecto', slug: `other-${stamp}` });
      const elsewhere = await Client.create({ tenantId: a.tenantId, companyId: project._id, name: 'De otro proyecto', idNumber: `6${stamp}` });
      expect((await as(seller.token).get(historyOf(elsewhere))).statusCode).toBe(403);
      expect((await as(a.token).get(historyOf(elsewhere))).statusCode).toBe(200);
      await Company.deleteOne({ _id: project._id });
    });

    it('recording a call never replaces the record of another company', async () => {
      const theirs = await addBuyer(b);
      const res = await as(b.token).post('/api/ai/call-logs').send(call(theirs.client, `call-${stamp}`));
      expect(res.statusCode).toBe(409);
      const stored = await CallLog.findOne({ conversationId: `call-${stamp}` });
      expect(String(stored.tenantId)).toBe(a.tenantId);
      expect(stored.durationSeconds).toBe(90);
    });

    it('recording the same call again updates it', async () => {
      const send = () => as(seller.token).post('/api/ai/call-logs').send(call(buyer.client, `again-${stamp}`));
      expect((await send()).statusCode).toBe(201);
      expect((await send()).statusCode).toBe(201);
      expect(await CallLog.countDocuments({ conversationId: `again-${stamp}` })).toBe(1);
    });
  });

  describe('projects and company', () => {
    const PRIVATE = /NEGOTIATED|123456789|accountingAccount|MANAGER-NAME|DAPTA-SECRET|900123|subscription/;

    beforeAll(async () => {
      await Company.updateOne({ _id: a.companyId }, {
        nit: '900123',
        pricing: { mode: 'fixed', planKey: 'NEGOTIATED', custom: { base: 123456789 } },
        bankAccounts: [{ banco: 'BANCO', tipoCuenta: 'Ahorros', numeroCuenta: '1', accountingAccount: '11100501' }],
        'integrations.daptaApiKey': 'DAPTA-SECRET',
        importReview: { pausedAt: new Date(), by: { name: 'MANAGER-NAME', email: 'manager@dataaccess.test', ip: '10.0.0.1' } },
      });
      await Tenant.updateOne({ _id: a.tenantId }, { nit: '900123', subscriptionEnd: new Date() });
    });

    it('a buyer receives only the public data of the project', async () => {
      const list = await as(buyer.token).get('/api/companies');
      expect(list.statusCode).toBe(200);
      expect(list.body.data.companies).toEqual([{ _id: a.companyId, name: expect.any(String), status: 'active', propertyType: 'lotes' }]);
      const one = await as(buyer.token).get(`/api/companies/${a.companyId}`);
      expect(one.statusCode).toBe(200);
      expect(one.body.data.company).toEqual(list.body.data.companies[0]);
    });

    it('a buyer receives only the name of the company', async () => {
      const tenant = await as(buyer.token).get('/api/tenants/me');
      expect(tenant.statusCode).toBe(200);
      expect(tenant.body.data.tenant).toEqual({ _id: a.tenantId, name: expect.any(String) });
      const me = await as(buyer.token).get('/api/auth/me');
      expect(me.statusCode).toBe(200);
      expect(me.body.data.tenant).toEqual(tenant.body.data.tenant);
      expect(JSON.stringify([tenant.body, me.body])).not.toMatch(PRIVATE);
    });

    it('a seller keeps the project data and never sees what the company pays Operix', async () => {
      const list = await as(seller.token).get('/api/companies');
      const one = await as(seller.token).get(`/api/companies/${a.companyId}`);
      expect(list.body.data.companies[0].nit).toBe('900123');
      expect(one.body.data.company.nit).toBe('900123');
      expect(JSON.stringify([list.body, one.body])).not.toMatch(/NEGOTIATED|123456789|DAPTA-SECRET/);
    });

    it('the owner keeps the full project, without the Dapta key', async () => {
      const { body } = await as(a.token).get(`/api/companies/${a.companyId}`);
      expect(body.data.company.pricing.planKey).toBe('NEGOTIATED');
      expect(body.data.company.bankAccounts[0].accountingAccount).toBe('11100501');
      expect(JSON.stringify(body)).not.toMatch(/DAPTA-SECRET/);
    });

    it('saving the settings keeps the Dapta key that the app no longer receives', async () => {
      const res = await as(a.token).put(`/api/companies/${a.companyId}?companyId=${a.companyId}`).send({ integrations: { daptaEnabled: true } });
      expect(res.statusCode).toBe(200);
      expect((await Company.findById(a.companyId)).integrations.daptaApiKey).toBe('DAPTA-SECRET');
    });

    it('the owner of another company sees none of it', async () => {
      expect((await as(b.token).get(`/api/companies/${a.companyId}`)).statusCode).toBe(404);
      const list = await as(b.token).get('/api/companies');
      expect(list.body.data.companies.map((c) => c._id)).toEqual([b.companyId]);
    });
  });

  describe('AI usage and limits', () => {
    const usageOf = (targetType, targetId, count) => ({ targetType, targetId, feature: 'ai_chat', periodType: 'monthly', periodValue: `t${stamp}`, count });
    let targets;

    beforeAll(async () => {
      const owner = await User.findOne({ tenantId: a.tenantId, role: 'tenant_admin' });
      targets = { a: [a.tenantId, a.companyId, String(owner._id)], b: [b.tenantId, b.companyId] };
      const types = ['tenant', 'company', 'user'];
      await Usage.create([...targets.a.map((id, i) => usageOf(types[i], id, i + 1)), ...targets.b.map((id, i) => usageOf(types[i], id, 900 + i))]);
      await Limit.create([...targets.a.map((id, i) => ({ targetType: types[i], targetId: id, feature: 'ai_chat', limit: 10 })),
        ...targets.b.map((id, i) => ({ targetType: types[i], targetId: id, feature: 'ai_chat', limit: 20 }))]);
    });
    afterAll(async () => {
      const targetId = { $in: [...targets.a, ...targets.b] };
      await Promise.all([Usage.deleteMany({ targetId }), Limit.deleteMany({ targetId })]);
    });

    const idsOf = (res) => res.body.data.map((row) => row.targetId).sort();

    it('each owner sees the usage of their own company, projects and people', async () => {
      const mine = await as(a.token).get('/api/limits/usage?feature=ai_chat');
      expect(mine.statusCode).toBe(200);
      expect(idsOf(mine)).toEqual([...targets.a].sort());
      expect(idsOf(await as(b.token).get('/api/limits/usage?feature=ai_chat'))).toEqual([...targets.b].sort());
    });

    it('asking for the usage of another company answers nothing', async () => {
      const res = await as(a.token).get(`/api/limits/usage?targetType=tenant&targetId=${b.tenantId}`);
      expect(res.body.data).toEqual([]);
    });

    it('each owner sees the limits of their own company, projects and people', async () => {
      expect(idsOf(await as(a.token).get('/api/limits'))).toEqual([...targets.a].sort());
      expect(idsOf(await as(b.token).get('/api/limits'))).toEqual([...targets.b].sort());
    });

    it('a seller and a buyer see none', async () => {
      expect((await as(seller.token).get('/api/limits/usage')).statusCode).toBe(403);
      expect((await as(buyer.token).get('/api/limits/usage')).statusCode).toBe(403);
    });
  });

  describe('frequent questions, cases and templates', () => {
    const inA = () => `companyId=${a.companyId}`;
    const question = { pregunta: '¿Dónde pago?', respuesta: 'En el portal' };
    let entry;
    let escalation;

    beforeAll(async () => {
      entry = await KnowledgeBase.create({ tenantId: a.tenantId, companyId: a.companyId, ...question });
      escalation = await Escalation.create({ tenantId: a.tenantId, companyId: a.companyId, client: buyer.client._id, motivo: 'Quiere hablar con alguien' });
    });

    const changes = () => [
      ['create a question', (session) => session.post(`/api/knowledge?${inA()}`).send(question)],
      ['edit a question', (session) => session.put(`/api/knowledge/${entry._id}?${inA()}`).send({ respuesta: 'Cambiada' })],
      ['delete a question', (session) => session.delete(`/api/knowledge/${new mongoose.Types.ObjectId()}?${inA()}`)],
      ['close a case', (session) => session.patch(`/api/escalations/${escalation._id}/estado?${inA()}`).send({ estado: 'resuelto' })],
      ['create a template', (session) => session.post(`/api/whatsapp/templates?${inA()}`).send({})],
      ['edit a template', (session) => session.put(`/api/whatsapp/templates/1?${inA()}`).send({})],
      ['restore a template', (session) => session.post(`/api/whatsapp/templates/1/restore?${inA()}`).send({})],
      ['delete a template', (session) => session.delete(`/api/whatsapp/templates/anything?${inA()}`)],
      ['upload the file of a template', (session) => session.post(`/api/whatsapp/templates/header-sample?${inA()}`)],
    ];

    it('a seller, a buyer and the owner of another company change none of them', async () => {
      for (const [what, change] of changes()) {
        expect([what, (await change(as(seller.token))).statusCode]).toEqual([what, 403]);
        expect([what, (await change(as(buyer.token))).statusCode]).toEqual([what, 403]);
        expect([what, (await change(as(b.token))).statusCode]).toEqual([what, 404]);
      }
      expect((await KnowledgeBase.findById(entry._id)).respuesta).toBe('En el portal');
      expect((await Escalation.findById(escalation._id)).estado).toBe('pendiente');
    });

    it('who runs the collection changes them', async () => {
      for (const [what, change] of changes()) {
        expect([what, (await change(as(collections.token))).statusCode]).not.toEqual([what, 403]);
      }
      expect((await KnowledgeBase.findById(entry._id)).respuesta).toBe('Cambiada');
      expect((await Escalation.findById(escalation._id)).estado).toBe('resuelto');
    });

    it('a seller still reads them', async () => {
      expect((await as(seller.token).get(`/api/knowledge?${inA()}`)).statusCode).toBe(200);
      expect((await as(seller.token).get(`/api/escalations?${inA()}`)).statusCode).toBe(200);
    });

    it('each change of a question or a case stays in the audit log', async () => {
      const actions = await AuditLog.distinct('action', { tenantId: a.tenantId, module: { $in: ['KNOWLEDGE', 'ESCALATIONS'] } });
      expect(actions.sort()).toEqual(['CREATE_KNOWLEDGE', 'UPDATE_ESCALATION', 'UPDATE_KNOWLEDGE']);
    });

    it('a search is plain text, not a pattern', async () => {
      const res = await as(seller.token).get(`/api/knowledge?${inA()}&search=${encodeURIComponent('(')}`);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.entries).toEqual([]);
    });
  });

  describe('banks', () => {
    let bank;
    beforeAll(async () => { bank = await Bank.create({ type: 'Banco', code: `T${stamp}`, socialDenomination: `Banco de Prueba ${stamp}`, acronym: `BP${stamp}` }); });
    afterAll(() => Bank.deleteOne({ _id: bank._id }));

    const disabledBy = async () => (await Bank.findById(bank._id)).disabledByCompanies.map(String);

    it('an owner turns off a bank only in their own project, whatever project the address names', async () => {
      const path = `/api/banks/${bank._id}?companyId=${a.companyId}`;
      expect((await as(b.token).put(path).send({ companyId: b.companyId, isActive: false })).statusCode).toBe(200);
      expect(await disabledBy()).toEqual([b.companyId]);
      expect((await as(b.token).put(path).send({ companyId: b.companyId, isActive: true })).statusCode).toBe(200);
      await as(b.token).put(`/api/banks/toggle-all?companyId=${a.companyId}`).send({ companyId: b.companyId, action: 'disable' });
      expect(await disabledBy()).toEqual([b.companyId]);
      await as(b.token).delete(path).send({ companyId: b.companyId });
      expect(await disabledBy()).toEqual([b.companyId]);
    });

    it('the list never tells which companies turned a bank off', async () => {
      const list = await as(a.token).get(`/api/banks?companyId=${a.companyId}&adminView=true&search=${stamp}`);
      expect(list.body.data.banks).toHaveLength(1);
      expect(list.body.data.banks[0].isActiveForCompany).toBe(true);
      expect(JSON.stringify(list.body)).not.toMatch(/disabledByCompanies/);
      const changed = await as(a.token).put(`/api/banks/${bank._id}?companyId=${a.companyId}`).send({ isActive: true });
      expect(JSON.stringify(changed.body)).not.toMatch(/disabledByCompanies/);
    });

    it('a seller and a buyer change no bank', async () => {
      const path = `/api/banks/${bank._id}?companyId=${a.companyId}`;
      expect((await as(seller.token).put(path).send({ isActive: false })).statusCode).toBe(403);
      expect((await as(buyer.token).put(path).send({ isActive: false })).statusCode).toBe(403);
    });
  });
});
