import { jest } from '@jest/globals';
import request from 'supertest';

// The email sender (Resend) is mocked: every email is kept in `emails`, nothing leaves the machine
const emails = [];
let emailResult = { success: true, provider: 'resend' };
jest.unstable_mockModule('../src/utils/notifications.js', () => ({
  sendEmail: jest.fn(async (to, subject, html) => { emails.push({ to, subject, html }); return emailResult; }),
  sendWhatsApp: jest.fn(async () => ({ success: true, provider: 'disabled' })),
}));
const { default: app } = await import('../src/app.js');
const { PLATFORM_TEMPLATES, refreshServerWhatsApp } = await import('../src/services/platformWhatsapp.service.js');
const {
  TENANT_TEMPLATES, AUTOMATIC_KINDS, tenantRecipient, runSubscriptionNotices, applyMarketingOptOut, fillTemplateBody, longDate, templateFor,
} = await import('../src/services/tenantMessages.service.js');
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import AuditLog from '../src/models/AuditLog.js';
import PlatformSetting from '../src/models/PlatformSetting.js';
import PlatformMessage from '../src/models/PlatformMessage.js';
import PlatformMessagingSetting from '../src/models/PlatformMessagingSetting.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// Mensajes de Operix a las inmobiliarias (planes/2026-12-10-plantillas-operix-inmobiliarias.md, part 1), with Meta mocked
describe('Operix messages to the inmobiliarias', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const superEmail = `super.${stamp}@tenant-msgs.test`;
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'ENABLE_NOTIFICATIONS', 'FRONTEND_URL', 'API_URL'];
  const saved = {};
  const WABA = `env-waba-${stamp}`;
  const createdTenants = [];
  let superadmin;
  let tokenAs;

  // ---- Meta mock: templates of the sender's WABA and every message sent
  let calls = [];
  let templates = [];
  let failMessages = false;
  let failMode = null; // '500', '429' or 'network': Meta failing on its side
  let messageCount = 0;
  const json = (body, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => body });
  const metaFetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (u.includes('/messages')) {
      if (failMode === 'network') throw new TypeError('fetch failed');
      if (failMode === '500') return json({ error: { message: 'Service temporarily unavailable', code: 2 } }, false, 500);
      if (failMode === '429') return json({ error: { message: 'Rate limit hit', code: 130429 } }, false, 429);
      return failMessages ? json({ error: { message: 'Recipient phone number not in allowed list', code: 131030 } }, false) : json({ messages: [{ id: `wamid.${stamp}.${(messageCount += 1)}` }] });
    }
    if (u.includes('/message_templates')) {
      if (method === 'POST') return json({ id: 't-new', status: 'PENDING' });
      return json({ data: templates });
    }
    return json({});
  };
  const approveAll = () => {
    templates = Object.keys(PLATFORM_TEMPLATES).map((name) => ({ id: `t-${name}`, name, language: 'es', status: 'APPROVED', category: PLATFORM_TEMPLATES[name].category }));
  };
  const sent = () => calls.filter((c) => c.url.includes('/messages')).map((c) => c.body);
  const bodyParams = (message) => message.template.components.find((c) => c.type === 'body').parameters.map((p) => p.text);
  const buttonParam = (message) => message.template.components.find((c) => c.type === 'button')?.parameters?.[0]?.text;

  const as = (role, req) => req.set('Authorization', `Bearer ${tokenAs(role)}`);
  const createTenant = (extra = {}) => as('superadmin', request(app).post('/api/tenants/create-with-admin')).send({
    tenantName: `Inmobiliaria ${stamp} ${createdTenants.length}`, fullName: 'Carlos Rodríguez', email: `admin.${stamp}.${createdTenants.length}@tenant-msgs.test`,
    password, adminPhone: '300 123 4567', marketingOptIn: true, ...extra,
  }).then((res) => { if (res.body?.data?.tenant?._id) createdTenants.push(res.body.data.tenant._id); return res; });

  /** A tenant with its first tenant_admin, straight in the database. */
  const seedTenant = async ({ adminPhone = '3001112233', tenantPhone, status = 'active', subscriptionEnd, optIn = false, name, businessType } = {}) => {
    const tenant = await Tenant.create({ name: name || `Seed ${stamp} ${createdTenants.length}`, status, phone: tenantPhone, subscriptionEnd, businessType, platformMessages: { marketingOptIn: optIn } });
    createdTenants.push(tenant._id);
    const account = await UserAccount.create({ email: `seed.${stamp}.${createdTenants.length}@tenant-msgs.test`, passwordHash: password, fullName: 'Laura Gómez', phone: adminPhone || '' });
    await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return tenant;
  };

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `env-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: `env-phone-${stamp}`, WHATSAPP_WABA_ID: WABA,
      ENABLE_NOTIFICATIONS: 'true', FRONTEND_URL: 'https://app.operix.test', API_URL: 'https://api.operix.test',
    });
    const res = await request(app).post('/api/auth/register').send({
      name: 'Super', fullName: 'Super Admin', email: superEmail, password, confirmPassword: password, tenantName: `Operix ${stamp}`, companyName: `Operix ${stamp}`,
    });
    await Promise.all([PlatformSetting.deleteMany({}), PlatformMessage.deleteMany({}), PlatformMessagingSetting.deleteMany({})]);
    const account = await UserAccount.findOne({ email: superEmail });
    superadmin = await User.findOne({ accountId: account._id });
    createdTenants.push(superadmin.tenantId);
    expect(res.statusCode).toBe(201);
    tokenAs = (role) => generateAccessToken({ accountId: account._id, userId: superadmin._id, tenantId: superadmin.tenantId, role });
    await refreshServerWhatsApp();
    jest.spyOn(global, 'fetch').mockImplementation(metaFetch);
  });

  beforeEach(() => { calls = []; failMessages = false; failMode = null; approveAll(); emails.length = 0; emailResult = { success: true, provider: 'resend' }; });
  const mailTo = (address) => emails.filter((e) => e.to === address);

  afterAll(async () => {
    jest.restoreAllMocks();
    const memberships = await User.find({ tenantId: { $in: createdTenants } });
    await UserAccount.deleteMany({ _id: { $in: memberships.map((m) => m.accountId) } });
    await User.deleteMany({ tenantId: { $in: createdTenants } });
    await Company.deleteMany({ tenantId: { $in: createdTenants } });
    await AuditLog.deleteMany({ tenantId: { $in: createdTenants } });
    await Tenant.deleteMany({ _id: { $in: createdTenants } });
    await Promise.all([PlatformSetting.deleteMany({}), PlatformMessage.deleteMany({}), PlatformMessagingSetting.deleteMany({})]);
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    await refreshServerWhatsApp();
  });

  // ------------------------------------------------------------------ templates

  it('defines Operix\'s own templates for the inmobiliarias, following Meta\'s rules', () => {
    expect(Object.keys(PLATFORM_TEMPLATES)).toEqual([
      'operix_prueba_plataforma', 'plataforma_bienvenida', 'plataforma_bienvenida_conjunto', 'plataforma_por_vencer_conjunto', 'plataforma_acceso_equipo', 'plataforma_invitacion_superadmin', 'plataforma_suscripcion_por_vencer', 'plataforma_suscripcion_vencida',
      'plataforma_cuenta_suspendida', 'plataforma_cuenta_reactivada', 'plataforma_seguimiento', 'plataforma_novedades',
    ]);
    expect(PLATFORM_TEMPLATES.plataforma_novedades.category).toBe('MARKETING');
    for (const [name, definition] of Object.entries(PLATFORM_TEMPLATES)) {
      if (name !== 'plataforma_novedades') expect(definition.category).toBe('UTILITY');
      expect(definition.trigger).toMatchObject({ to: expect.any(String), when: expect.any(String) });
      const components = definition.components();
      const body = components.find((c) => c.type === 'BODY');
      expect(body.text.trim().startsWith('{{')).toBe(false);
      expect(body.text.trim().replace(/[.!?¿]+$/, '').endsWith('}}')).toBe(false);
      expect(body.example.body_text[0]).toHaveLength(new Set(body.text.match(/\{\{\d+\}\}/g)).size);
      expect(components.find((c) => c.type === 'FOOTER').text).toBe('Operix');
    }
    const button = (name) => PLATFORM_TEMPLATES[name].components().find((c) => c.type === 'BUTTONS')?.buttons[0];
    expect(button('plataforma_bienvenida')).toMatchObject({ type: 'URL', text: 'Entrar a Operix', url: 'https://app.operix.test/{{1}}' });
    expect(button('plataforma_cuenta_reactivada')).toMatchObject({ type: 'URL', text: 'Entrar a Operix', url: 'https://app.operix.test/admin/login' });
    expect(button('plataforma_novedades')).toMatchObject({ type: 'URL', text: 'Ver novedades', url: 'https://app.operix.test/{{1}}' });
    expect(button('plataforma_seguimiento')).toBeUndefined();
    expect(TENANT_TEMPLATES.welcome).toBe('plataforma_bienvenida');
    expect(PLATFORM_TEMPLATES.plataforma_bienvenida.category).toBe('UTILITY');
    expect(fillTemplateBody('plataforma_bienvenida', { name: 'Laura', agency: 'Lotes del Sur' }))
      .toBe('Hola Laura, Lotes del Sur ya tiene su cuenta en Operix. Entra para conectar el WhatsApp de tus proyectos y cargar tus inmuebles. Si necesitas ayuda, responde este mensaje.');
    expect(fillTemplateBody('plataforma_suscripcion_por_vencer', { name: 'Laura', agency: 'Lotes del Sur', date: '15 de diciembre de 2026' }))
      .toBe('Hola Laura, el plan de Lotes del Sur en Operix vence el 15 de diciembre de 2026. Responde este mensaje para renovarlo y seguir enviando avisos a tus compradores.');
    expect(PLATFORM_TEMPLATES.plataforma_suscripcion_por_vencer.fields.map((f) => f.key)).toEqual(['name', 'agency', 'date']);
    expect(fillTemplateBody('plataforma_seguimiento', { name: 'Laura', topic: 'tu plan' }))
      .toBe('Hola Laura, te escribimos de Operix sobre tu plan. ¿Tienes un momento?');
  });

  // ------------------------------------------------------------------ recipient

  it('writes to the phone of the first tenant_admin, or else to the inmobiliaria\'s phone; without a valid one there is no recipient', async () => {
    const withAdmin = await seedTenant({ adminPhone: '3101234567', tenantPhone: '3209998877' });
    expect(await tenantRecipient(withAdmin)).toMatchObject({ to: '+573101234567', name: 'Laura', source: 'admin' });
    const tenantOnly = await seedTenant({ adminPhone: '', tenantPhone: '+57 320 999 8877' });
    expect(await tenantRecipient(tenantOnly)).toMatchObject({ to: '+573209998877', source: 'tenant' });
    const none = await seedTenant({ adminPhone: '601 555 1234', tenantPhone: '' });
    const missing = await tenantRecipient(none);
    expect(missing.to).toBeNull();
    expect(missing.reason).toMatch(/celular/);
  });

  // ------------------------------------------------------------------ automatic messages start off

  it('every automatic message starts off until the superadmin turns it on', async () => {
    const overview = await as('superadmin', request(app).get('/api/platform/messages'));
    expect(overview.body.data.setting.automatic).toEqual(Object.fromEntries(AUTOMATIC_KINDS.map((kind) => [kind, false])));
    // Both channels on for every message (the on/off switch above still decides the automatic ones)
    expect(overview.body.data.setting.channels).toEqual(Object.fromEntries(Object.keys(TENANT_TEMPLATES).map((kind) => [kind, { whatsapp: true, email: true }])));
    const res = await createTenant();
    expect(res.statusCode).toBe(201);
    expect(res.body.data.welcome).toMatchObject({ sent: false, reason: expect.stringMatching(/apagada/) });
    expect(sent()).toHaveLength(0);
    expect(emails).toHaveLength(0);
    const on = await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ automatic: Object.fromEntries(AUTOMATIC_KINDS.map((kind) => [kind, true])) });
    expect(on.statusCode).toBe(200);
  });

  // ------------------------------------------------------------------ creating an inmobiliaria

  it('creating an inmobiliaria asks for the admin\'s WhatsApp and keeps it on the account, with the opt-in', async () => {
    const missing = await createTenant({ adminPhone: '' });
    expect(missing.statusCode).toBe(400);
    expect(missing.body.message).toMatch(/WhatsApp/);
    expect((await createTenant({ adminPhone: '6015551234' })).statusCode).toBe(400);

    const res = await createTenant();
    expect(res.statusCode).toBe(201);
    const account = await UserAccount.findById(res.body.data.admin._id);
    expect(account.phone).toBe('+573001234567');
    const tenant = await Tenant.findById(res.body.data.tenant._id);
    expect(tenant.platformMessages.marketingOptIn).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/tokenHash|passwordSetup/);
  });

  it('names the first project as asked, or after the inmobiliaria when no name comes', async () => {
    const named = await createTenant({ projectName: '  Marbella Campestre Club  ' });
    expect(named.statusCode).toBe(201);
    const project = await Company.findOne({ tenantId: named.body.data.tenant._id });
    expect(project.name).toBe('Marbella Campestre Club');
    expect(project.slug).toMatch(/^marbella-campestre-club-\d{6}$/);

    const unnamed = await createTenant({ projectName: '   ' });
    expect(unnamed.statusCode).toBe(201);
    const fallback = await Company.findOne({ tenantId: unnamed.body.data.tenant._id });
    expect(fallback.name).toBe(unnamed.body.data.tenant.name);
  });

  it('takes a foreign WhatsApp with its country code and sends the welcome there', async () => {
    expect((await createTenant({ adminPhone: '555 123 4567' })).statusCode).toBe(400);
    calls = [];
    const res = await createTenant({ adminPhone: '+1 555 123 4567' });
    expect(res.statusCode).toBe(201);
    expect((await UserAccount.findById(res.body.data.admin._id)).phone).toBe('+15551234567');
    expect(res.body.data.welcome).toMatchObject({ sent: true });
    expect(sent()[0].to).toBe('15551234567');
  });

  it('sends the welcome from Operix\'s number with a one-time link to create the password', async () => {
    const res = await createTenant();
    expect(res.body.data.welcome).toMatchObject({ sent: true });
    const [message] = sent();
    expect(calls.find((c) => c.url.includes('/messages')).url).toContain(`/env-phone-${stamp}/messages`);
    expect(message.to).toBe('573001234567');
    expect(message.template.name).toBe('plataforma_bienvenida');
    expect(bodyParams(message)).toEqual(['Carlos', res.body.data.tenant.name]);
    const link = buttonParam(message);
    expect(link).toMatch(/^admin\/create-password\/[A-Za-z0-9_-]{30,}$/);
    const token = link.split('/').pop();

    const recorded = await PlatformMessage.findOne({ tenantId: res.body.data.tenant._id, templateName: 'plataforma_bienvenida', channel: 'whatsapp' }).lean();
    expect(recorded).toMatchObject({ status: 'sent', trigger: 'automatic', kind: 'welcome', to: '••••••••4567' });

    // The same welcome by email, to the admin's own address, with the login email and the same link
    expect(res.body.data.welcome.channels).toMatchObject({ whatsapp: { sent: true }, email: { sent: true } });
    const [mail] = mailTo(res.body.data.admin.email);
    expect(mail.subject).toMatch(/Operix/);
    expect(mail.html).toContain(res.body.data.admin.email);
    expect(mail.html).toContain(`https://app.operix.test/${link}`);
    expect(await PlatformMessage.findOne({ tenantId: res.body.data.tenant._id, channel: 'email' }).lean()).toMatchObject({ status: 'sent', kind: 'welcome' });

    // The link opens once
    const check = await request(app).get(`/api/auth/password-setup/${token}`);
    expect(check.statusCode).toBe(200);
    expect(check.body.data).toMatchObject({ fullName: 'Carlos Rodríguez', businessType: 'real_estate' });
    expect((await request(app).post('/api/auth/password-setup').send({ token, password: 'corta' })).statusCode).toBe(400);
    const done = await request(app).post('/api/auth/password-setup').send({ token, password: 'NuevaClave2026' });
    expect(done.statusCode).toBe(200);
    expect((await request(app).post('/api/auth/password-setup').send({ token, password: 'OtraClave2026' })).statusCode).toBe(400);
    expect((await request(app).get(`/api/auth/password-setup/${token}`)).statusCode).toBe(400);
    const login = await request(app).post('/api/auth/login').send({ email: res.body.data.admin.email, password: 'NuevaClave2026' });
    expect(login.statusCode).toBe(200);
  });

  it('when the welcome cannot go out the inmobiliaria is still created, says why and can be sent again', async () => {
    templates = templates.filter((t) => t.name !== 'plataforma_bienvenida');
    emailResult = { success: false, error: 'Resend is down' };
    const res = await createTenant();
    expect(res.statusCode).toBe(201);
    expect(res.body.data.welcome.sent).toBe(false);
    expect(res.body.data.welcome.channels.whatsapp.reason).toMatch(/plataforma_bienvenida no existe/);
    expect(res.body.data.welcome.channels.email.reason).toMatch(/Resend is down/);
    expect(sent()).toHaveLength(0);
    emailResult = { success: true, provider: 'resend' };
    expect(await Tenant.exists({ _id: res.body.data.tenant._id })).toBeTruthy();

    approveAll();
    const again = await as('superadmin', request(app).post(`/api/platform/messages/tenants/${res.body.data.tenant._id}/welcome`));
    expect(again.statusCode).toBe(200);
    expect(again.body.data).toMatchObject({ sent: true, channels: { whatsapp: { sent: true }, email: { sent: true } } });
    expect(buttonParam(sent()[0])).toMatch(/^admin\/create-password\//);
    expect(await AuditLog.findOne({ action: 'PLATFORM_MESSAGES_WELCOME', targetId: String(res.body.data.tenant._id) })).toBeTruthy();
    expect((await as('tenant_admin', request(app).post(`/api/platform/messages/tenants/${res.body.data.tenant._id}/welcome`))).statusCode).toBe(403);
  });

  it('the welcome does not go out when it is turned off', async () => {
    await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ automatic: { welcome: false } });
    try {
      const res = await createTenant();
      expect(res.statusCode).toBe(201);
      expect(res.body.data.welcome).toMatchObject({ sent: false });
      expect(res.body.data.welcome.reason).toMatch(/apagada/);
      expect(sent()).toHaveLength(0);
    } finally {
      await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ automatic: { welcome: true } });
    }
  });

  it('self-registration never sends a WhatsApp from Operix\'s number, even with a phone', async () => {
    const email = `self.${stamp}@tenant-msgs.test`;
    const res = await request(app).post('/api/auth/register').send({
      name: 'Ana', fullName: 'Ana Pérez', email, password, confirmPassword: password, tenantName: `Propia ${stamp}`, companyName: `Propia ${stamp}`, phone: '3159876543',
    });
    expect(res.statusCode).toBe(201);
    createdTenants.push(res.body.data.tenant._id);
    expect(sent()).toHaveLength(0);
    expect(res.body.data.welcome).toBeUndefined();
    expect(await PlatformMessage.exists({ tenantId: res.body.data.tenant._id })).toBeNull();
  });

  it('the welcome only goes to the admin\'s own WhatsApp and email: never the login email to the inmobiliaria\'s phone', async () => {
    const tenant = await seedTenant({ adminPhone: '', tenantPhone: '3209997766' });
    const res = await as('superadmin', request(app).post(`/api/platform/messages/tenants/${tenant._id}/welcome`));
    expect(sent()).toHaveLength(0);
    expect(res.body.data.channels.whatsapp).toMatchObject({ sent: false, reason: expect.stringMatching(/WhatsApp del administrador/) });
    // The admin's own email still gets it, with the link to create the password
    expect(res.body.data.channels.email).toMatchObject({ sent: true });
    const admin = await User.findOne({ tenantId: tenant._id }).populate('accountId').lean();
    expect(mailTo(admin.accountId.email)[0].html).toMatch(/admin\/create-password\//);

    // Without an admin, neither the inmobiliaria's phone nor its email get the welcome
    emails.length = 0;
    const orphan = await Tenant.create({ name: `Sin admin ${stamp}`, status: 'active', phone: '3209997700', email: `sinadmin.${stamp}@tenant-msgs.test` });
    createdTenants.push(orphan._id);
    const none = await as('superadmin', request(app).post(`/api/platform/messages/tenants/${orphan._id}/welcome`));
    expect(none.body.data.sent).toBe(false);
    expect(none.body.data.channels.email.reason).toMatch(/correo del administrador/);
    expect(emails).toHaveLength(0);
    // Other messages do fall back to the inmobiliaria's phone and email
    await as('superadmin', request(app).put(`/api/tenants/${orphan._id}`)).send({ status: 'suspended' });
    expect(sent().map((m) => m.to)).toEqual(['573209997700']);
    expect(mailTo(`sinadmin.${stamp}@tenant-msgs.test`)).toHaveLength(1);

    calls = [];
    const own = await seedTenant({ adminPhone: '3209997755' });
    await as('superadmin', request(app).post(`/api/platform/messages/tenants/${own._id}/welcome`));
    expect(buttonParam(sent()[0])).toMatch(/^admin\/create-password\//);
  });

  it('a database failure while loading the settings never breaks creating or updating an inmobiliaria', async () => {
    const spy = jest.spyOn(PlatformMessagingSetting, 'findOneAndUpdate').mockRejectedValue(new Error('db hiccup'));
    try {
      const res = await createTenant();
      expect(res.statusCode).toBe(201);
      expect(res.body.data.welcome).toMatchObject({ sent: false });
      const update = await as('superadmin', request(app).put(`/api/tenants/${res.body.data.tenant._id}`)).send({ status: 'suspended' });
      expect(update.statusCode).toBe(200);
      expect(update.body.data.platformMessage).toMatchObject({ sent: false });
    } finally {
      spy.mockRestore();
    }
  });

  // ------------------------------------------------------------------ suspend and reactivate

  it('suspending and reactivating an inmobiliaria tells its admin', async () => {
    const tenant = await seedTenant({ adminPhone: '3101234567' });
    const suspend = await as('superadmin', request(app).put(`/api/tenants/${tenant._id}`)).send({ status: 'suspended' });
    expect(suspend.statusCode).toBe(200);
    expect(sent().map((m) => m.template.name)).toEqual(['plataforma_cuenta_suspendida']);
    expect(bodyParams(sent()[0])).toEqual(['Laura', tenant.name]);

    calls = [];
    await as('superadmin', request(app).put(`/api/tenants/${tenant._id}`)).send({ status: 'suspended', name: tenant.name });
    expect(sent()).toHaveLength(0); // no change, no message

    await as('superadmin', request(app).put(`/api/tenants/${tenant._id}`)).send({ status: 'active' });
    expect(sent().map((m) => m.template.name)).toEqual(['plataforma_cuenta_reactivada']);

    // Leaving suspended for a trial is a reactivation too
    const trial = await seedTenant({ adminPhone: '3101234568', status: 'suspended' });
    calls = [];
    await as('superadmin', request(app).put(`/api/tenants/${trial._id}`)).send({ status: 'trial' });
    expect(sent().map((m) => m.template.name)).toEqual(['plataforma_cuenta_reactivada']);
  });

  // ------------------------------------------------------------------ daily subscription notices

  it('warns N days before the plan ends and the day after it ended, once per subscription end', async () => {
    const now = new Date('2026-12-10T15:00:00-05:00');
    const day = (offset) => new Date(now.getTime() + offset * 24 * 60 * 60 * 1000);
    const soon = await seedTenant({ adminPhone: '3101110001', subscriptionEnd: day(5) });
    const later = await seedTenant({ adminPhone: '3101110002', subscriptionEnd: day(20) });
    const ended = await seedTenant({ adminPhone: '3101110003', subscriptionEnd: day(-1) });
    const old = await seedTenant({ adminPhone: '3101110004', subscriptionEnd: day(-40) });
    const suspended = await seedTenant({ adminPhone: '3101110005', subscriptionEnd: day(3), status: 'suspended' });

    await runSubscriptionNotices(now, { force: true });
    const byPhone = Object.fromEntries(sent().map((m) => [m.to, m]));
    expect(byPhone['573101110001'].template.name).toBe('plataforma_suscripcion_por_vencer');
    expect(bodyParams(byPhone['573101110001'])).toEqual(['Laura', soon.name, '15 de diciembre de 2026']);
    expect(byPhone['573101110003'].template.name).toBe('plataforma_suscripcion_vencida');
    expect(bodyParams(byPhone['573101110003'])).toEqual(['Laura', ended.name, '9 de diciembre de 2026']);
    expect(byPhone['573101110002']).toBeUndefined();
    expect(byPhone['573101110004']).toBeUndefined();
    expect(byPhone['573101110005']).toBeUndefined();
    expect([later, old, suspended]).toHaveLength(3);

    // Idempotent: a second run sends nothing more
    calls = [];
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to.startsWith('5731011100'))).toHaveLength(0);

    // A new end date is a new subscription: it is warned again
    await Tenant.updateOne({ _id: soon._id }, { subscriptionEnd: day(6) });
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101110001')).toHaveLength(1);
  });

  it('reads the subscription end as the calendar day it was saved with (UTC midnight)', async () => {
    expect(longDate(new Date('2026-12-15T00:00:00Z'))).toBe('15 de diciembre de 2026');
    const end = new Date('2026-12-20T00:00:00Z');
    const tenant = await seedTenant({ adminPhone: '3101117701', subscriptionEnd: end });
    // The day it ends (evening in Bogotá, already the 21st in UTC) it is still «por vencer», never «vencida»
    await runSubscriptionNotices(new Date('2026-12-20T20:00:00-05:00'), { force: true });
    const [first] = sent().filter((m) => m.to === '573101117701');
    expect(first.template.name).toBe('plataforma_suscripcion_por_vencer');
    expect(bodyParams(first)).toEqual(['Laura', tenant.name, '20 de diciembre de 2026']);
    expect(await PlatformMessage.exists({ dedupeKey: `${tenant._id}:plataforma_suscripcion_por_vencer:2026-12-20:whatsapp` })).toBeTruthy();
    expect(await PlatformMessage.exists({ dedupeKey: `${tenant._id}:plataforma_suscripcion_por_vencer:2026-12-20:email` })).toBeTruthy();
    // The day after, «vencida»
    calls = [];
    await runSubscriptionNotices(new Date('2026-12-21T09:30:00-05:00'), { force: true });
    const [second] = sent().filter((m) => m.to === '573101117701');
    expect(second.template.name).toBe('plataforma_suscripcion_vencida');
    expect(bodyParams(second)).toEqual(['Laura', tenant.name, '20 de diciembre de 2026']);
  });

  it('when Meta fails on its side the notice is tried again in the next round; a refusal is not', async () => {
    const now = new Date('2026-12-10T15:00:00-05:00');
    const end = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    for (const [mode, phone] of [['500', '3101118801'], ['429', '3101118802'], ['network', '3101118803']]) {
      const tenant = await seedTenant({ adminPhone: phone, subscriptionEnd: end });
      failMode = mode;
      await runSubscriptionNotices(now, { force: true });
      const failed = await PlatformMessage.findOne({ tenantId: tenant._id, channel: 'whatsapp' }).lean();
      expect(failed).toMatchObject({ status: 'failed' });
      expect(failed.dedupeKey).toBeUndefined();
      failMode = null;
      calls = [];
      await runSubscriptionNotices(now, { force: true });
      expect(sent().filter((m) => m.to === `57${phone}`)).toHaveLength(1);
    }
    // Meta refusing the message (4xx) is final for that subscription end
    const refused = await seedTenant({ adminPhone: '3101118804', subscriptionEnd: end });
    failMessages = true;
    await runSubscriptionNotices(now, { force: true });
    expect((await PlatformMessage.findOne({ tenantId: refused._id, channel: 'whatsapp' }).lean()).dedupeKey).toBeTruthy();
    failMessages = false;
    calls = [];
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101118804')).toHaveLength(0);
  });

  it('a send left half-done («sending») for hours no longer blocks the notice', async () => {
    const now = new Date('2026-12-10T15:00:00-05:00');
    const end = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    const day = end.toISOString().slice(0, 10);
    const stale = await seedTenant({ adminPhone: '3101119901', subscriptionEnd: end });
    const fresh = await seedTenant({ adminPhone: '3101119902', subscriptionEnd: end });
    await PlatformMessage.create({ status: 'sending', templateName: 'plataforma_suscripcion_por_vencer', tenantId: stale._id, channel: 'whatsapp', dedupeKey: `${stale._id}:plataforma_suscripcion_por_vencer:${day}:whatsapp` });
    await PlatformMessage.collection.updateOne({ tenantId: stale._id, status: 'sending' }, { $set: { createdAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } });
    await PlatformMessage.create({ status: 'sending', templateName: 'plataforma_suscripcion_por_vencer', tenantId: fresh._id, channel: 'whatsapp', dedupeKey: `${fresh._id}:plataforma_suscripcion_por_vencer:${day}:whatsapp` });
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101119901')).toHaveLength(1);
    expect(sent().filter((m) => m.to === '573101119902')).toHaveLength(0);
  });

  it('the days before and each automatic message are set from the panel', async () => {
    const now = new Date('2026-12-10T15:00:00-05:00');
    const tenant = await seedTenant({ adminPhone: '3101110009', subscriptionEnd: new Date(now.getTime() + 12 * 24 * 60 * 60 * 1000) });
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101110009')).toHaveLength(0);

    expect((await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ expiringDaysBefore: 0 })).statusCode).toBe(400);
    expect((await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ automatic: { expiring: 'yes' } })).statusCode).toBe(400);
    const saved = await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ expiringDaysBefore: 15, automatic: { expired: false } });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.data.setting).toMatchObject({ expiringDaysBefore: 15, automatic: { expired: false, expiring: true, welcome: true } });
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101110009').map((m) => m.template.name)).toEqual(['plataforma_suscripcion_por_vencer']);
    expect(tenant).toBeTruthy();
    await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ expiringDaysBefore: 7, automatic: { expired: true } });
    expect((await as('gerente', request(app).put('/api/platform/messages/settings')).send({ expiringDaysBefore: 7 })).statusCode).toBe(403);
  });

  // ------------------------------------------------------------------ a residential complex

  describe('a residential complex', () => {
    const complex = (extra = {}) => seedTenant({ businessType: 'residential_complex', name: `Altos del Parque ${stamp} ${createdTenants.length}`, ...extra });
    const adminEmailOf = async (tenant) => (await User.findOne({ tenantId: tenant._id, role: 'tenant_admin' }).populate('accountId').lean()).accountId.email;
    // Words of the real estate messages that make no sense to a complex
    const REAL_ESTATE_WORDS = /lote|comprador|proyecto|inmobiliaria|inmueble|whatsapp/i;
    const expectComplexMail = (mail) => {
      expect(`${mail.subject} ${mail.html}`).not.toMatch(REAL_ESTATE_WORDS);
      expect(mail.html).toContain('Operix · Administración de conjuntos residenciales');
    };

    it('gets its welcome by WhatsApp with its own template and by email, with the same link to create the password', async () => {
      const res = await createTenant({ businessType: 'residential_complex', tenantName: `Conjunto Altos ${stamp}`, marketingOptIn: false });
      expect(res.statusCode).toBe(201);
      expect(res.body.data.passwordLink).toBe(true);
      expect(res.body.data.welcome.sent).toBe(true);
      expect(Object.keys(res.body.data.welcome.channels)).toEqual(['whatsapp', 'email']);
      expect(sent().map((m) => m.template.name)).toEqual(['plataforma_bienvenida_conjunto']);
      expect(bodyParams(sent()[0])).toEqual(['Carlos', `Conjunto Altos ${stamp}`]);
      const [mail] = mailTo(res.body.data.admin.email);
      expectComplexMail(mail);
      expect(mail.html).toContain(`Hola Carlos, ya quedó lista la cuenta de Conjunto Altos ${stamp} en Operix. Toca el botón para crear tu contraseña y entrar. El enlace sirve una sola vez y vence en 7 días. Allí puedes revisar los datos del conjunto; muy pronto podrás cargar los apartamentos y cobrar la administración. Si algo no te queda claro, responde este correo y con gusto te ayudamos.`);
      expect(mail.html).toContain('>Crear mi contraseña</a>');
      const token = mail.html.match(/create-password\/([A-Za-z0-9_-]{30,})/)[1];
      expect(buttonParam(sent()[0])).toBe(`admin/create-password/${token}`);
      // The page of the link speaks to a complex too
      const opened = await request(app).get(`/api/auth/password-setup/${token}`);
      expect(opened.body.data).toMatchObject({ kind: 'team', businessType: 'residential_complex' });
      const rows = await PlatformMessage.find({ tenantId: res.body.data.tenant._id }).lean();
      expect(rows.map((r) => [r.channel, r.status, r.templateName]).sort()).toEqual([
        ['email', 'sent', 'plataforma_bienvenida'], ['whatsapp', 'sent', 'plataforma_bienvenida_conjunto'],
      ]);
    });

    it('while Meta has not approved its template the email goes out and the WhatsApp leaves its reason', async () => {
      templates.find((t) => t.name === 'plataforma_bienvenida_conjunto').status = 'PENDING';
      const res = await createTenant({ businessType: 'residential_complex', tenantName: `Conjunto Espera ${stamp}` });
      expect(res.body.data.welcome).toMatchObject({ sent: true, channels: { email: { sent: true }, whatsapp: { sent: false } } });
      expect(res.body.data.welcome.channels.whatsapp.reason).toContain('plataforma_bienvenida_conjunto está PENDING');
      expect(sent()).toHaveLength(0);
    });

    it('whose owner already has a password gets the link to sign in', async () => {
      const first = await complex();
      const email = await adminEmailOf(first);
      await UserAccount.updateOne({ email }, { lastLogin: new Date() });
      const res = await createTenant({ businessType: 'residential_complex', tenantName: `Conjunto Dos ${stamp}`, email, useExistingAccount: true });
      expect(res.body.data.passwordLink).toBe(false);
      const [mail] = mailTo(email);
      expectComplexMail(mail);
      expect(mail.html).toContain('Toca el botón para entrar con este correo y tu contraseña de siempre.');
      expect(mail.html).toContain('href="https://app.operix.test/admin/login"');
      expect(mail.html).toContain('>Entrar a Operix</a>');
      expect(sent().map((m) => [m.template.name, buttonParam(m)])).toEqual([['plataforma_bienvenida_conjunto', 'admin/login']]);
    });

    it('«Reenviar bienvenida» goes by both channels, with a password link while the replaced password was not created again', async () => {
      const tenant = await complex();
      const email = await adminEmailOf(tenant);
      await UserAccount.updateOne({ email }, { lastLogin: new Date() });
      const resend = () => as('superadmin', request(app).post(`/api/platform/messages/tenants/${tenant._id}/welcome`));
      expect((await resend()).body.data).toMatchObject({ sent: true });
      expect(mailTo(email)[0].html).toContain('admin/login');
      await UserAccount.updateOne({ email }, { passwordReplacedAt: new Date(Date.now() - 60000) });
      expect(Object.keys((await resend()).body.data.channels)).toEqual(['whatsapp', 'email']);
      expect(mailTo(email)[1].html).toContain('admin/create-password/');
      await UserAccount.updateOne({ email }, { passwordCreatedAt: new Date() });
      await resend();
      expect(mailTo(email)[2].html).toContain('admin/login');
      expect(sent().map((m) => m.template.name)).toEqual(Array(3).fill('plataforma_bienvenida_conjunto'));
    });

    it('gets the subscription notices on both channels, once, with the same dates and its own text', async () => {
      const now = new Date('2026-12-10T15:00:00-05:00');
      const soon = await complex({ adminPhone: '3101120001', subscriptionEnd: new Date('2026-12-15T00:00:00Z') });
      const ended = await complex({ adminPhone: '3101120002', subscriptionEnd: new Date('2026-12-09T00:00:00Z') });
      await runSubscriptionNotices(now, { force: true });
      await runSubscriptionNotices(now, { force: true });
      const [soonMail, ...soonRest] = mailTo(await adminEmailOf(soon));
      const [endedMail, ...endedRest] = mailTo(await adminEmailOf(ended));
      expect([soonRest, endedRest]).toEqual([[], []]);
      expect(soonMail.subject).toBe(`El plan de ${soon.name} en Operix vence el 15 de diciembre de 2026`);
      expect(soonMail.html).toContain(`Hola Laura, esperamos que estés muy bien. Te recordamos que el plan de ${soon.name} en Operix vence el 15 de diciembre de 2026. Si ya lo renovaste, no te preocupes. Si necesitas ayuda con la renovación, responde este correo y con gusto te acompañamos.`);
      expect(endedMail.html).toContain(`Hola Laura, el plan de ${ended.name} en Operix venció el 9 de diciembre de 2026. Responde este correo para renovarlo.`);
      [soonMail, endedMail].forEach(expectComplexMail);
      const whatsapps = sent().filter((m) => ['573101120001', '573101120002'].includes(m.to));
      expect(whatsapps.map((m) => [m.to, m.template.name]).sort()).toEqual([
        ['573101120001', 'plataforma_por_vencer_conjunto'], ['573101120002', 'plataforma_suscripcion_vencida'],
      ]);
    });

    it('is told by WhatsApp and email that its account was suspended and reactivated', async () => {
      const tenant = await complex({ adminPhone: '3101120003' });
      const email = await adminEmailOf(tenant);
      const setStatus = (status) => as('superadmin', request(app).put(`/api/tenants/${tenant._id}`)).send({ status });
      const suspended = await setStatus('suspended');
      expect(Object.keys(suspended.body.data.platformMessage.channels)).toEqual(['whatsapp', 'email']);
      await setStatus('active');
      const [first, second] = mailTo(email);
      expect(first.html).toContain(`Hola Laura, la cuenta de ${tenant.name} en Operix está suspendida y tu equipo no puede entrar. Responde este correo para reactivarla.`);
      expect(second.html).toContain(`Hola Laura, la cuenta de ${tenant.name} en Operix está activa otra vez.`);
      [first, second].forEach(expectComplexMail);
      expect(sent().map((m) => [m.to, m.template.name])).toEqual([
        ['573101120003', 'plataforma_cuenta_suspendida'], ['573101120003', 'plataforma_cuenta_reactivada'],
      ]);
    });

    it('every automatic WhatsApp it gets says nothing of real estate', () => {
      for (const kind of AUTOMATIC_KINDS) {
        const { body, fields } = PLATFORM_TEMPLATES[templateFor({ businessType: 'residential_complex' }, kind, 'whatsapp')];
        expect(body).not.toMatch(REAL_ESTATE_WORDS);
        expect(fields.slice(0, 2).map((f) => f.key)).toEqual(['name', 'agency']);
      }
    });

    it('a real estate company keeps its text, its footer and both channels', async () => {
      const res = await createTenant();
      expect(Object.keys(res.body.data.welcome.channels)).toEqual(['whatsapp', 'email']);
      expect(sent().map((m) => m.template.name)).toEqual(['plataforma_bienvenida']);
      const [mail] = mailTo(res.body.data.admin.email);
      expect(mail.subject).toBe(`${res.body.data.tenant.name} ya tiene su cuenta en Operix`);
      expect(mail.html).toContain('Entra para conectar el WhatsApp de tus proyectos y cargar tus inmuebles. Si necesitas ayuda, responde este mensaje.');
      expect(mail.html).toContain('Operix · Cobranza de lotes a plazos');
      expect(mail.html).toContain('>Entrar a Operix</a>');
    });
  });

  // ------------------------------------------------------------------ manual sends

  it('previews and sends a follow-up to the chosen inmobiliarias, with the reason for the ones that cannot get it', async () => {
    const a = await seedTenant({ adminPhone: '3101112201' });
    const b = await seedTenant({ adminPhone: '', tenantPhone: '' });
    const payload = { templateName: 'plataforma_seguimiento', tenantIds: [String(a._id), String(b._id)], values: { topic: 'la conexión de tu WhatsApp' }, channels: { whatsapp: true, email: false } };

    const preview = await as('superadmin', request(app).post('/api/platform/messages/preview')).send(payload);
    expect(preview.statusCode).toBe(200);
    const rows = Object.fromEntries(preview.body.data.rows.map((r) => [r.tenantId, r]));
    expect(rows[String(a._id)]).toMatchObject({ canSend: true, to: '••••••••2201', channels: { whatsapp: { canSend: true }, email: { canSend: false } }, text: 'Hola Laura, te escribimos de Operix sobre la conexión de tu WhatsApp. ¿Tienes un momento?' });
    expect(rows[String(b._id)].canSend).toBe(false);
    expect(sent()).toHaveLength(0);

    expect((await as('superadmin', request(app).post('/api/platform/messages/send')).send(payload)).statusCode).toBe(400); // without confirm
    expect((await as('superadmin', request(app).post('/api/platform/messages/send')).send({ ...payload, templateName: 'plataforma_bienvenida', confirm: true })).statusCode).toBe(400);
    expect((await as('superadmin', request(app).post('/api/platform/messages/send')).send({ ...payload, values: { topic: '' }, confirm: true })).statusCode).toBe(400);

    const res = await as('superadmin', request(app).post('/api/platform/messages/send')).send({ ...payload, confirm: true });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.counts).toMatchObject({ sent: 1, skipped: 1 });
    expect(sent()).toHaveLength(1);
    const audit = await AuditLog.findOne({ action: 'PLATFORM_MESSAGES_SEND' }).sort({ createdAt: -1 }).lean();
    expect(audit.details).toMatchObject({ templateName: 'plataforma_seguimiento', sent: 1, skipped: 1 });
    expect(emails).toHaveLength(0);
    const manual = await PlatformMessage.findOne({ tenantId: a._id, templateName: 'plataforma_seguimiento' }).lean();
    expect(manual).toMatchObject({ trigger: 'manual', status: 'sent', sentBy: { name: 'Super Admin' } });
    const skipped = await PlatformMessage.findOne({ tenantId: b._id, channel: 'whatsapp' }).lean();
    expect(skipped).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/celular/) });

    expect((await as('tenant_admin', request(app).post('/api/platform/messages/send')).send({ ...payload, confirm: true })).statusCode).toBe(403);
  });

  it('news only go to inmobiliarias that accepted them; the superadmin and a NO reply turn them off', async () => {
    const yes = await seedTenant({ adminPhone: '3101113301', optIn: true });
    const no = await seedTenant({ adminPhone: '3101113302', optIn: false });
    const payload = { templateName: 'plataforma_novedades', tenantIds: [String(yes._id), String(no._id)], values: { news: 'ya puedes enviar estados de cuenta por WhatsApp' }, confirm: true };
    const res = await as('superadmin', request(app).post('/api/platform/messages/send')).send(payload);
    expect(res.body.data.counts).toMatchObject({ sent: 1, skipped: 1 });
    expect(sent().map((m) => m.to)).toEqual(['573101113301']);
    expect(buttonParam(sent()[0])).toBe('ayuda');
    expect(res.body.data.results.find((r) => r.tenantId === String(no._id)).reason).toMatch(/novedades/);

    // A NO reply to Operix's number turns them off, only when the last template to that number was the news
    await as('superadmin', request(app).post('/api/platform/messages/send')).send({ templateName: 'plataforma_seguimiento', tenantIds: [String(yes._id)], values: { topic: 'tu cuenta' }, confirm: true });
    expect(await applyMarketingOptOut({ from: '573101113301', text: 'NO' })).toBe(0);
    expect((await Tenant.findById(yes._id)).platformMessages.marketingOptIn).toBe(true);
    await as('superadmin', request(app).post('/api/platform/messages/send')).send(payload);
    expect(await applyMarketingOptOut({ from: '573101113301', text: 'NO' })).toBe(1);
    expect((await Tenant.findById(yes._id)).platformMessages.marketingOptIn).toBe(false);
    expect(await applyMarketingOptOut({ from: '573101113302', text: 'no sé, luego hablamos' })).toBe(0);

    // The superadmin turns them on and off
    const on = await as('superadmin', request(app).put(`/api/platform/messages/tenants/${no._id}/marketing`)).send({ optIn: true });
    expect(on.statusCode).toBe(200);
    expect((await Tenant.findById(no._id)).platformMessages.marketingOptIn).toBe(true);
  });

  it('manual sends answer 503 while WhatsApp is off in the environment', async () => {
    process.env.ENABLE_NOTIFICATIONS = 'false';
    try {
      const tenant = await seedTenant();
      const res = await as('superadmin', request(app).post('/api/platform/messages/send')).send({ templateName: 'plataforma_seguimiento', tenantIds: [String(tenant._id)], values: { topic: 'tu cuenta' }, confirm: true });
      expect(res.statusCode).toBe(503);
    } finally {
      process.env.ENABLE_NOTIFICATIONS = 'true';
    }
  });

  // ------------------------------------------------------------------ overview and history

  it('shows the settings, the review of each template in the sender\'s WABA, the inmobiliarias and the history', async () => {
    templates = templates.map((t) => (t.name === 'plataforma_novedades' ? { ...t, status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' } : t));
    const res = await as('superadmin', request(app).get('/api/platform/messages'));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.setting).toMatchObject({ expiringDaysBefore: 7, automatic: { welcome: true } });
    const states = Object.fromEntries(res.body.data.review.templates.map((t) => [t.name, t.state]));
    expect(states).toMatchObject({ plataforma_bienvenida: 'approved', plataforma_novedades: 'rejected' });
    expect(Object.keys(states)).toEqual(Object.values(TENANT_TEMPLATES));
    expect(res.body.data.templates.find((t) => t.name === 'plataforma_seguimiento')).toMatchObject({ kind: 'followup', manual: true });

    const tenants = await as('superadmin', request(app).get('/api/platform/messages/tenants'));
    expect(tenants.statusCode).toBe(200);
    expect(tenants.body.data.length).toBeGreaterThan(3);
    expect(JSON.stringify(tenants.body)).not.toMatch(/3101113301/);

    const history = await as('superadmin', request(app).get('/api/platform/messages/history'));
    expect(history.statusCode).toBe(200);
    expect(history.body.data.length).toBeGreaterThan(0);
    expect(history.body.data[0]).toHaveProperty('tenantName');
    expect((await as('company_admin', request(app).get('/api/platform/messages'))).statusCode).toBe(403);
  });

  // ------------------------------------------------------------------ email channel

  it('each channel is set per message and goes on its own, once per channel', async () => {
    const now = new Date('2026-12-10T15:00:00-05:00');
    const end = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
    expect((await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ channels: { expiring: { whatsapp: 'no' } } })).statusCode).toBe(400);
    expect((await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ channels: { otro: { email: true } } })).statusCode).toBe(400);
    const off = await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ channels: { expiring: { whatsapp: false } } });
    expect(off.body.data.setting.channels.expiring).toEqual({ whatsapp: false, email: true });
    try {
      const tenant = await seedTenant({ adminPhone: '3101115501', subscriptionEnd: end });
      const admin = await User.findOne({ tenantId: tenant._id }).populate('accountId').lean();
      await runSubscriptionNotices(now, { force: true });
      expect(sent().filter((m) => m.to === '573101115501')).toHaveLength(0);
      const [mail] = mailTo(admin.accountId.email);
      expect(mail.subject).toMatch(/vence/i);
      expect(mail.html).toContain(tenant.name);
    } finally {
      await as('superadmin', request(app).put('/api/platform/messages/settings')).send({ channels: { expiring: { whatsapp: true } } });
    }

    // An email that fails is tried again next round; the WhatsApp already sent is not repeated
    const both = await seedTenant({ adminPhone: '3101115502', subscriptionEnd: end });
    const bothAdmin = await User.findOne({ tenantId: both._id }).populate('accountId').lean();
    emailResult = { success: false, error: 'Resend is down' };
    calls = [];
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101115502')).toHaveLength(1);
    expect(await PlatformMessage.findOne({ tenantId: both._id, channel: 'email' }).lean()).toMatchObject({ status: 'failed' });
    emailResult = { success: true, provider: 'resend' };
    calls = [];
    emails.length = 0;
    await runSubscriptionNotices(now, { force: true });
    expect(sent().filter((m) => m.to === '573101115502')).toHaveLength(0);
    expect(mailTo(bothAdmin.accountId.email)).toHaveLength(1);
    await runSubscriptionNotices(now, { force: true });
    expect(mailTo(bothAdmin.accountId.email)).toHaveLength(1);
  });

  it('manual sends go on the channels the superadmin picks, and the history says which', async () => {
    const tenant = await seedTenant({ adminPhone: '3101116601' });
    const admin = await User.findOne({ tenantId: tenant._id }).populate('accountId').lean();
    const payload = { templateName: 'plataforma_seguimiento', tenantIds: [String(tenant._id)], values: { topic: 'tu facturación' }, confirm: true };
    expect((await as('superadmin', request(app).post('/api/platform/messages/send')).send({ ...payload, channels: { whatsapp: false, email: false } })).statusCode).toBe(400);

    const preview = await as('superadmin', request(app).post('/api/platform/messages/preview')).send({ ...payload, channels: { whatsapp: false, email: true } });
    expect(preview.body.data.rows[0].channels.email).toMatchObject({ canSend: true, to: expect.stringMatching(/^s.*@tenant-msgs\.test$/) });
    expect(preview.body.data.rows[0].channels.email.to).not.toBe(admin.accountId.email);

    const res = await as('superadmin', request(app).post('/api/platform/messages/send')).send({ ...payload, channels: { whatsapp: false, email: true } });
    expect(res.statusCode).toBe(200);
    expect(sent()).toHaveLength(0);
    const [mail] = mailTo(admin.accountId.email);
    expect(mail.html).toContain('Hola Laura, te escribimos de Operix sobre tu facturación.');
    expect(res.body.data.results[0].channels).toMatchObject({ email: { sent: true } });

    const history = await as('superadmin', request(app).get(`/api/platform/messages/history?tenantId=${tenant._id}&channel=email`));
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0]).toMatchObject({ channel: 'email', status: 'sent', kind: 'followup', trigger: 'manual' });
  });

  it('news by email only with the opt-in, with a link to stop them', async () => {
    const yes = await seedTenant({ adminPhone: '3101117701', optIn: true });
    const no = await seedTenant({ adminPhone: '3101117702', optIn: false });
    const [yesAdmin, noAdmin] = await Promise.all([yes, no].map((t) => User.findOne({ tenantId: t._id }).populate('accountId').lean()));
    await as('superadmin', request(app).post('/api/platform/messages/send')).send({
      templateName: 'plataforma_novedades', tenantIds: [String(yes._id), String(no._id)], values: { news: 'ya hay estados de cuenta por correo' }, confirm: true, channels: { whatsapp: false, email: true },
    });
    expect(mailTo(noAdmin.accountId.email)).toHaveLength(0);
    const [mail] = mailTo(yesAdmin.accountId.email);
    expect(mail.html).toContain('ya hay estados de cuenta por correo');
    const unsubscribe = mail.html.match(/https:\/\/[^"]+\/api\/platform\/messages\/unsubscribe\/[^"]+/)[0];
    const path = unsubscribe.replace(/^https:\/\/[^/]+/, '');
    expect((await request(app).get(path.replace(/.$/, path.endsWith('a') ? 'b' : 'a'))).statusCode).toBe(400);
    const done = await request(app).get(path);
    expect(done.statusCode).toBe(200);
    expect(done.text).toMatch(/novedades/);
    const after = await Tenant.findById(yes._id);
    expect(after.platformMessages).toMatchObject({ marketingOptIn: false, marketingOptOutSource: 'email' });
  });

  it('records what Meta says about a message it accepted but could not deliver', async () => {
    failMessages = true;
    const tenant = await seedTenant({ adminPhone: '3101114401' });
    await as('superadmin', request(app).put(`/api/tenants/${tenant._id}`)).send({ status: 'suspended' });
    const recorded = await PlatformMessage.findOne({ tenantId: tenant._id, channel: 'whatsapp' }).lean();
    expect(recorded).toMatchObject({ status: 'failed', reason: expect.stringMatching(/allowed list/) });
    // The email went out anyway: each channel on its own
    expect(await PlatformMessage.findOne({ tenantId: tenant._id, channel: 'email' }).lean()).toMatchObject({ status: 'sent' });
  });
});
