import { jest } from '@jest/globals';
import request from 'supertest';

// The email sender is mocked: every email is kept in `emails`, nothing leaves the machine
const emails = [];
jest.unstable_mockModule('../src/utils/notifications.js', () => ({
  sendEmail: jest.fn(async (to, subject, html) => { emails.push({ to, subject, html }); return { success: true, provider: 'resend' }; }),
  sendWhatsApp: jest.fn(async () => ({ success: true, provider: 'disabled' })),
}));
const { default: app } = await import('../src/app.js');
const { whatsappService } = await import('../src/services/whatsapp.service.js');
const { PLATFORM_TEMPLATES, refreshServerWhatsApp } = await import('../src/services/platformWhatsapp.service.js');
const { invitationState } = await import('../src/services/superadminInvite.service.js');
const { default: UserAccount } = await import('../src/models/UserAccount.js');
const { default: User } = await import('../src/models/User.js');
const { default: Tenant } = await import('../src/models/Tenant.js');
const { default: AuditLog } = await import('../src/models/AuditLog.js');
const { default: PlatformMessage } = await import('../src/models/PlatformMessage.js');
const { generateAccessToken } = await import('../src/utils/jwt.js');
const { default: connectDB } = await import('../src/config/database.js');

// Administración › Plataforma › Superadministradores: invite another superadmin by WhatsApp and email
// with a one-time link to create the password. Meta and the email sender are mocked.
describe('Platform superadmins: invite, resend and status', () => {
  const stamp = Date.now();
  const domain = `superadmins${stamp}.test`;
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'ENABLE_NOTIFICATIONS', 'FRONTEND_URL'];
  const saved = {};
  let platform;
  let agency;
  let root;
  let rootToken;
  let adminToken;
  let sent = [];
  let templateStatus = 'APPROVED';
  const auth = (req, token = rootToken) => req.set('Authorization', `Bearer ${token}`);
  const tokenFromLink = (url) => url.match(/admin\/create-password\/([A-Za-z0-9_-]+)/)[1];

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `operix-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: `operix-phone-${stamp}`, WHATSAPP_WABA_ID: `operix-waba-${stamp}`,
      ENABLE_NOTIFICATIONS: 'true', FRONTEND_URL: 'https://app.operix.test',
    });
    await connectDB();
    platform = await Tenant.create({ name: `System Platform ${stamp}`, status: 'active' });
    agency = await Tenant.create({ name: `Inmobiliaria ${stamp}`, status: 'active' });
    root = await UserAccount.create({ email: `root@${domain}`, passwordHash: 'Password123!', fullName: 'Sebastián Root', role: 'superadmin', lastLogin: new Date() });
    const rootMember = await User.create({ accountId: root._id, tenantId: platform._id, role: 'superadmin' });
    rootToken = generateAccessToken({ accountId: root._id, userId: rootMember._id, tenantId: platform._id, role: 'superadmin' });
    const admin = await UserAccount.create({ email: `admin@${domain}`, passwordHash: 'Password123!', fullName: 'Admin Tenant' });
    const adminMember = await User.create({ accountId: admin._id, tenantId: agency._id, role: 'tenant_admin' });
    adminToken = generateAccessToken({ accountId: admin._id, userId: adminMember._id, tenantId: agency._id, role: 'tenant_admin' });

    await refreshServerWhatsApp();
    jest.spyOn(whatsappService, 'getTemplates').mockImplementation(async () => Object.keys(PLATFORM_TEMPLATES)
      .map((name) => ({ name, language: 'es', status: name === 'plataforma_invitacion_superadmin' ? templateStatus : 'APPROVED' })));
    jest.spyOn(whatsappService, 'sendTemplateMessage').mockImplementation(async (account, to, name, language, components) => {
      sent.push({ phoneNumberId: account.phoneNumberId, to, name, components });
      return { messages: [{ id: `wamid.${stamp}.${sent.length}` }] };
    });
  });

  beforeEach(() => { sent = []; emails.length = 0; templateStatus = 'APPROVED'; process.env.ENABLE_NOTIFICATIONS = 'true'; });

  afterAll(async () => {
    jest.restoreAllMocks();
    const accounts = await UserAccount.find({ email: new RegExp(`@${domain.replace('.', '\\.')}$`) }).select('_id');
    const ids = accounts.map((a) => a._id);
    await User.deleteMany({ accountId: { $in: ids } });
    await UserAccount.deleteMany({ _id: { $in: ids } });
    await AuditLog.deleteMany({ tenantId: { $in: [platform._id, agency._id] } });
    await PlatformMessage.deleteMany({ waMessageId: new RegExp(`^wamid\\.${stamp}\\.`) });
    await PlatformMessage.deleteMany({ context: 'superadmin_invite', createdAt: { $gte: new Date(stamp) } });
    await Tenant.deleteMany({ _id: { $in: [platform._id, agency._id] } });
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    await refreshServerWhatsApp();
  });

  it('defines the invitation template following Meta\'s rules, without the email in the body', () => {
    const template = PLATFORM_TEMPLATES.plataforma_invitacion_superadmin;
    expect(template.category).toBe('UTILITY');
    const components = template.components();
    const body = components.find((c) => c.type === 'BODY');
    expect(body.text).toMatch(/^Hola \{\{1\}\}, \{\{2\}\} te dio acceso como superadministrador de Operix\./);
    expect(body.text).not.toMatch(/correo|@/i);
    expect(body.example.body_text[0]).toHaveLength(2);
    expect(components.find((c) => c.type === 'FOOTER').text).toBe('Operix');
    expect(components.find((c) => c.type === 'BUTTONS').buttons[0]).toMatchObject({ type: 'URL', text: 'Crear mi contraseña', url: 'https://app.operix.test/{{1}}' });
  });

  it('is only for the superadmin', async () => {
    expect((await request(app).get('/api/platform/superadmins')).statusCode).toBe(401);
    expect((await auth(request(app).get('/api/platform/superadmins'), adminToken)).statusCode).toBe(403);
    const created = await auth(request(app).post('/api/platform/superadmins'), adminToken).send({ fullName: 'Intruso', email: `intruso@${domain}`, phone: '3001112233' });
    expect(created.statusCode).toBe(403);
    expect(await UserAccount.exists({ email: `intruso@${domain}` })).toBeNull();
  });

  it('validates the name, the email and the WhatsApp, and never reuses an existing account', async () => {
    const post = (body) => auth(request(app).post('/api/platform/superadmins')).send(body);
    expect((await post({ fullName: 'L', email: `l@${domain}`, phone: '3001112233' })).statusCode).toBe(400);
    expect((await post({ fullName: 'Laura', email: 'no-es-correo', phone: '3001112233' })).statusCode).toBe(400);
    expect((await post({ fullName: 'Laura', email: `l@${domain}`, phone: '12345' })).statusCode).toBe(400);
    const taken = await post({ fullName: 'Otra', email: `ADMIN@${domain}`, phone: '3001112233' });
    expect(taken.statusCode).toBe(409);
    expect(taken.body.message).toMatch(/ya tiene una cuenta/);
    expect(await User.countDocuments({ accountId: (await UserAccount.findOne({ email: `admin@${domain}` }))._id, role: 'superadmin' })).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('creates the superadmin in the platform tenant and sends the one-time link by WhatsApp and email', async () => {
    const res = await auth(request(app).post('/api/platform/superadmins')).send({ fullName: '  Laura   Gómez ', email: ` Laura@${domain} `, phone: '+1 (555) 123-4567' });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.result).toMatchObject({ whatsapp: { sent: true, to: '•••••••4567' }, email: { sent: true } });
    expect(res.body.data.superadmin).toMatchObject({ fullName: 'Laura Gómez', email: `laura@${domain}`, invitation: { state: 'pending', count: 1, sentBy: 'Sebastián Root' } });

    const account = await UserAccount.findOne({ email: `laura@${domain}` });
    expect(account).toMatchObject({ role: 'superadmin', phone: '+15551234567', status: 'active' });
    const membership = await User.findOne({ accountId: account._id });
    expect(membership).toMatchObject({ role: 'superadmin', status: 'active' });
    expect(String(membership.tenantId)).toBe(String(platform._id));

    // WhatsApp from Operix's number, with the invitation template and the link in the button
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ phoneNumberId: `operix-phone-${stamp}`, to: '+15551234567', name: 'plataforma_invitacion_superadmin' });
    expect(sent[0].components[0].parameters.map((p) => p.text)).toEqual(['Laura', 'Sebastián']);
    const buttonPath = sent[0].components[1].parameters[0].text;
    expect(buttonPath).toMatch(/^admin\/create-password\/[A-Za-z0-9_-]{30,}$/);

    // The email carries the same link and the email to sign in with
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe(`laura@${domain}`);
    expect(emails[0].subject).toBe('Tu acceso como superadministrador de Operix');
    expect(emails[0].html).toContain(`https://app.operix.test/${buttonPath}`);
    expect(emails[0].html).toContain(`laura@${domain}`);

    const log = await AuditLog.findOne({ action: 'PLATFORM_SUPERADMIN_INVITE', targetId: String(account._id) });
    expect(log).toMatchObject({ module: 'PLATFORM_SUPERADMINS', role: 'superadmin', details: expect.objectContaining({ whatsapp: 'sent', email: 'sent' }) });

    // The link creates the password once; then the invitation is accepted and the person signs in
    const token = tokenFromLink(buttonPath);
    const check = await request(app).get(`/api/auth/password-setup/${token}`);
    expect(check.body.data).toMatchObject({ fullName: 'Laura Gómez', kind: 'superadmin' });
    const done = await request(app).post('/api/auth/password-setup').send({ token, password: 'NuevaClave123' });
    expect(done.statusCode).toBe(200);
    expect((await request(app).post('/api/auth/password-setup').send({ token, password: 'OtraClave123' })).statusCode).toBe(400);

    const login = await request(app).post('/api/auth/admin/login').send({ email: `laura@${domain}`, password: 'NuevaClave123' });
    expect(login.statusCode).toBe(200);
    expect(JSON.stringify(login.body)).toMatch(/superadmin/);

    const list = await auth(request(app).get('/api/platform/superadmins'));
    expect(list.body.data).toMatchObject({ template: { name: 'plataforma_invitacion_superadmin', state: 'approved' }, sender: true, notificationsEnabled: true });
    list.body.data = list.body.data.superadmins;
    const laura = list.body.data.find((s) => s.email === `laura@${domain}`);
    expect(laura.invitation.state).toBe('accepted');
    expect(laura.passwordCreatedAt).toBeTruthy();
    expect(list.body.data.find((s) => s.email === `root@${domain}`).invitation.state).toBe('accepted');
    expect(list.body.data.some((s) => s.email === `admin@${domain}`)).toBe(false);

    // An accepted invitation is not sent again
    const again = await auth(request(app).post(`/api/platform/superadmins/${account._id}/resend`));
    expect({ status: again.statusCode, message: again.body.message }).toMatchObject({ status: 400, message: expect.stringMatching(/ya creó su contraseña/) });
  });

  it('creates the account even when the template is not approved: the email goes out and resend works later', async () => {
    templateStatus = 'PENDING';
    const res = await auth(request(app).post('/api/platform/superadmins')).send({ fullName: 'Mario Ruiz', email: `mario@${domain}`, phone: '300 111 2233' });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.result.whatsapp).toMatchObject({ sent: false, reason: expect.stringMatching(/PENDING/) });
    expect(res.body.data.result.email.sent).toBe(true);
    expect(sent).toHaveLength(0);
    const account = await UserAccount.findOne({ email: `mario@${domain}` }).select('+passwordSetup');
    expect(account.phone).toBe('+573001112233');
    const firstLink = tokenFromLink(emails[0].html);

    templateStatus = 'APPROVED';
    emails.length = 0;
    const resend = await auth(request(app).post(`/api/platform/superadmins/${account._id}/resend`));
    expect(resend.statusCode).toBe(200);
    expect(resend.body.data.result).toMatchObject({ whatsapp: { sent: true }, email: { sent: true } });
    expect(resend.body.data.superadmin.invitation).toMatchObject({ state: 'pending', count: 2 });
    expect(sent[0].to).toBe('+573001112233');
    // The new link replaces the previous one
    expect((await request(app).get(`/api/auth/password-setup/${firstLink}`)).statusCode).toBe(400);
    expect((await request(app).get(`/api/auth/password-setup/${tokenFromLink(emails[0].html)}`)).statusCode).toBe(200);
    expect(await AuditLog.exists({ action: 'PLATFORM_SUPERADMIN_RESEND', targetId: String(account._id) })).toBeTruthy();
  });

  it('with the sends off, creates the account and says why nothing went out', async () => {
    process.env.ENABLE_NOTIFICATIONS = 'false';
    const res = await auth(request(app).post('/api/platform/superadmins')).send({ fullName: 'Ana Paz', email: `ana@${domain}`, phone: '3105556677' });
    expect(res.statusCode).toBe(201);
    expect(res.body.message).toMatch(/no salió/);
    expect(res.body.data.result.whatsapp.reason).toMatch(/ENABLE_NOTIFICATIONS/);
    expect(sent).toHaveLength(0);
    expect(emails).toHaveLength(0);
  });

  it('resend answers 404 for an account that is not a superadmin', async () => {
    const admin = await UserAccount.findOne({ email: `admin@${domain}` });
    expect((await auth(request(app).post(`/api/platform/superadmins/${admin._id}/resend`))).statusCode).toBe(404);
    expect((await auth(request(app).post('/api/platform/superadmins/not-an-id/resend'))).statusCode).toBe(404);
  });

  it('an inmobiliaria\'s admin can never take over a superadmin account', async () => {
    // Adding the superadmin's email to the team is refused
    const added = await auth(request(app).post('/api/admin-users/create'), adminToken).send({
      fullName: 'Root', email: `root@${domain}`, password: 'Password123!', role: 'agent', companyIds: [],
    });
    expect(added.statusCode).toBe(403);
    expect(await User.exists({ accountId: root._id, tenantId: agency._id })).toBeNull();

    // Even when the account already belongs to the inmobiliaria (added before this guard), its admin
    // cannot set its password, its WhatsApp or send it a password link
    const member = await User.create({ accountId: root._id, tenantId: agency._id, role: 'agent' });
    const password = await auth(request(app).put(`/api/admin-users/change-password/${member._id}`), adminToken).send({ password: 'Tomada12345' });
    expect(password.statusCode).toBe(403);
    const phone = await auth(request(app).put(`/api/admin-users/update/${member._id}`), adminToken).send({ phone: '3009998877' });
    expect(phone.statusCode).toBe(403);
    const link = await auth(request(app).post(`/api/admin-users/${member._id}/resend-access`), adminToken).send({});
    expect(link.statusCode).toBe(403);
    const account = await UserAccount.findById(root._id).select('+passwordHash +passwordSetup');
    expect(await account.comparePassword('Password123!')).toBe(true);
    expect(account.phone || '').toBe('');
    expect(account.passwordSetup).toBeUndefined();
    await User.deleteOne({ _id: member._id });
  });

  it('reads the state of an invitation', () => {
    const now = new Date('2026-12-12T12:00:00Z');
    expect(invitationState({ lastLogin: now }, now)).toBe('accepted');
    expect(invitationState({ passwordCreatedAt: now }, now)).toBe('accepted');
    expect(invitationState({}, now)).toBe('none');
    expect(invitationState({ invitation: { sentAt: now }, passwordSetup: { expiresAt: new Date('2026-12-13T00:00:00Z') } }, now)).toBe('pending');
    expect(invitationState({ invitation: { sentAt: now }, passwordSetup: { expiresAt: new Date('2026-12-11T00:00:00Z') } }, now)).toBe('expired');
    expect(invitationState({ invitation: { sentAt: now } }, now)).toBe('expired');
  });
});
