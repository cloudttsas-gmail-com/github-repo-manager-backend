import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import AuditLog from '../src/models/AuditLog.js';
import PlatformWhatsappNumber from '../src/models/PlatformWhatsappNumber.js';
import PlatformSetting from '../src/models/PlatformSetting.js';
import PlatformMessage from '../src/models/PlatformMessage.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import {
  PLATFORM_TEMPLATES, getServerWhatsAppAccount, reviewTemplates, sendPlatformTemplate, refreshServerWhatsApp,
} from '../src/services/platformWhatsapp.service.js';
import { companyWhatsAppAccount } from '../src/services/whatsappTemplates.service.js';

// Administración › Plataforma › WhatsApp de Operix, with Meta mocked
describe('Operix WhatsApp numbers (superadmin)', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const email = `super.${stamp}@platform-wa.test`;
  let tokenAs;
  let superadmin;
  let project;
  const saved = {};
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'WHATSAPP_SERVER_ACCOUNT_SLUGS',
    'PLATFORM_SECRETS_KEY', 'META_APP_ID', 'META_APP_SECRET', 'ENABLE_NOTIFICATIONS', 'WHATSAPP_SERVER_PROJECTS_ENABLED'];

  // ---- Meta mock: per-WABA templates, every call recorded, failures on demand
  let calls = [];
  let failDeregister = false;
  const templatesByWaba = {};
  const tokens = {
    [`phone-a-${stamp}`]: `EA-token-a-${stamp}`, [`phone-b-${stamp}`]: `EA-token-b-${stamp}`, [`phone-c-${stamp}`]: `EA-token-c-${stamp}`,
  };
  const json = (body, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => body });
  const metaFetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body, auth: opts.headers?.Authorization });
    const path = new URL(u).pathname.replace(/^\/v[\d.]+\//, '');
    if (path.endsWith('/register')) return json({ success: true });
    if (path.endsWith('/deregister')) return failDeregister ? json({ error: { message: 'Temporary Meta error', code: 1 } }, false, 500) : json({ success: true });
    if (path.endsWith('/subscribed_apps')) return json({ success: true });
    if (path.endsWith('/messages')) return json({ messages: [{ id: `wamid.${stamp}` }] });
    if (path.endsWith('/uploads')) return json({ id: `upload:${stamp}` });
    if (path.startsWith('upload:')) return json({ h: `handle-${stamp}` });
    if (path.endsWith('/message_templates')) {
      const waba = path.split('/')[0];
      if (method === 'POST') {
        const body = JSON.parse(opts.body);
        templatesByWaba[waba] = [...(templatesByWaba[waba] || []), { id: `t-${body.name}`, name: body.name, language: body.language, status: 'PENDING' }];
        return json({ id: `t-${body.name}`, status: 'PENDING' });
      }
      return json({ data: templatesByWaba[waba] || [] });
    }
    if (path === 'debug_token') {
      const token = new URL(u).searchParams.get('input_token');
      if (token === `bad-token-${stamp}`) return json({ data: { is_valid: false, error: { message: 'Invalid OAuth access token' } } });
      if (token === `short-token-${stamp}`) return json({ data: { is_valid: true, expires_at: 1900000000, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] } });
      if (token === `scopeless-token-${stamp}`) return json({ data: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_management'] } });
      return json({ data: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] } });
    }
    if (path.endsWith('/phone_numbers')) {
      return json({ data: [{ id: `91${stamp}`, display_phone_number: '+57 300 999 4455', verified_name: 'Operix SAS' }] });
    }
    if (u.includes('fields=name')) return json({ name: `WABA ${path}` });
    if (u.includes('fields=messaging_limit_tier')) return json({ messaging_limit_tier: 'TIER_1K' });
    if (u.includes('fields=')) {
      const phone = path;
      return json({ display_phone_number: `+57 300 ${phone.split('-')[1] === 'a' ? '111' : phone.split('-')[1] === 'b' ? '222' : '333'} 4455`, verified_name: 'Operix', quality_rating: 'GREEN', status: 'CONNECTED', name_status: 'APPROVED' });
    }
    return json({});
  };
  let fetchSpy;

  const as = (role, req) => req.set('Authorization', `Bearer ${tokenAs(role)}`);
  const connect = (letter, mode = 'coexistence', extra = {}) => as('superadmin', request(app).post('/api/platform/whatsapp/numbers')).send({
    code: tokens[`phone-${letter}-${stamp}`], wabaId: `waba-${extra.waba || letter}-${stamp}`, phoneNumberId: `phone-${letter}-${stamp}`, mode, ...extra,
  });
  const numberOf = (letter) => PlatformWhatsappNumber.findOne({ phoneNumberId: `phone-${letter}-${stamp}` });

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `env-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: `env-phone-${stamp}`, WHATSAPP_WABA_ID: `env-waba-${stamp}`,
      PLATFORM_SECRETS_KEY: 'a'.repeat(64), META_APP_ID: 'app-test', META_APP_SECRET: 'secret-test', ENABLE_NOTIFICATIONS: 'true',
    });
    delete process.env.WHATSAPP_SERVER_ACCOUNT_SLUGS;
    // The first request opens the database connection
    const res = await request(app).post('/api/auth/register').send({
      name: 'Super', fullName: 'Super Admin', email, password, confirmPassword: password, tenantName: `Tenant pwa ${stamp}`, companyName: `Project pwa ${stamp}`,
    });
    await Promise.all([PlatformWhatsappNumber.deleteMany({}), PlatformSetting.deleteMany({}), PlatformMessage.deleteMany({})]);
    project = await Company.findById(res.body.data.company._id);
    const account = await UserAccount.findOne({ email });
    superadmin = await User.findOne({ accountId: account._id });
    tokenAs = (role) => generateAccessToken({ accountId: account._id, userId: superadmin._id, tenantId: superadmin.tenantId, role });
    await refreshServerWhatsApp();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(metaFetch);
  });

  beforeEach(() => { calls = []; failDeregister = false; });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    await Promise.all([PlatformWhatsappNumber.deleteMany({}), PlatformSetting.deleteMany({}), PlatformMessage.deleteMany({})]);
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

  it('only the superadmin gets in: every other role, tenant_admin included, gets 403', async () => {
    for (const role of ['tenant_admin', 'company_admin', 'gerente', 'jefe_cartera', 'cliente']) {
      expect((await as(role, request(app).get('/api/platform/whatsapp'))).statusCode).toBe(403);
      expect((await as(role, request(app).put('/api/platform/whatsapp/sender')).send({ numberId: null })).statusCode).toBe(403);
      expect((await as(role, request(app).post('/api/platform/whatsapp/numbers')).send({})).statusCode).toBe(403);
    }
    expect((await request(app).get('/api/platform/whatsapp')).statusCode).toBe(401);
    const res = await as('superadmin', request(app).get('/api/platform/whatsapp'));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.source).toBe('env');
    expect(res.body.data.env).toEqual({ phoneNumberId: `env-phone-${stamp}`, wabaId: `env-waba-${stamp}` });
    expect(JSON.stringify(res.body)).not.toContain(`env-token-${stamp}`);
  });

  it('without numbers the server variables send; the first number connected becomes the sender', async () => {
    expect((await getServerWhatsAppAccount()).accessToken).toBe(`env-token-${stamp}`);
    const res = await connect('a');
    expect(res.statusCode).toBe(201);
    expect(res.body.data.number.isSender).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/register'))).toBe(false); // coexistence: already registered
    const account = await getServerWhatsAppAccount();
    expect(account).toMatchObject({ accessToken: `EA-token-a-${stamp}`, phoneNumberId: `phone-a-${stamp}`, source: 'panel' });
  });

  it('keeps the token encrypted and never returns it', async () => {
    const stored = await PlatformWhatsappNumber.findOne({ phoneNumberId: `phone-a-${stamp}` }).lean();
    expect(stored.accessTokenEncrypted).toMatch(/^v1:/);
    expect(stored.accessTokenEncrypted).not.toContain(`token-a-${stamp}`);
    const res = await as('superadmin', request(app).get('/api/platform/whatsapp'));
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(`EA-token-a-${stamp}`);
    expect(body).not.toContain('accessTokenEncrypted');
    expect(res.body.data.numbers[0]).toMatchObject({ displayPhone: '+57 300 111 4455', qualityRating: 'GREEN', messagingLimit: 'TIER_1K', mode: 'coexistence', isSender: true });
  });

  it('a cloud number needs a 6-digit PIN, is registered with it and is not the sender; a repeated number is 409', async () => {
    expect((await connect('b', 'cloud')).statusCode).toBe(400);
    const res = await connect('b', 'cloud', { pin: '123456' });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.number.isSender).toBe(false);
    expect(JSON.parse(calls.find((c) => c.url.endsWith(`/phone-b-${stamp}/register`)).body)).toMatchObject({ pin: '123456' });
    expect(JSON.stringify(res.body)).not.toContain('123456');
    expect((await connect('b', 'cloud', { pin: '123456' })).statusCode).toBe(409);
  });

  it('there is one sender only: choosing another replaces it, and the cached account follows at once', async () => {
    const b = await numberOf('b');
    const res = await as('superadmin', request(app).put('/api/platform/whatsapp/sender')).send({ numberId: b._id });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.review.templates[0]).toMatchObject({ name: 'operix_prueba_plataforma', state: 'missing' });
    expect((await getServerWhatsAppAccount()).phoneNumberId).toBe(`phone-b-${stamp}`);
    const overview = await as('superadmin', request(app).get('/api/platform/whatsapp'));
    expect(overview.body.data.numbers.filter((n) => n.isSender).map((n) => n.phoneNumberId)).toEqual([`phone-b-${stamp}`]);

    // null goes back to the variables
    await as('superadmin', request(app).put('/api/platform/whatsapp/sender')).send({ numberId: null });
    expect((await getServerWhatsAppAccount()).accessToken).toBe(`env-token-${stamp}`);
    await as('superadmin', request(app).put('/api/platform/whatsapp/sender')).send({ numberId: b._id });
  });

  it('the sender cannot be disconnected or released (409)', async () => {
    const b = await numberOf('b');
    expect((await as('superadmin', request(app).delete(`/api/platform/whatsapp/numbers/${b._id}`))).statusCode).toBe(409);
    expect((await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${b._id}/release`)).send({ confirm: '573002224455' })).statusCode).toBe(409);
    expect(await numberOf('b')).toBeTruthy();
  });

  it('releasing a cloud number deregisters it and unsubscribes the last one of its WABA; when Meta fails nothing is deleted', async () => {
    const a = await numberOf('a');
    const b = await numberOf('b');
    await as('superadmin', request(app).put('/api/platform/whatsapp/sender')).send({ numberId: a._id });

    expect((await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${b._id}/release`)).send({ confirm: '999' })).statusCode).toBe(400);

    failDeregister = true;
    const failed = await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${b._id}/release`)).send({ confirm: '+57 300 222 4455' });
    expect(failed.statusCode).toBe(502);
    expect(failed.body.message).toContain('Temporary Meta error');
    expect(await numberOf('b')).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    failDeregister = false;
    calls = [];
    const res = await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${b._id}/release`)).send({ confirm: '+57 300 222 4455' });
    expect(res.statusCode).toBe(200);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/phone-b-${stamp}/deregister`))).toBe(true);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/waba-b-${stamp}/subscribed_apps`))).toBe(true);
    expect(await numberOf('b')).toBeNull();
    expect(await AuditLog.findOne({ action: 'PLATFORM_WHATSAPP_RELEASE', targetId: String(b._id) })).toBeTruthy();
  });

  it('releasing a coexistence number unsubscribes without deregistering, and keeps the subscription while its WABA has another number', async () => {
    // c shares WABA a: the subscription stays
    await connect('c', 'coexistence', { waba: 'a' });
    let c = await numberOf('c');
    const shared = await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${c._id}/release`)).send({ confirm: '573003334455' });
    expect(shared.statusCode).toBe(200);
    expect(shared.body.data.keptSubscription).toBe(true);
    expect(calls.some((c2) => c2.url.endsWith('/deregister') || c2.method === 'DELETE')).toBe(false);

    // alone in its WABA: unsubscribed, never deregistered, with the steps for the phone
    await connect('c', 'coexistence');
    c = await numberOf('c');
    calls = [];
    const res = await as('superadmin', request(app).post(`/api/platform/whatsapp/numbers/${c._id}/release`)).send({ confirm: '573003334455' });
    expect(res.statusCode).toBe(200);
    expect(calls.some((x) => x.url.endsWith('/deregister'))).toBe(false);
    expect(calls.some((x) => x.method === 'DELETE' && x.url.endsWith(`/waba-c-${stamp}/subscribed_apps`))).toBe(true);
    expect(res.body.data.nextSteps).toContain('Desconectar cuenta');
  });

  it('disconnecting only forgets the number in Operix: nothing is called on Meta', async () => {
    await connect('c', 'coexistence');
    const c = await numberOf('c');
    calls = [];
    const res = await as('superadmin', request(app).delete(`/api/platform/whatsapp/numbers/${c._id}`));
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([]);
    expect(await numberOf('c')).toBeNull();
  });

  it('reviews the templates of a WABA: approved, in review, rejected (with the reason) and missing', async () => {
    const extra = ['operix_t_pending', 'operix_t_rejected', 'operix_t_missing'];
    extra.forEach((name) => { PLATFORM_TEMPLATES[name] = { category: 'UTILITY', components: () => [] }; });
    templatesByWaba[`waba-a-${stamp}`] = [
      { name: 'operix_prueba_plataforma', language: 'es', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola {{1}}' }] },
      { name: 'operix_t_pending', language: 'es', status: 'PENDING' },
      { name: 'operix_t_rejected', language: 'es', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' },
    ];
    try {
      const review = await reviewTemplates(await getServerWhatsAppAccount());
      const state = Object.fromEntries(review.templates.map((t) => [t.name, t.state]));
      expect(state).toEqual({ operix_prueba_plataforma: 'approved', operix_t_pending: 'pending', operix_t_rejected: 'rejected', operix_t_missing: 'missing' });
      expect(review.templates.find((t) => t.name === 'operix_t_rejected').reason).toBe('INVALID_FORMAT');
      expect(review.counts).toMatchObject({ approved: 1, pending: 1, rejected: 1, missing: 1 });
    } finally {
      extra.forEach((name) => { delete PLATFORM_TEMPLATES[name]; });
    }
  });

  it('a template missing in the WABA of the sender is not sent, no other WABA is tried, and the reason is kept', async () => {
    const result = await sendPlatformTemplate({ to: '3001234567', templateName: 'operix_aviso_inexistente', context: 'test' });
    expect(result.success).toBe(false);
    expect(result.error).toContain(`WABA waba-a-${stamp}`);
    expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(false);
    expect(calls.filter((c) => c.url.includes('/message_templates')).every((c) => c.url.includes(`waba-a-${stamp}`))).toBe(true);
    const recorded = await PlatformMessage.findOne({ templateName: 'operix_aviso_inexistente' }).lean();
    expect(recorded).toMatchObject({ status: 'skipped', wabaId: `waba-a-${stamp}`, to: '••••••4567' });
  });

  it('creates the missing Operix templates in a WABA', async () => {
    templatesByWaba[`waba-a-${stamp}`] = [];
    const res = await as('superadmin', request(app).post(`/api/platform/whatsapp/wabas/waba-a-${stamp}/templates/defaults`));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.results).toEqual([{ name: 'operix_prueba_plataforma', result: 'created', status: 'PENDING' }]);
    expect(res.body.data.review.templates[0].state).toBe('pending');

    const all = await as('superadmin', request(app).get(`/api/platform/whatsapp/wabas/waba-a-${stamp}/templates/all`));
    expect(all.statusCode).toBe(200);
    expect(all.body.data[0]).toMatchObject({ name: 'operix_prueba_plataforma', status: 'PENDING', operix: true, use: 'platform' });
    expect((await as('tenant_admin', request(app).get(`/api/platform/whatsapp/wabas/waba-a-${stamp}/templates/all`))).statusCode).toBe(403);
  });

  it('the test sends from the chosen number, is recorded in the audit and stops at 10 per hour', async () => {
    templatesByWaba[`waba-a-${stamp}`] = [{ name: 'operix_prueba_plataforma', language: 'es', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola {{1}}' }] }];
    const a = await numberOf('a');
    const res = await as('superadmin', request(app).post('/api/platform/whatsapp/test')).send({ numberId: a._id, to: '3001234567', templateName: 'operix_prueba_plataforma' });
    expect(res.statusCode).toBe(200);
    const sent = calls.find((c) => c.url.endsWith('/messages'));
    expect(sent.url).toContain(`/phone-a-${stamp}/messages`);
    expect(sent.auth).toBe(`Bearer EA-token-a-${stamp}`);
    const logged = await AuditLog.findOne({ action: 'PLATFORM_WHATSAPP_TEST' }).lean();
    expect(logged.details).toMatchObject({ sentTo: '••••••4567', result: 'sent' });

    const account = await UserAccount.findOne({ email });
    await AuditLog.insertMany(Array.from({ length: 9 }, () => ({
      userId: account._id, userFullName: 'Super Admin', role: 'superadmin', action: 'PLATFORM_WHATSAPP_TEST', module: 'PLATFORM_WHATSAPP', tenantId: superadmin.tenantId,
    })));
    const limited = await as('superadmin', request(app).post('/api/platform/whatsapp/test')).send({ numberId: a._id, to: '3001234567', templateName: 'operix_prueba_plataforma' });
    expect(limited.statusCode).toBe(429);
  });

  it('lists when each template goes out and edits one, keeping its variables and buttons', async () => {
    const waba = `waba-a-${stamp}`;
    templatesByWaba[waba] = [
      {
        id: 't-bienvenida', name: 'operix_bienvenida', language: 'es', status: 'APPROVED', category: 'UTILITY',
        components: [
          { type: 'BODY', text: 'Hola {{1}}, {{2}} confirma el registro de tu compra de {{3}}.', example: { body_text: [['Laura', 'Horizonte', 'el lote 12']] } },
          { type: 'FOOTER', text: 'Inmobiliaria Demo' },
          { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Consultar', url: 'https://x/p/{{1}}', example: ['https://x/p/a'] }] },
        ],
      },
      { id: 't-codigo', name: 'operix_codigo', language: 'es', status: 'APPROVED', category: 'AUTHENTICATION', components: [{ type: 'BODY', text: 'Tu código es {{1}}.' }] },
      { id: 't-recibo', name: 'operix_pago_recibido', language: 'es', status: 'PENDING', category: 'UTILITY', components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hola {{1}}' }] },
    ];
    const all = await as('superadmin', request(app).get(`/api/platform/whatsapp/wabas/${waba}/templates/all`));
    const byName = Object.fromEntries(all.body.data.map((t) => [t.name, t]));
    expect(byName.operix_bienvenida.trigger).toMatchObject({ to: 'Comprador' });
    expect(byName.operix_bienvenida.trigger.when).toMatch(/vender un inmueble/);
    expect(byName.operix_bienvenida.editBlock).toBeNull();
    expect(byName.operix_codigo.editBlock).toMatch(/texto fijo/);
    expect(byName.operix_pago_recibido.editBlock).toMatch(/revisando/);

    const url = `/api/platform/whatsapp/wabas/${waba}/templates/t-bienvenida`;
    const lost = await as('superadmin', request(app).put(url)).send({ body: 'Hola {{1}}, tu compra quedó registrada en {{2}}. Gracias.' });
    expect(lost.statusCode).toBe(400);
    expect(lost.body.message).toMatch(/\{\{3\}\}/);
    expect((await as('superadmin', request(app).put(url)).send({ body: '{{1}} {{2}} {{3}} hola' })).statusCode).toBe(400);
    expect((await as('superadmin', request(app).put(`/api/platform/whatsapp/wabas/${waba}/templates/t-codigo`)).send({ body: 'Hola' })).statusCode).toBe(400);
    expect((await as('tenant_admin', request(app).put(url)).send({ body: 'x' })).statusCode).toBe(403);

    calls = [];
    const ok = await as('superadmin', request(app).put(url)).send({ body: 'Hola {{1}}, {{2}} registró la compra de {{3}}. Gracias.', footer: 'Operix' });
    expect(ok.statusCode).toBe(200);
    const edit = calls.find((c) => c.method === 'POST' && c.url.endsWith('/t-bienvenida'));
    const sent = JSON.parse(edit.body);
    expect(sent.components.find((c) => c.type === 'BODY')).toMatchObject({ text: 'Hola {{1}}, {{2}} registró la compra de {{3}}. Gracias.', example: { body_text: [['Laura', 'Horizonte', 'el lote 12']] } });
    expect(sent.components.find((c) => c.type === 'FOOTER').text).toBe('Operix');
    expect(sent.components.find((c) => c.type === 'BUTTONS').buttons[0].text).toBe('Consultar');
    expect(sent.category).toBeUndefined();
    const logged = await AuditLog.findOne({ action: 'PLATFORM_WHATSAPP_TEMPLATE_EDIT' }).lean();
    expect(logged.details).toMatchObject({ name: 'operix_bienvenida', fromStatus: 'APPROVED', after: { footer: 'Operix' } });
  });

  it('the project list sends with the sender number outside production only', async () => {
    expect(companyWhatsAppAccount(project)).toBeNull();
    const res = await as('superadmin', request(app).put('/api/platform/whatsapp/server-projects')).send({ companyIds: [String(project._id)] });
    expect(res.statusCode).toBe(200);
    expect(companyWhatsAppAccount(project)).toMatchObject({ phoneNumberId: `phone-a-${stamp}`, own: false });

    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const blocked = await as('superadmin', request(app).put('/api/platform/whatsapp/server-projects')).send({ companyIds: [] });
      expect(blocked.statusCode).toBe(403);
      // In production the saved list is ignored: the project has no number
      expect(companyWhatsAppAccount(project)).toBeNull();
    } finally {
      process.env.NODE_ENV = env;
    }
    await as('superadmin', request(app).put('/api/platform/whatsapp/server-projects')).send({ companyIds: [] });
    expect(companyWhatsAppAccount(project)).toBeNull();
  });

  it('outside production the WABA of the sender also gets the notices of the demo projects, signed by their inmobiliaria', async () => {
    templatesByWaba[`waba-a-${stamp}`] = [{ name: 'operix_prueba_plataforma', language: 'es', status: 'APPROVED' }];
    await as('superadmin', request(app).put('/api/platform/whatsapp/server-projects')).send({ companyIds: [String(project._id)] });
    try {
      const res = await as('superadmin', request(app).post(`/api/platform/whatsapp/wabas/waba-a-${stamp}/templates/defaults`));
      expect(res.statusCode).toBe(200);
      const created = res.body.data.results.filter((r) => r.result === 'created').map((r) => r.name);
      expect(created).toEqual(expect.arrayContaining(['operix_codigo', 'operix_bienvenida', 'operix_pago_recibido', 'operix_estado_cuenta', 'operix_cuota_vencida']));
      expect(res.body.data.results.filter((r) => r.result === 'error')).toEqual([]);
      // Every template went to the sender's WABA, with the PDF header sample where the notice carries one
      const posted = calls.filter((c) => c.method === 'POST' && c.url.includes('/message_templates'));
      expect(posted.every((c) => c.url.includes(`waba-a-${stamp}`))).toBe(true);
      const receipt = JSON.parse(posted.find((c) => JSON.parse(c.body).name === 'operix_pago_recibido').body);
      expect(receipt.components.find((c) => c.type === 'HEADER')).toMatchObject({ format: 'DOCUMENT' });
      expect(res.body.data.review.total).toBe(res.body.data.review.templates.length);
      expect(res.body.data.review.templates.map((t) => t.name)).toContain('operix_bienvenida');
    } finally {
      await as('superadmin', request(app).put('/api/platform/whatsapp/server-projects')).send({ companyIds: [] });
    }
  });

  it('keeps every change in the history', async () => {
    const res = await as('superadmin', request(app).get('/api/platform/whatsapp/history'));
    expect(res.statusCode).toBe(200);
    const actions = new Set(res.body.data.map((r) => r.action));
    ['CONNECT', 'SENDER', 'DISCONNECT', 'RELEASE', 'TEMPLATES_DEFAULTS', 'TEST', 'SERVER_PROJECTS']
      .forEach((a) => expect(actions.has(`PLATFORM_WHATSAPP_${a}`)).toBe(true));
  });

  it('registers a number by hand: Meta checks the token, the WABA and the number before anything is kept', async () => {
    const manual = (extra = {}) => as('superadmin', request(app).post('/api/platform/whatsapp/numbers/manual')).send({
      phoneNumberId: `91${stamp}`, wabaId: `92${stamp}`, accessToken: `system-token-${stamp}`, ...extra,
    });
    const rejected = async (extra, status, text) => {
      const res = await manual(extra);
      expect(res.status).toBe(status);
      expect(res.body.message).toMatch(text);
      expect(await PlatformWhatsappNumber.exists({ phoneNumberId: `91${stamp}` })).toBeNull();
    };
    await rejected({ accessToken: '' }, 400, /token/);
    await rejected({ accessToken: `bad-token-${stamp}` }, 400, /no acepta el token/);
    await rejected({ accessToken: `short-token-${stamp}` }, 400, /vence/);
    await rejected({ accessToken: `scopeless-token-${stamp}` }, 400, /whatsapp_business_messaging/);
    await rejected({ phoneNumberId: `93${stamp}` }, 400, /no está en esa cuenta/);
    await rejected({ pin: '12' }, 400, /PIN/);
    expect(calls.some((c) => c.url.includes('/subscribed_apps'))).toBe(false);

    calls = [];
    const res = await as('superadmin', request(app).post('/api/platform/whatsapp/numbers/manual')).send({
      phoneNumberId: `91${stamp}`, wabaId: `92${stamp}`, accessToken: ` system-token-${stamp} `, pin: '123456',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.number).toMatchObject({ source: 'manual', mode: 'cloud', phoneNumberId: `91${stamp}`, wabaId: `92${stamp}` });
    expect(JSON.stringify(res.body)).not.toContain(`system-token-${stamp}`);
    expect(calls.find((c) => c.url.endsWith('/register'))).toMatchObject({ method: 'POST', auth: `Bearer system-token-${stamp}` });
    expect(calls.find((c) => c.url.endsWith(`92${stamp}/subscribed_apps`))).toMatchObject({ method: 'POST' });
    const saved = await PlatformWhatsappNumber.findOne({ phoneNumberId: `91${stamp}` }).select('+accessTokenEncrypted');
    expect(saved.accessTokenEncrypted).not.toContain(`system-token-${stamp}`);
    const audited = await AuditLog.findOne({ action: 'PLATFORM_WHATSAPP_REGISTER_MANUAL', targetId: String(saved._id) });
    expect(audited).not.toBeNull();

    expect((await manual()).status).toBe(409);
    await PlatformWhatsappNumber.deleteOne({ _id: saved._id });
    await PlatformSetting.updateOne({ key: 'whatsapp', senderNumberId: saved._id }, { $set: { senderNumberId: null } });
    await refreshServerWhatsApp();
  });
});
