import { jest } from '@jest/globals';
import request from 'supertest';

// The email sender is mocked: every email is kept in `emails`, nothing leaves the machine
const emails = [];
jest.unstable_mockModule('../src/utils/notifications.js', () => ({
  sendEmail: jest.fn(async (to, subject, html) => { emails.push({ to, subject, html }); return { success: true, provider: 'resend' }; }),
  sendWhatsApp: jest.fn(async () => ({ success: true, provider: 'disabled' })),
}));
const { default: app } = await import('../src/app.js');
const { default: UserAccount } = await import('../src/models/UserAccount.js');
const { default: User } = await import('../src/models/User.js');
const { default: Tenant } = await import('../src/models/Tenant.js');
const { default: AuditLog } = await import('../src/models/AuditLog.js');
const { generateAccessToken } = await import('../src/utils/jwt.js');
const { default: connectDB } = await import('../src/config/database.js');

// Equipo › «Cambiar correo»: only a superadmin changes the email someone signs in with
describe('Change the sign-in email of a team member (superadmin only)', () => {
  const stamp = Date.now();
  const domain = `changeemail${stamp}.test`;
  let platform;
  let agency;
  let other;
  let rootToken;
  let adminToken;
  let owner;
  let ownerMember;
  let sellerMember;
  const as = (token, method, url) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
  const change = (token, membershipId, email) => as(token, 'put', `/api/admin-users/update/${membershipId}/email?tenantId=${agency._id}`).send({ email });

  beforeAll(async () => {
    await connectDB();
    platform = await Tenant.create({ name: `System Platform ${stamp}`, status: 'active' });
    agency = await Tenant.create({ name: `Inmobiliaria ${stamp}`, status: 'active' });
    other = await Tenant.create({ name: `Otra inmobiliaria ${stamp}`, status: 'active' });
    const root = await UserAccount.create({ email: `root@${domain}`, passwordHash: 'Password123!', fullName: 'Root', role: 'superadmin' });
    const rootMember = await User.create({ accountId: root._id, tenantId: platform._id, role: 'superadmin' });
    rootToken = generateAccessToken({ accountId: root._id, userId: rootMember._id, tenantId: platform._id, role: 'superadmin' });

    owner = await UserAccount.create({ email: `dueno@${domain}`, passwordHash: 'Password123!', fullName: 'Dueña <b>Uno</b>' });
    ownerMember = await User.create({ accountId: owner._id, tenantId: agency._id, role: 'tenant_admin' });
    await User.create({ accountId: owner._id, tenantId: other._id, role: 'tenant_admin' });
    adminToken = generateAccessToken({ accountId: owner._id, userId: ownerMember._id, tenantId: agency._id, role: 'tenant_admin' });

    const seller = await UserAccount.create({ email: `asesor@${domain}`, passwordHash: 'Password123!', fullName: 'Asesor' });
    sellerMember = await User.create({ accountId: seller._id, tenantId: agency._id, role: 'vendedor' });
  });

  beforeEach(() => { emails.length = 0; });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: new RegExp(`@${domain.replace('.', '\\.')}$`) }).select('_id');
    const ids = accounts.map((a) => a._id);
    await User.deleteMany({ accountId: { $in: ids } });
    await UserAccount.deleteMany({ _id: { $in: ids } });
    await AuditLog.deleteMany({ tenantId: { $in: [platform._id, agency._id, other._id] } });
    await Tenant.deleteMany({ _id: { $in: [platform._id, agency._id, other._id] } });
  });

  it('refuses anyone who is not a superadmin, the tenant admin included', async () => {
    const res = await as(adminToken, 'put', `/api/admin-users/update/${sellerMember._id}/email`).send({ email: `nuevo@${domain}` });
    expect(res.status).toBe(403);
    const self = await as(adminToken, 'put', `/api/admin-users/update/${ownerMember._id}/email`).send({ email: `nuevo@${domain}` });
    expect(self.status).toBe(403);
    expect((await UserAccount.findById(owner._id)).email).toBe(`dueno@${domain}`);
  });

  it('validates the email, refuses one in use and the same one', async () => {
    expect((await change(rootToken, ownerMember._id, 'no-es-correo')).status).toBe(400);
    expect((await change(rootToken, ownerMember._id, `dueno@${domain}`)).status).toBe(400);
    expect((await change(rootToken, ownerMember._id, `asesor@${domain}`)).status).toBe(409);
    expect((await change(rootToken, '0123456789abcdef01234567', `x@${domain}`)).status).toBe(404);
    expect(emails).toHaveLength(0);
  });

  it('changes the email of the owner, keeps the password and notifies both addresses', async () => {
    const res = await change(rootToken, ownerMember._id, `  Dueno.Nuevo@${domain.toUpperCase()} `);
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe(`dueno.nuevo@${domain}`);
    expect(res.body.data.otherTenants).toBe(1);

    const oldLogin = await request(app).post('/api/auth/admin/login').send({ email: `dueno@${domain}`, password: 'Password123!' });
    expect(oldLogin.status).not.toBe(200);
    const login = await request(app).post('/api/auth/admin/login').send({ email: `dueno.nuevo@${domain}`, password: 'Password123!' });
    expect(login.status).toBe(200);

    expect(emails.map((e) => e.to).sort()).toEqual([`dueno.nuevo@${domain}`, `dueno@${domain}`].sort());
    expect(emails.every((e) => !e.html.includes('<b>Uno</b>'))).toBe(true);

    const log = await AuditLog.findOne({ action: 'CHANGE_USER_EMAIL', targetId: String(owner._id) }).lean();
    expect(log.details).toMatchObject({ from: `dueno@${domain}`, to: `dueno.nuevo@${domain}`, otherTenants: 1 });
  });
});

// Mi perfil › «Cambiar correo»: asked with the current password, confirmed with a link sent to the new address
describe('Change my own sign-in email with a link to the new address', () => {
  const stamp = Date.now();
  const domain = `myemail${stamp}.test`;
  let agency;
  let account;
  let token;
  const linkToken = (html) => html.match(/admin\/confirm-email\/([A-Za-z0-9_-]+)/)[1];
  const ask = (body) => request(app).put('/api/admin-users/profile/email').set('Authorization', `Bearer ${token}`).send(body);

  beforeAll(async () => {
    await connectDB();
    agency = await Tenant.create({ name: `Inmobiliaria ${stamp}`, status: 'active' });
    account = await UserAccount.create({ email: `dueno@${domain}`, passwordHash: 'Password123!', fullName: 'Dueño' });
    const member = await User.create({ accountId: account._id, tenantId: agency._id, role: 'tenant_admin' });
    token = generateAccessToken({ accountId: account._id, userId: member._id, tenantId: agency._id, role: 'tenant_admin' });
    await UserAccount.create({ email: `ocupado@${domain}`, passwordHash: 'Password123!', fullName: 'Otro' });
  });

  beforeEach(() => { emails.length = 0; });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: new RegExp(`@${domain.replace('.', '\\.')}$`) }).select('_id');
    const ids = accounts.map((a) => a._id);
    await User.deleteMany({ accountId: { $in: ids } });
    await UserAccount.deleteMany({ _id: { $in: ids } });
    await AuditLog.deleteMany({ tenantId: agency._id });
    await Tenant.deleteMany({ _id: agency._id });
  });

  it('asks for the current password and refuses an email in use', async () => {
    expect((await ask({ email: `nuevo@${domain}`, currentPassword: 'mala-clave' })).status).toBe(400);
    expect((await ask({ email: `nuevo@${domain}` })).status).toBe(400);
    expect((await ask({ email: `ocupado@${domain}`, currentPassword: 'Password123!' })).status).toBe(409);
    expect((await ask({ email: `dueno@${domain}`, currentPassword: 'Password123!' })).status).toBe(400);
    expect(emails).toHaveLength(0);
  });

  it('changes nothing until the link sent to the new address is opened, and the link works once', async () => {
    const res = await ask({ email: `Nuevo@${domain}`, currentPassword: 'Password123!' });
    expect(res.status).toBe(200);
    expect((await UserAccount.findById(account._id)).email).toBe(`dueno@${domain}`);

    const toNew = emails.find((e) => e.to === `nuevo@${domain}`);
    const toOld = emails.find((e) => e.to === `dueno@${domain}`);
    expect(toNew.html).toMatch(/admin\/confirm-email\//);
    expect(toOld.html).not.toMatch(/confirm-email/);

    const confirmed = await request(app).post('/api/auth/confirm-email').send({ token: linkToken(toNew.html) });
    expect(confirmed.status).toBe(200);
    expect((await UserAccount.findById(account._id)).email).toBe(`nuevo@${domain}`);
    expect(emails.some((e) => e.to === `dueno@${domain}` && e.subject === 'Cambió tu correo de Operix')).toBe(true);

    const again = await request(app).post('/api/auth/confirm-email').send({ token: linkToken(toNew.html) });
    expect(again.status).toBe(400);

    const login = await request(app).post('/api/auth/admin/login').send({ email: `nuevo@${domain}`, password: 'Password123!' });
    expect(login.status).toBe(200);
    const log = await AuditLog.findOne({ action: 'CONFIRM_EMAIL_CHANGE', targetId: String(account._id) }).lean();
    expect(log.details).toMatchObject({ from: `dueno@${domain}`, to: `nuevo@${domain}` });
  });

  it('a newer request replaces the previous link, and a bad token is refused', async () => {
    await ask({ email: `uno@${domain}`, currentPassword: 'Password123!' });
    const first = linkToken(emails.find((e) => e.to === `uno@${domain}`).html);
    await ask({ email: `dos@${domain}`, currentPassword: 'Password123!' });
    const second = linkToken(emails.find((e) => e.to === `dos@${domain}`).html);
    expect((await request(app).post('/api/auth/confirm-email').send({ token: first })).status).toBe(400);
    expect((await request(app).post('/api/auth/confirm-email').send({ token: 'x' })).status).toBe(400);
    expect((await request(app).post('/api/auth/confirm-email').send({ token: second })).status).toBe(200);
    expect((await UserAccount.findById(account._id)).email).toBe(`dos@${domain}`);
  });
});
