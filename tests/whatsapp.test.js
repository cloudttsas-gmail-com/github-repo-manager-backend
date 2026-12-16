import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import PlatformWhatsappNumber from '../src/models/PlatformWhatsappNumber.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { settleTemplateJobs } from '../src/controllers/whatsapp.controller.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { decryptSecret } from '../src/utils/secretBox.js';
import Client from '../src/models/Client.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';

describe('Integration Test - WhatsApp manual send', () => {
  let token = '';
  let companyId = '';
  const email = `admin.wa.test.${Date.now()}@example.com`;
  const password = 'Password123';

  beforeAll(async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Admin Test WA',
        fullName: 'Admin Test WA',
        email,
        password,
        confirmPassword: password,
        tenantName: 'Tenant WA Test',
        companyName: 'Company WA Test',
      });
    token = res.body.data?.accessToken;
    companyId = res.body.data?.company?._id;
  });

  afterAll(async () => {
    const account = await UserAccount.findOne({ email });
    if (account) {
      const memberships = await User.find({ accountId: account._id });
      await Company.deleteMany({ _id: companyId });
      await Tenant.deleteMany({ _id: { $in: memberships.map((m) => m.tenantId) } });
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
  });

  it('the buyer cannot use the company WhatsApp, and only configuration roles connect the number', async () => {
    const account = await UserAccount.findOne({ email });
    const admin = await User.findOne({ accountId: account._id });
    const tokenAs = (role) => generateAccessToken({ accountId: account._id, userId: admin._id, tenantId: admin.tenantId, role });

    const buyer = tokenAs('cliente');
    for (const [method, path] of [['get', '/api/whatsapp/conversations'], ['get', '/api/whatsapp/history/x'], ['post', '/api/whatsapp/send'], ['post', '/api/whatsapp/disconnect']]) {
      const res = await request(app)[method](path).set('Authorization', `Bearer ${buyer}`).send({});
      expect(res.statusCode).toBe(403);
    }

    const seller = tokenAs('vendedor');
    expect((await request(app).post('/api/whatsapp/disconnect').set('Authorization', `Bearer ${seller}`).send({})).statusCode).toBe(403);
    expect((await request(app).get('/api/whatsapp/config').set('Authorization', `Bearer ${seller}`)).statusCode).toBe(403);
  });

  it('gives the Embedded Signup values without the app secret', async () => {
    const saved = { id: process.env.META_APP_ID, cfg: process.env.META_CONFIG_ID, secret: process.env.META_APP_SECRET };
    process.env.META_APP_ID = '111';
    process.env.META_CONFIG_ID = '222';
    process.env.META_APP_SECRET = 'app-secret-for-tests';
    try {
      const res = await request(app).get('/api/whatsapp/config').set('Authorization', `Bearer ${token}`);
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toMatchObject({ appId: '111', configId: '222' });
      expect(res.body.data.graphApiVersion).toMatch(/^v\d+\.\d+$/);
      expect(JSON.stringify(res.body)).not.toContain('app-secret-for-tests');
    } finally {
      process.env.META_APP_ID = saved.id;
      process.env.META_CONFIG_ID = saved.cfg;
      process.env.META_APP_SECRET = saved.secret;
    }
  });

  it('does not send when notifications are off', async () => {
    const saved = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'false';
    const textSpy = jest.spyOn(whatsappService, 'sendTextMessage');
    const templateSpy = jest.spyOn(whatsappService, 'sendTemplateMessage');
    try {
      const res = await request(app)
        .post('/api/whatsapp/send')
        .set('Authorization', `Bearer ${token}`)
        .send({ companyId, phone: '3001234567', text: 'Hola' });

      expect(res.statusCode).toBe(503);
      expect(textSpy).not.toHaveBeenCalled();
      expect(templateSpy).not.toHaveBeenCalled();
    } finally {
      textSpy.mockRestore();
      templateSpy.mockRestore();
      process.env.ENABLE_NOTIFICATIONS = saved;
    }
  });

  it('a project without its own number cannot send, not even from the Operix number', async () => {
    const saved = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    const spy = jest.spyOn(whatsappService, 'sendTextMessage');
    try {
      const res = await request(app)
        .post('/api/whatsapp/send')
        .set('Authorization', `Bearer ${token}`)
        .send({ companyId, phone: '3001234567', text: 'Hola' });
      expect(res.statusCode).toBe(400);
      expect(spy).not.toHaveBeenCalled();
      expect((await request(app).get(`/api/whatsapp/templates?companyId=${companyId}`).set('Authorization', `Bearer ${token}`)).statusCode).toBe(400);
    } finally {
      spy.mockRestore();
      process.env.ENABLE_NOTIFICATIONS = saved;
    }
  });

  it('edits only templates of the project account, and the notices only with configuration permission', async () => {
    await Company.updateOne({ _id: companyId }, { $set: {
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 't', 'integrations.whatsappPhoneId': 'p', 'integrations.whatsappWabaId': 'w',
    } });
    const account = await UserAccount.findOne({ email });
    const admin = await User.findOne({ accountId: account._id });
    const seller = generateAccessToken({ accountId: account._id, userId: admin._id, tenantId: admin.tenantId, companyId, role: 'auxiliar_cartera' });
    const listSpy = jest.spyOn(whatsappService, 'getTemplates').mockResolvedValue([
      { id: '10', name: 'recordatorio', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [] },
      { id: '11', name: 'operix_bienvenida', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [] },
    ]);
    const editSpy = jest.spyOn(whatsappService, 'editTemplate').mockResolvedValue({ success: true });
    const put = (id, as, body) => request(app).put(`/api/whatsapp/templates/${id}?companyId=${companyId}`).set('Authorization', `Bearer ${as}`).send({ body });
    try {
      expect((await put('99', token, 'Su cuota vence pronto.')).statusCode).toBe(404);
      expect(editSpy).not.toHaveBeenCalled();
      expect((await put('10', token, 'Su cuota vence pronto.')).statusCode).toBe(200);
      expect(editSpy).toHaveBeenCalledWith(expect.anything(), '10', { components: [{ type: 'BODY', text: 'Su cuota vence pronto.' }] });
      const text = 'Hola {{1}}, {{2}} registró {{3}} a su nombre.';
      expect((await put('11', seller, text)).statusCode).toBe(403);
      expect((await put('11', token, text)).statusCode).toBe(200);
      expect(editSpy).toHaveBeenCalledTimes(2);
    } finally {
      listSpy.mockRestore();
      editSpy.mockRestore();
      await Company.updateOne({ _id: companyId }, { $unset: { 'integrations.whatsappConnectedAt': 1, 'integrations.whatsappAccessToken': 1, 'integrations.whatsappPhoneId': 1, 'integrations.whatsappWabaId': 1 } });
    }
  });

  it('sends a template in the requested language, Spanish by default', async () => {
    await Company.updateOne({ _id: companyId }, {
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'token-lang',
      'integrations.whatsappPhoneId': `phone-lang-${Date.now()}`, 'integrations.whatsappWabaId': 'waba-lang',
    });
    const saved = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    const spy = jest.spyOn(whatsappService, 'sendTemplateMessage')
      .mockResolvedValueOnce({ messages: [{ id: `wamid.en.${Date.now()}` }] })
      .mockResolvedValueOnce({ messages: [{ id: `wamid.es.${Date.now()}` }] });
    try {
      const en = await request(app)
        .post('/api/whatsapp/send')
        .set('Authorization', `Bearer ${token}`)
        .send({ companyId, phone: '3001234567', templateName: 'hello_world', language: 'en_US' });
      const es = await request(app)
        .post('/api/whatsapp/send')
        .set('Authorization', `Bearer ${token}`)
        .send({ companyId, phone: '3001234567', templateName: 'recordatorio' });

      expect(en.statusCode).toBe(200);
      expect(es.statusCode).toBe(200);
      expect(spy.mock.calls[0][3]).toBe('en_US');
      expect(spy.mock.calls[1][3]).toBe('es');
    } finally {
      spy.mockRestore();
      process.env.ENABLE_NOTIFICATIONS = saved;
    }
  });
});

// A tenant with two projects, each with its own number: WhatsApp follows the active project
describe('WhatsApp uses the active project, never another one or another tenant', () => {
  const stamp = Date.now();
  const password = 'Password123';
  let token;
  let tenantId;
  let first;
  let second;
  let foreignClient;

  const connected = (n) => ({
    whatsappConnectedAt: new Date(), whatsappAccessToken: `token-${n}`, whatsappPhoneId: `phone-${n}-${stamp}`, whatsappWabaId: `waba-${n}`,
  });
  const as = (req) => req.set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Admin multi', fullName: 'Admin multi', email: `admin.multi.${stamp}@wa-multi.test`,
      password, confirmPassword: password, tenantName: `Tenant multi ${stamp}`, companyName: `Project one ${stamp}`,
    });
    token = res.body.data.accessToken;
    tenantId = res.body.data.company.tenantId;
    first = await Company.findById(res.body.data.company._id);
    first.integrations = connected('one');
    await first.save();
    second = await Company.create({ tenantId, name: `Project two ${stamp}`, slug: `project-two-${stamp}`, integrations: connected('two') });

    const other = await request(app).post('/api/auth/register').send({
      name: 'Other', fullName: 'Other', email: `other.${stamp}@wa-multi.test`,
      password, confirmPassword: password, tenantName: `Tenant other ${stamp}`, companyName: `Other ${stamp}`,
    });
    foreignClient = await Client.create({
      tenantId: other.body.data.company.tenantId, companyId: other.body.data.company._id, name: 'Foreign', idNumber: `F${stamp}`, phone: '3009998877',
    });
  });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: /wa-multi\.test$/ });
    const memberships = await User.find({ accountId: { $in: accounts.map((a) => a._id) } });
    const tenants = memberships.map((m) => m.tenantId);
    await Message.deleteMany({ tenantId: { $in: tenants.map(String) } });
    await Conversation.deleteMany({ tenantId: { $in: tenants.map(String) } });
    await Client.deleteMany({ tenantId: { $in: tenants } });
    await Company.deleteMany({ tenantId: { $in: tenants } });
    await Tenant.deleteMany({ _id: { $in: tenants } });
    await User.deleteMany({ accountId: { $in: accounts.map((a) => a._id) } });
    await UserAccount.deleteMany({ _id: { $in: accounts.map((a) => a._id) } });
  });

  it('sends from the number of the active project', async () => {
    const saved = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    const spy = jest.spyOn(whatsappService, 'sendTextMessage').mockResolvedValue({ messages: [{ id: `wamid.multi.${stamp}` }] });
    try {
      const res = await as(request(app).post(`/api/whatsapp/send?companyId=${second._id}`)).send({ phone: '3001112233', text: 'Hola' });
      expect(res.statusCode).toBe(200);
      expect(spy.mock.calls[0][0].phoneNumberId).toBe(`phone-two-${stamp}`);
    } finally {
      spy.mockRestore();
      process.env.ENABLE_NOTIFICATIONS = saved;
    }
  });

  it('never sends to or links a client of another tenant', async () => {
    const saved = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    const spy = jest.spyOn(whatsappService, 'sendTextMessage').mockResolvedValue({ messages: [{ id: `wamid.foreign.${stamp}` }] });
    try {
      const byId = await as(request(app).post(`/api/whatsapp/send?companyId=${first._id}`)).send({ clientId: foreignClient._id, text: 'Hola' });
      expect(byId.statusCode).toBe(404);
      const byPhone = await as(request(app).post(`/api/whatsapp/send?companyId=${first._id}`)).send({ phone: foreignClient.phone, text: 'Hola' });
      expect(byPhone.statusCode).toBe(200);
      const conv = await Conversation.findOne({ tenantId: String(tenantId), waId: { $regex: '3009998877$' } });
      expect(conv.clientId).toBeFalsy();
    } finally {
      spy.mockRestore();
      process.env.ENABLE_NOTIFICATIONS = saved;
    }
  });

  it('lists only the conversations of the active project', async () => {
    const res = await as(request(app).get(`/api/whatsapp/conversations?companyId=${first._id}`));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.some((c) => c.waId.endsWith('3001112233'))).toBe(false);
  });

  it('opens the history of a number that is not a buyer, only inside its project', async () => {
    const own = await Conversation.findOne({ tenantId: String(tenantId), waId: { $regex: '3009998877$' } });
    const res = await as(request(app).get(`/api/whatsapp/history/conversation/${own._id}?companyId=${first._id}`));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    const otherProject = await Conversation.findOne({ tenantId: String(tenantId), waId: { $regex: '3001112233$' } });
    const leak = await as(request(app).get(`/api/whatsapp/history/conversation/${otherProject._id}?companyId=${first._id}`));
    expect(leak.body.data).toEqual([]);
  });

  it('disconnecting only touches the active project', async () => {
    const res = await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    expect(res.statusCode).toBe(200);
    expect((await Company.findById(first._id)).integrations.whatsappPhoneId).toBe(`phone-one-${stamp}`);
    expect((await Company.findById(second._id)).integrations.whatsappPhoneId).toBeFalsy();
  });

  // Meta is mocked: the access token skips the code exchange and the ids come from the signup
  const connectWith = async (mode, registerOk = true) => {
    const saved = { id: process.env.META_APP_ID, secret: process.env.META_APP_SECRET };
    process.env.META_APP_ID = 'app-test';
    process.env.META_APP_SECRET = 'secret-test';
    const calls = [];
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
      if (String(url).endsWith('/register') && !registerOk) {
        return { ok: false, json: async () => ({ error: { message: 'Number already in use' } }) };
      }
      return { ok: true, json: async () => ({ success: true, display_phone_number: '+57 300 000 0000', verified_name: 'Proyecto' }) };
    });
    try {
      const res = await as(request(app).post(`/api/whatsapp/connect?companyId=${second._id}`))
        .send({ code: 'EA-test-token', wabaId: `waba-new-${stamp}`, phoneNumberId: `phone-new-${stamp}`, ...(mode && { mode }) });
      return { res, register: calls.find((c) => c.url.endsWith(`/phone-new-${stamp}/register`)) };
    } finally {
      fetchSpy.mockRestore();
      process.env.META_APP_ID = saved.id;
      process.env.META_APP_SECRET = saved.secret;
    }
  };

  it('connecting with coexistence (the default) does not register the number again', async () => {
    const { res, register } = await connectWith(undefined);
    expect(res.statusCode).toBe(200);
    expect(register).toBeUndefined();
    expect((await Company.findById(second._id)).integrations.whatsappConnectionMode).toBe('coexistence');
  });

  it('connecting with the Meta window rejects a number that another project or Operix already uses', async () => {
    await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    const taken = `phone-one-${stamp}`;
    const platformNumber = await PlatformWhatsappNumber.create({ wabaId: 'w', phoneNumberId: `phone-operix-${stamp}`, mode: 'cloud', accessTokenEncrypted: 'v1:a:b:c' });
    const saved = { id: process.env.META_APP_ID, secret: process.env.META_APP_SECRET };
    Object.assign(process.env, { META_APP_ID: 'app-test', META_APP_SECRET: 'secret-test' });
    const calls = [];
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      calls.push(String(url));
      if (String(url).includes('/debug_token')) {
        return { ok: true, json: async () => ({ data: { granular_scopes: [
          { scope: 'whatsapp_business_management', target_ids: [`waba-found-${stamp}`] },
          { scope: 'whatsapp_business_messaging', target_ids: [taken] },
        ] } }) };
      }
      return { ok: true, json: async () => ({ success: true, method: opts.method }) };
    });
    const connect = (body) => as(request(app).post(`/api/whatsapp/connect?companyId=${second._id}`)).send({ code: 'EA-test-token', mode: 'cloud', ...body });
    try {
      const answers = [
        await connect({ wabaId: `waba-x-${stamp}`, phoneNumberId: taken }),
        await connect({}), // the window did not send the ids: Meta says which number it is
        await connect({ wabaId: `waba-x-${stamp}`, phoneNumberId: platformNumber.phoneNumberId }),
      ];
      expect(answers.map((res) => res.statusCode)).toEqual([409, 409, 409]);
      expect(answers[0].body.message).toMatch(/ya está conectado en Operix/);
      // The number of the other project is not touched on Meta either
      expect(calls.filter((url) => /\/(register|subscribed_apps)$/.test(url))).toEqual([]);
      expect((await Company.findById(second._id)).integrations.whatsappPhoneId).toBeFalsy();
      expect((await Company.findById(first._id)).integrations.whatsappPhoneId).toBe(taken);
    } finally {
      fetchSpy.mockRestore();
      await platformNumber.deleteOne();
      Object.assign(process.env, { META_APP_ID: saved.id, META_APP_SECRET: saved.secret });
    }
  });

  it('connecting a new number registers it on the Cloud API with a PIN that never leaves the server', async () => {
    const { res, register } = await connectWith('cloud');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(register.body)).toMatchObject({ messaging_product: 'whatsapp', pin: expect.stringMatching(/^\d{6}$/) });
    const company = await Company.findById(second._id);
    expect(company.integrations.whatsappConnectionMode).toBe('cloud');
    expect(decryptSecret(company.integrations.whatsappPin)).toBe(JSON.parse(register.body).pin);
    const listed = await as(request(app).get(`/api/companies/${second._id}`));
    expect(JSON.stringify(listed.body)).not.toContain('whatsappPin');
  });

  it('answers as soon as the number is saved and creates the default templates in the background', async () => {
    await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    // Meta takes its time with the templates: the connection must not wait for them
    let releaseTemplates;
    const templatesListed = new Promise((resolve) => { releaseTemplates = resolve; });
    const listSpy = jest.spyOn(whatsappService, 'getTemplates').mockImplementation(() => templatesListed.then(() => []));
    const createSpy = jest.spyOn(whatsappService, 'createTemplate').mockResolvedValue({ id: 'tpl-test', status: 'PENDING' });
    try {
      const { res } = await connectWith(undefined);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.templates).toBe('creating');
      expect((await Company.findById(second._id)).integrations.whatsappPhoneId).toBe(`phone-new-${stamp}`);
      expect(createSpy).not.toHaveBeenCalled();

      // The background job still talks to Meta (sample document upload): mocked too
      const savedAppId = process.env.META_APP_ID;
      process.env.META_APP_ID = 'app-test';
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ id: 'upload-session', h: 'sample-handle' }) });
      try {
        releaseTemplates();
        await settleTemplateJobs();
        expect(createSpy).toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
        process.env.META_APP_ID = savedAppId;
      }
    } finally {
      listSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  it('a new number that Meta does not register is not saved as connected', async () => {
    await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    const { res } = await connectWith('cloud', false);
    expect(res.statusCode).toBe(502);
    expect((await Company.findById(second._id)).integrations.whatsappPhoneId).toBeFalsy();
  });

  // Connecting by hand: Meta is mocked; debug_token, the WABA's numbers and the subscription answer per test
  const manualWith = async (body, { tokenInfo = { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] }, numbers } = {}) => {
    const saved = { id: process.env.META_APP_ID, secret: process.env.META_APP_SECRET };
    process.env.META_APP_ID = 'app-test';
    process.env.META_APP_SECRET = 'secret-test';
    const calls = [];
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: opts.method || 'GET', body: opts.body });
      if (u.includes('/debug_token')) return { ok: true, json: async () => ({ data: tokenInfo }) };
      if (u.includes('/phone_numbers')) {
        return { ok: true, json: async () => ({ data: numbers || [{ id: body.phoneNumberId, display_phone_number: '+57 322 000 0000', verified_name: 'Proyecto a mano' }] }) };
      }
      return { ok: true, json: async () => ({ success: true }) };
    });
    try {
      const res = await as(request(app).post(`/api/whatsapp/connect/manual?companyId=${second._id}`)).send(body);
      return { res, calls };
    } finally {
      fetchSpy.mockRestore();
      process.env.META_APP_ID = saved.id;
      process.env.META_APP_SECRET = saved.secret;
    }
  };
  const manualIds = { phoneNumberId: `9${stamp}`, wabaId: `8${stamp}` };

  it('connecting by hand checks the token and the number with Meta, subscribes the app and saves coexistence by default', async () => {
    await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    const listSpy = jest.spyOn(whatsappService, 'getTemplates').mockResolvedValue([]);
    const createSpy = jest.spyOn(whatsappService, 'createTemplate').mockResolvedValue({ id: 'tpl-test', status: 'PENDING' });
    try {
      const { res, calls } = await manualWith({ ...manualIds, accessToken: ' EAAmanual ' });
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toMatchObject({ ...manualIds, displayPhoneNumber: '+57 322 000 0000', mode: 'coexistence', templates: 'creating' });
      expect(JSON.stringify(res.body)).not.toContain('EAAmanual');
      expect(calls.some((c) => c.url.endsWith(`/${manualIds.wabaId}/subscribed_apps`) && c.method === 'POST')).toBe(true);
      expect(calls.some((c) => c.url.endsWith('/register'))).toBe(false);
      const company = await Company.findById(second._id);
      expect(company.integrations).toMatchObject({
        whatsappPhoneId: manualIds.phoneNumberId, whatsappWabaId: manualIds.wabaId, whatsappConnectionMode: 'coexistence',
      });
      expect(decryptSecret(company.integrations.whatsappAccessToken)).toBe('EAAmanual');
      expect((await Company.findById(first._id)).integrations.whatsappPhoneId).toBe(`phone-one-${stamp}`);
      const savedAppId = process.env.META_APP_ID;
      process.env.META_APP_ID = 'app-test';
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ id: 'upload-session', h: 'sample-handle' }) });
      try { await settleTemplateJobs(); } finally { fetchSpy.mockRestore(); process.env.META_APP_ID = savedAppId; }
    } finally {
      listSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  it('connecting by hand saves nothing when the token expires, lacks a permission or the number is not in the WABA', async () => {
    await as(request(app).post(`/api/whatsapp/disconnect?companyId=${second._id}`)).send({});
    const expiring = await manualWith({ ...manualIds, accessToken: 'EAAx' }, { tokenInfo: { is_valid: true, expires_at: 1999999999, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] } });
    expect(expiring.res.statusCode).toBe(400);
    const missing = await manualWith({ ...manualIds, accessToken: 'EAAx' }, { tokenInfo: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_management'] } });
    expect(missing.res.statusCode).toBe(400);
    expect(missing.res.body.message).toContain('whatsapp_business_messaging');
    const elsewhere = await manualWith({ ...manualIds, accessToken: 'EAAx' }, { numbers: [{ id: '111' }] });
    expect(elsewhere.res.statusCode).toBe(400);
    expect(elsewhere.calls.some((c) => c.url.includes('/subscribed_apps'))).toBe(false);
    expect((await Company.findById(second._id)).integrations.whatsappPhoneId).toBeFalsy();
  });

  it('connecting by hand rejects missing data, a PIN outside cloud mode and a number another project uses', async () => {
    expect((await manualWith({ wabaId: manualIds.wabaId, accessToken: 'EAAx' })).res.statusCode).toBe(400);
    expect((await manualWith({ ...manualIds, accessToken: 'EAAx', pin: '123456' })).res.statusCode).toBe(400);
    const first1 = await Company.findById(first._id);
    first1.integrations = { ...first1.integrations.toObject(), whatsappPhoneId: `7${stamp}` };
    await first1.save();
    try {
      const { res, calls } = await manualWith({ phoneNumberId: `7${stamp}`, wabaId: manualIds.wabaId, accessToken: 'EAAx' });
      expect(res.statusCode).toBe(409);
      expect(calls).toHaveLength(0);
    } finally {
      first1.integrations = { ...first1.integrations.toObject(), whatsappPhoneId: `phone-one-${stamp}` };
      await first1.save();
    }
  });

  it('only configuration roles connect by hand', async () => {
    const res = await request(app).post(`/api/whatsapp/connect/manual?companyId=${second._id}`).send({ ...manualIds, accessToken: 'EAAx' });
    expect(res.statusCode).toBe(401);
  });
});
