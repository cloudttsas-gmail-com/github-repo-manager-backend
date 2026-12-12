import crypto from 'crypto';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import AuditLog from '../src/models/AuditLog.js';
import PlatformConversation from '../src/models/PlatformConversation.js';
import PlatformChatMessage from '../src/models/PlatformChatMessage.js';
import PlatformWhatsappNumber from '../src/models/PlatformWhatsappNumber.js';
import PlatformSetting from '../src/models/PlatformSetting.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { refreshServerWhatsApp } from '../src/services/platformWhatsapp.service.js';
import { whatsappService } from '../src/services/whatsapp.service.js';

// Administración › Plataforma › Conversaciones de Operix, with Meta mocked
describe('Operix WhatsApp inbox (superadmin)', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const email = `super.${stamp}@platform-inbox.test`;
  const operixPhone = `env-phone-${stamp}`;
  const contact = `57300${String(stamp).slice(-7)}`;
  let tokenAs;
  let superadmin;
  const saved = {};
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'META_APP_SECRET', 'ENABLE_NOTIFICATIONS'];

  let calls = [];
  let sent = 0;
  const json = (body, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => body });
  const metaFetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body });
    if (u.endsWith('/messages')) { sent += 1; return json({ messages: [{ id: `wamid.${stamp}.${sent}` }] }); }
    if (u.includes('/message_templates')) {
      return json({ data: [
        { name: 'operix_aviso', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{1}}, tu cuota de {{2}} vence pronto.' }, { type: 'FOOTER', text: 'Operix' }] },
        { name: 'operix_borrador', language: 'es', status: 'PENDING', components: [{ type: 'BODY', text: 'No sale' }] },
      ] });
    }
    return json({});
  };
  let fetchSpy;

  const as = (role, req) => req.set('Authorization', `Bearer ${tokenAs(role)}`);
  const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET).update(raw).digest('hex');
  const webhook = (value) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: operixPhone }, ...value } }] }] });
    return request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(raw)).send(raw);
  };
  const until = async (check) => {
    for (let i = 0; i < 50; i += 1) {
      const result = await check();
      if (result) return result;
      await new Promise((r) => setTimeout(r, 40));
    }
    return check();
  };

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `env-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: operixPhone, WHATSAPP_WABA_ID: `env-waba-${stamp}`,
      META_APP_SECRET: 'inbox-secret', ENABLE_NOTIFICATIONS: 'true',
    });
    const res = await request(app).post('/api/auth/register').send({
      name: 'Super', fullName: 'Super Inbox', email, password, confirmPassword: password, tenantName: `Tenant inbox ${stamp}`, companyName: `Project inbox ${stamp}`,
    });
    expect(res.statusCode).toBe(201);
    await Promise.all([PlatformWhatsappNumber.deleteMany({}), PlatformSetting.deleteMany({}), PlatformConversation.deleteMany({}), PlatformChatMessage.deleteMany({})]);
    const account = await UserAccount.findOne({ email });
    superadmin = await User.findOne({ accountId: account._id });
    tokenAs = (role) => generateAccessToken({ accountId: account._id, userId: superadmin._id, tenantId: superadmin.tenantId, role });
    await refreshServerWhatsApp();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(metaFetch);
  });

  beforeEach(() => { calls = []; });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    await Promise.all([PlatformConversation.deleteMany({}), PlatformChatMessage.deleteMany({})]);
    const account = await UserAccount.findOne({ email });
    if (account) {
      await AuditLog.deleteMany({ userId: account._id });
      await Company.deleteMany({ tenantId: superadmin.tenantId });
      await Tenant.deleteMany({ _id: superadmin.tenantId });
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    await refreshServerWhatsApp();
  });

  it('only the superadmin reads or writes the chats', async () => {
    for (const role of ['tenant_admin', 'company_admin', 'gerente', 'cliente']) {
      expect((await as(role, request(app).get('/api/platform/whatsapp/conversations'))).statusCode).toBe(403);
      expect((await as(role, request(app).post('/api/platform/whatsapp/conversations/send-template')).send({})).statusCode).toBe(403);
    }
  });

  it('a template sent from the panel opens the chat and shows its text with the values; free text waits for an answer', async () => {
    const pending = await as('superadmin', request(app).post('/api/platform/whatsapp/conversations/send-template')).send({ to: contact, templateName: 'operix_borrador' });
    expect(pending.statusCode).toBe(400);
    const missing = await as('superadmin', request(app).post('/api/platform/whatsapp/conversations/send-template')).send({ to: contact, templateName: 'operix_aviso', params: ['Ana'] });
    expect(missing.statusCode).toBe(400);

    const res = await as('superadmin', request(app).post('/api/platform/whatsapp/conversations/send-template')).send({ to: contact, templateName: 'operix_aviso', params: ['Ana', 'diciembre'] });
    expect(res.statusCode).toBe(201);
    const posted = JSON.parse(calls.find((c) => c.url.endsWith('/messages')).body);
    expect(posted.template).toMatchObject({ name: 'operix_aviso', components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: 'diciembre' }] }] });

    const chat = await as('superadmin', request(app).get(`/api/platform/whatsapp/conversations/${res.body.data.conversationId}`));
    expect(chat.statusCode).toBe(200);
    expect(chat.body.data.conversation).toMatchObject({ waId: contact, windowOpen: false });
    const [message] = chat.body.data.messages;
    expect(message).toMatchObject({ direction: 'outbound', type: 'template', templateName: 'operix_aviso', status: 'sent', context: 'panel', sentBy: { name: 'Super Inbox' } });
    expect(message.rendered).toMatchObject({ text: 'Hola Ana, tu cuota de diciembre vence pronto.', footer: 'Operix' });
    expect(chat.body.data.templates.map((t) => t.name)).toEqual(['operix_aviso']);

    const text = await as('superadmin', request(app).post(`/api/platform/whatsapp/conversations/${res.body.data.conversationId}/messages`)).send({ text: 'Hola' });
    expect(text.statusCode).toBe(409);
  });

  it('an answer to the Operix number lands in the chat, opens the 24-hour window and delivery updates never go back', async () => {
    const res = await webhook({ contacts: [{ wa_id: contact, profile: { name: 'Ana Inmobiliaria' } }], messages: [{ from: contact, id: `wamid.in.${stamp}`, type: 'text', text: { body: '¿Cuándo me llega el recibo?' } }] });
    expect(res.statusCode).toBe(200);
    const conversation = await until(() => PlatformConversation.findOne({ waId: contact, unreadCount: 1 }).lean());
    expect(conversation).toMatchObject({ phoneNumberId: operixPhone, profileName: 'Ana Inmobiliaria', lastMessage: '¿Cuándo me llega el recibo?' });

    const list = await as('superadmin', request(app).get('/api/platform/whatsapp/conversations?search=Ana'));
    expect(list.body.data[0]).toMatchObject({ waId: contact, unreadCount: 1, windowOpen: true });

    const chat = await as('superadmin', request(app).get(`/api/platform/whatsapp/conversations/${conversation._id}`));
    expect(chat.body.data.messages.map((m) => m.direction)).toEqual(['outbound', 'inbound']);
    expect((await PlatformConversation.findById(conversation._id)).unreadCount).toBe(0);

    const reply = await as('superadmin', request(app).post(`/api/platform/whatsapp/conversations/${conversation._id}/messages`)).send({ text: 'Hoy mismo te llega.' });
    expect(reply.statusCode).toBe(201);
    const out = await PlatformChatMessage.findOne({ conversationId: conversation._id, type: 'text', direction: 'outbound' }).lean();
    expect(out).toMatchObject({ body: 'Hoy mismo te llega.', status: 'sent', sentBy: { name: 'Super Inbox' } });

    await webhook({ statuses: [{ id: out.waMessageId, status: 'read' }] });
    await until(async () => (await PlatformChatMessage.findById(out._id)).status === 'read');
    await webhook({ statuses: [{ id: out.waMessageId, status: 'delivered' }] });
    await new Promise((r) => setTimeout(r, 200));
    expect((await PlatformChatMessage.findById(out._id)).status).toBe('read');

    // Meta repeats events: the same message is kept once
    await webhook({ messages: [{ from: contact, id: `wamid.in.${stamp}`, type: 'text', text: { body: '¿Cuándo me llega el recibo?' } }] });
    await new Promise((r) => setTimeout(r, 200));
    expect(await PlatformChatMessage.countDocuments({ conversationId: conversation._id, direction: 'inbound' })).toBe(1);
  });

  it('a WhatsApp user with a username who shares no phone (BSUID) lands in the chat, gets answers and keeps one chat once the phone comes', async () => {
    const bsuid = `CO.${stamp}0042`;
    const phone = `57301${String(stamp).slice(-7)}`;
    await webhook({ contacts: [{ user_id: bsuid, profile: { name: 'Sebas', username: 'sebas' } }], messages: [{ from_user_id: bsuid, id: `wamid.bsuid.${stamp}`, type: 'text', text: { body: 'Hola Operix' } }] });
    const conversation = await until(() => PlatformConversation.findOne({ waId: bsuid }).lean());
    expect(conversation).toMatchObject({ phoneNumberId: operixPhone, userId: bsuid, profileName: 'Sebas', lastMessage: 'Hola Operix', unreadCount: 1 });

    const list = await as('superadmin', request(app).get('/api/platform/whatsapp/conversations?search=Sebas'));
    expect(list.body.data[0]).toMatchObject({ waId: bsuid, contact: null, windowOpen: true });

    // The answer goes to the BSUID in `recipient`: Meta has no phone to put in `to`
    const reply = await as('superadmin', request(app).post(`/api/platform/whatsapp/conversations/${conversation._id}/messages`)).send({ text: 'Hola, ¿en qué te ayudo?' });
    expect(reply.statusCode).toBe(201);
    const send = JSON.parse(calls.find((c) => c.url.endsWith('/messages')).body);
    expect(send.recipient).toBe(bsuid);
    expect(send.to).toBeUndefined();
    expect(await PlatformChatMessage.countDocuments({ conversationId: conversation._id, direction: 'outbound', body: 'Hola, ¿en qué te ayudo?' })).toBe(1);

    // Later Meta shares the phone too: the same chat takes it
    await webhook({ contacts: [{ wa_id: phone, user_id: bsuid, profile: { name: 'Sebas' } }], messages: [{ from: phone, from_user_id: bsuid, id: `wamid.bsuid2.${stamp}`, type: 'text', text: { body: 'Sigo aquí' } }] });
    const updated = await until(async () => {
      const c = await PlatformConversation.findById(conversation._id).lean();
      return c?.waId === phone ? c : null;
    });
    expect(updated).toMatchObject({ waId: phone, userId: bsuid, lastMessage: 'Sigo aquí' });
    expect(await PlatformConversation.countDocuments({ userId: bsuid })).toBe(1);
    expect(await PlatformChatMessage.countDocuments({ conversationId: conversation._id, direction: 'inbound' })).toBe(2);
  });

  it("a project's own number never writes in Operix's inbox", async () => {
    const before = await PlatformChatMessage.countDocuments();
    await whatsappService.sendTemplateMessage({ accessToken: 'project-token', phoneNumberId: `project-phone-${stamp}`, wabaId: 'project-waba', own: true }, contact, 'operix_aviso', 'es', []);
    expect(await PlatformChatMessage.countDocuments()).toBe(before);
  });
});
