import { jest } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

// Nothing is sent: the welcome is recorded instead (what it was sent to and whether it carries a password link)
const welcomes = [];
let welcomeFails = false;
const realMessages = await import('../src/services/tenantMessages.service.js');
jest.unstable_mockModule('../src/services/tenantMessages.service.js', () => ({
  ...realMessages,
  sendWelcome: jest.fn(async (tenant, opts) => {
    welcomes.push({ tenantId: String(tenant._id), accountId: String(opts.account._id), passwordLink: opts.passwordLink });
    // sendWelcome never throws: a failure comes back as { sent: false, reason }
    return { sent: false, reason: welcomeFails ? 'Meta rejected it' : 'test', channels: {} };
  }),
}));
const { default: app } = await import('../src/app.js');
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import PlatformMessagingSetting from '../src/models/PlatformMessagingSetting.js';
import { generateAccessToken, generateRefreshToken, generateTenantSelectionToken } from '../src/utils/jwt.js';
import { issuePasswordSetupToken } from '../src/utils/passwordSetup.js';
import { issueEmailChange } from '../src/utils/emailChange.js';

// Creating a residential complex and reusing the account of an owner who already has one
describe('Create a business for a new or an existing account', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const superEmail = `super.${stamp}@create-business.test`;
  const ownerEmail = `Owner.${stamp}@Create-Business.test`;
  const ownerLower = ownerEmail.toLowerCase();
  const createdAccounts = [];
  const tenantNames = [];
  let n = 0;
  let superToken;
  let adminToken;
  let adminTenantId;

  const sa = (req) => req.set('Authorization', `Bearer ${superToken}`);
  const create = (extra = {}) => {
    n += 1;
    const body = { tenantName: `Biz ${stamp} ${n}`, fullName: 'Ana Pérez', email: `new.${stamp}.${n}@create-business.test`, password, adminPhone: '300 123 4567', ...extra };
    tenantNames.push(body.tenantName);
    return sa(request(app).post('/api/tenants/create-with-admin')).send(body);
  };
  // Only this test's records: its tenants by name and the memberships of its accounts
  const counts = async () => {
    const tenants = await Tenant.find({ name: { $in: tenantNames } }).select('_id');
    const accounts = await UserAccount.find({ email: /@create-business\.test$/ }).select('_id');
    const ids = tenants.map((t) => t._id);
    return [tenants.length, await User.countDocuments({ $or: [{ tenantId: { $in: ids } }, { accountId: { $in: accounts.map((a) => a._id) } }] }), await Company.countDocuments({ tenantId: { $in: ids } })];
  };

  beforeAll(async () => {
    const reg = (email, key) => request(app).post('/api/auth/register').send({
      name: key, fullName: `Admin ${key}`, email, password, confirmPassword: password, tenantName: `Seed ${key} ${stamp}`, companyName: `Seed ${key} ${stamp}`,
    });
    tenantNames.push(`Seed super ${stamp}`, `Seed owner ${stamp}`);
    expect((await reg(superEmail, 'super')).statusCode).toBe(201);
    const ownerReg = await reg(ownerLower, 'owner');
    expect(ownerReg.statusCode).toBe(201);
    createdAccounts.push(superEmail, ownerLower);
    // Both work in Operix already: they have signed in with their own password
    await UserAccount.updateMany({ email: { $in: createdAccounts } }, { lastLogin: new Date() });
    const account = await UserAccount.findOne({ email: superEmail });
    const membership = await User.findOne({ accountId: account._id });
    superToken = generateAccessToken({ accountId: account._id, userId: membership._id, tenantId: membership.tenantId, role: 'superadmin' });
    const admin = await User.findOne({ accountId: (await UserAccount.findOne({ email: ownerLower }))._id });
    adminTenantId = admin.tenantId;
    adminToken = generateAccessToken({ accountId: admin.accountId, userId: admin._id, tenantId: admin.tenantId, role: 'tenant_admin' });
  });

  beforeEach(() => { welcomes.length = 0; welcomeFails = false; });

  afterAll(async () => {
    const accounts = await UserAccount.find({ $or: [{ email: { $in: createdAccounts } }, { email: /@create-business\.test$/ }] });
    const memberships = await User.find({ accountId: { $in: accounts.map((a) => a._id) } });
    const tenantIds = memberships.map((m) => m.tenantId);
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ accountId: { $in: accounts.map((a) => a._id) } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accounts.map((a) => a._id) } });
  });

  it('creates a real estate company by default, as before', async () => {
    const res = await create({ projectName: 'Reserva', propertyType: 'lotes' });
    expect(res.statusCode).toBe(201);
    expect(res.body.message).toBe('Enterprise and Admin created successfully');
    expect(res.body.data.tenant.businessType).toBe('real_estate');
    expect(res.body.data.company).toMatchObject({ name: 'Reserva', propertyType: 'lotes' });
    expect(res.body.data.membership.role).toBe('tenant_admin');
    expect(welcomes[0].passwordLink).toBe(true);
  });

  it('creates a residential complex with one apartments project named after it, ignoring projectName and propertyType', async () => {
    const res = await create({ businessType: 'residential_complex', projectName: 'Otro', propertyType: 'lotes' });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.tenant.businessType).toBe('residential_complex');
    expect(res.body.data.company).toMatchObject({ name: res.body.data.tenant.name, propertyType: 'apartamentos' });
    expect(await Company.countDocuments({ tenantId: res.body.data.tenant._id })).toBe(1);
  });

  it('refuses an unknown business type before writing anything', async () => {
    const before = await counts();
    const res = await create({ businessType: 'hotel' });
    expect(res.statusCode).toBe(400);
    expect(await counts()).toEqual(before);
  });

  it('keeps asking for the password and the name of a new account, and for the WhatsApp', async () => {
    expect((await create({ password: undefined })).statusCode).toBe(400);
    expect((await create({ fullName: undefined })).statusCode).toBe(400);
    const res = await create({ adminPhone: '123' });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/WhatsApp/);
  });

  it('answers 409 ACCOUNT_EXISTS with the businesses of the account and creates nothing, whatever the email case or spaces', async () => {
    const before = await counts();
    const res = await create({ email: `  ${ownerEmail.toUpperCase()} `, password: undefined, fullName: undefined });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('ACCOUNT_EXISTS');
    expect(res.body.data).toEqual({ fullName: 'Admin owner', businesses: [`Seed owner ${stamp}`], needsPassword: false, replacesPassword: false, automaticWelcome: expect.any(Boolean) });
    expect(await counts()).toEqual([before[0], before[1], before[2]]);
    expect(welcomes).toHaveLength(0);
  });

  it('refuses an existing email on /auth/register with 400', async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'x', fullName: 'Otro Nombre', email: ownerLower, password, confirmPassword: password, tenantName: `Dup ${stamp}`, companyName: `Dup ${stamp}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('reuses the account with useExistingAccount: new membership and project, same password, name and document, phone only when empty, welcome without password link', async () => {
    await UserAccount.updateOne({ email: ownerLower }, { documentoIdentidad: '123456' });
    const account = await UserAccount.findOne({ email: ownerLower }).select('+passwordHash');
    const res = await create({ email: ` ${ownerEmail} `, useExistingAccount: true, businessType: 'residential_complex', password: 'Changed999', fullName: 'Otro Nombre', documentoIdentidad: '999' });
    expect(res.statusCode).toBe(201);
    expect(String(res.body.data.admin._id)).toBe(String(account._id));
    expect(res.body.data.membership.role).toBe('tenant_admin');
    expect(await UserAccount.countDocuments({ email: ownerLower })).toBe(1);
    const after = await UserAccount.findOne({ email: ownerLower }).select('+passwordHash');
    expect(after.passwordHash).toBe(account.passwordHash);
    expect(after.fullName).toBe('Admin owner');
    expect(after.documentoIdentidad).toBe('123456');
    expect(await after.comparePassword(password)).toBe(true);
    expect(await after.comparePassword('Changed999')).toBe(false);
    expect(after.phone).toBe('+573001234567'); // it had none: filled
    expect(welcomes[0]).toMatchObject({ accountId: String(account._id), passwordLink: false });

    // Another business, another phone: the phone already there stays
    const again = await create({ email: ownerLower, useExistingAccount: true, adminPhone: '3119999999', password: undefined, fullName: undefined });
    expect(again.statusCode).toBe(201);
    expect((await UserAccount.findOne({ email: ownerLower })).phone).toBe('+573001234567');
  });

  it('after reusing the account the old password still signs in and the login asks which business', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: ownerLower, password });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.requiresTenantSelection).toBe(true);
    const types = res.body.data.memberships.map((m) => m.businessType);
    expect(types).toContain('residential_complex');
    expect(types).toContain('real_estate');
  });

  it('lists the businesses of the account in the 409 after it has several', async () => {
    const res = await create({ email: ownerLower });
    expect(res.statusCode).toBe(409);
    expect(res.body.data.businesses).toHaveLength(3);
    expect(res.body.data.businesses).toContain(`Seed owner ${stamp}`);
  });

  it('treats a buyer-only account as no businesses and keeps the buyer access when confirmed', async () => {
    const tenant = await Tenant.create({ name: `Buyer seed ${stamp}`, status: 'active' });
    const buyer = await UserAccount.create({ email: `buyer.${stamp}@create-business.test`, passwordHash: password, fullName: 'Comprador Uno' });
    await User.create({ accountId: buyer._id, tenantId: tenant._id, role: 'cliente' });
    const first = await create({ email: buyer.email, fullName: undefined, password: undefined });
    expect(first.statusCode).toBe(409);
    expect(first.body.data).toEqual({ fullName: 'Comprador Uno', businesses: [], needsPassword: true, replacesPassword: true, automaticWelcome: expect.any(Boolean) });
    const res = await create({ email: buyer.email, useExistingAccount: true, fullName: undefined, password: undefined });
    expect(res.statusCode).toBe(201);
    expect(await User.countDocuments({ accountId: buyer._id })).toBe(2);
    expect(await User.countDocuments({ accountId: buyer._id, role: 'cliente' })).toBe(1);
    await Company.deleteMany({ tenantId: tenant._id });
    await Tenant.deleteOne({ _id: tenant._id });
  });

  describe('an account whose password may still be its ID number', () => {
    const buyers = [];
    const buyerTenants = [];
    // A buyer as the portal creates it: its ID number is the user and the password
    const buyerAccount = async (extra = {}) => {
      const document = `${stamp}${buyers.length}`;
      const tenant = await Tenant.create({ name: `Buyer ${document}`, status: 'active' });
      const account = await UserAccount.create({ email: `buyer.${document}@create-business.test`, passwordHash: document, fullName: 'Comprador Dos', documentoIdentidad: document, ...extra });
      await User.create({ accountId: account._id, tenantId: tenant._id, role: 'cliente' });
      buyers.push(account);
      buyerTenants.push(tenant._id);
      return { account, document };
    };
    const hashOf = async (id) => (await UserAccount.findById(id).select('+passwordHash')).passwordHash;
    const reuse = (account) => create({ email: account.email, useExistingAccount: true, fullName: undefined, password: undefined });
    const login = (user, pass) => request(app).post('/api/auth/login').send({ email: user, password: pass });

    afterAll(() => Tenant.deleteMany({ _id: { $in: buyerTenants } }));

    it('replaces it: the ID number no longer signs in, the link creates the password and the panel opens with it', async () => {
      const { account, document } = await buyerAccount();
      expect((await create({ email: account.email })).body.data.needsPassword).toBe(true);
      const res = await reuse(account);
      expect(res.statusCode).toBe(201);
      expect(res.body.data.passwordLink).toBe(true);
      expect(welcomes[0]).toMatchObject({ accountId: String(account._id), passwordLink: true });
      expect((await login(document, document)).statusCode).toBe(401);
      expect((await login(account.email, document)).statusCode).toBe(401);

      const token = await issuePasswordSetupToken(account._id);
      expect((await request(app).post('/api/auth/password-setup').send({ token, password: 'NuevaClave2026' })).statusCode).toBe(200);
      const opened = await login(account.email, 'NuevaClave2026');
      expect(opened.statusCode).toBe(200);
      expect(opened.body.data.user.businessType).toBe('real_estate');
      // A second business later: the password is already the person's own
      const hash = await hashOf(account._id);
      const again = await reuse(account);
      expect(again.body.data.passwordLink).toBe(false);
      expect(await hashOf(account._id)).toBe(hash);
    });

    it('a second business before the first link is used sends a link again, without replacing the password twice', async () => {
      const { account } = await buyerAccount({ lastLogin: new Date() });
      expect((await reuse(account)).body.data).toMatchObject({ passwordLink: true, passwordReplaced: true });
      const hash = await hashOf(account._id);
      expect((await create({ email: account.email })).body.data).toMatchObject({ needsPassword: true, replacesPassword: false });
      const second = await reuse(account);
      expect(second.statusCode).toBe(201);
      expect(second.body.data).toMatchObject({ passwordLink: true, passwordReplaced: false });
      expect(welcomes[1]).toMatchObject({ accountId: String(account._id), passwordLink: true });
      expect(await hashOf(account._id)).toBe(hash);
    });

    it('ends what was opened with the old password: sessions, team selection and pending links', async () => {
      const { account } = await buyerAccount();
      const membership = await User.findOne({ accountId: account._id });
      const access = generateAccessToken({ accountId: account._id, userId: membership._id, tenantId: membership.tenantId, role: 'cliente' });
      const refresh = generateRefreshToken(account._id);
      const selection = generateTenantSelectionToken(account._id);
      const setup = await issuePasswordSetupToken(account._id);
      const emailLink = await issueEmailChange({ accountId: account._id, email: `other.${stamp}@create-business.test`, tenantId: membership.tenantId, role: 'cliente' });
      const me = () => request(app).get('/api/auth/me').set('Authorization', `Bearer ${access}`);
      expect((await me()).statusCode).toBe(200);

      const res = await reuse(account);
      expect(res.statusCode).toBe(201);
      const tenantId = res.body.data.tenant._id;
      expect((await me()).statusCode).toBe(401);
      expect((await request(app).post('/api/auth/refresh').set('Cookie', `refreshToken=${refresh}`).send({ tenantId })).statusCode).toBe(401);
      expect((await request(app).post('/api/auth/select-tenant').send({ selectionToken: selection, tenantId })).statusCode).toBe(401);
      expect((await request(app).get(`/api/auth/password-setup/${setup}`)).statusCode).toBe(400);
      expect((await request(app).post('/api/auth/confirm-email').send({ token: emailLink })).statusCode).toBe(400);
    });

    it('keeps the password of a buyer who created it with a link', async () => {
      const { account } = await buyerAccount({ passwordCreatedAt: new Date() });
      const hash = await hashOf(account._id);
      expect((await create({ email: account.email })).body.data.needsPassword).toBe(false);
      expect((await reuse(account)).body.data.passwordLink).toBe(false);
      expect(await hashOf(account._id)).toBe(hash);
      expect(welcomes[0].passwordLink).toBe(false);
    });

    it('replaces the one of a person who works in another inmobiliaria: whoever created them there may know it, and wrote the phone', async () => {
      for (const extra of [{}, { passwordCreatedAt: new Date() }]) { // its link may have gone to that phone
        const { account } = await buyerAccount({ phone: '3001110000', ...extra });
        await User.updateOne({ accountId: account._id }, { role: 'vendedor' });
        const hash = await hashOf(account._id);
        expect((await create({ email: account.email })).body.data).toMatchObject({ needsPassword: true, replacesPassword: true });
        expect((await reuse(account)).body.data).toMatchObject({ passwordLink: true, passwordReplaced: true });
        expect(await hashOf(account._id)).not.toBe(hash);
        const after = await UserAccount.findById(account._id);
        expect(after.passwordCreatedAt).toBeUndefined();
        expect(after.phone).not.toBe('3001110000'); // the WhatsApp Operix typed for the new business
      }
    });

    it('not the one of an owner, nor of an account of Operix', async () => {
      const owner = await buyerAccount({ phone: '3001110000' });
      await User.updateOne({ accountId: owner.account._id }, { role: 'tenant_admin' });
      const operix = await buyerAccount({ role: 'superadmin' });
      for (const { account } of [owner, operix]) {
        const hash = await hashOf(account._id);
        expect((await reuse(account)).body.data.passwordReplaced).toBe(false);
        expect(await hashOf(account._id)).toBe(hash);
      }
      expect((await UserAccount.findById(owner.account._id)).phone).toBe('3001110000');
    });

    it('a deactivated team access does not count as working in a team', async () => {
      const { account } = await buyerAccount();
      await User.updateOne({ accountId: account._id }, { role: 'vendedor', status: 'inactive' });
      expect((await create({ email: account.email })).body.data.needsPassword).toBe(true);
    });

    it('leaves the password and the open sessions as they were when the creation is rolled back', async () => {
      const { account, document } = await buyerAccount();
      const hash = await hashOf(account._id);
      const spy = jest.spyOn(Company, 'create').mockImplementationOnce(async () => { throw new Error('boom'); });
      const res = await reuse(account);
      spy.mockRestore();
      expect(res.statusCode).toBe(500);
      const after = await UserAccount.findById(account._id).select('+passwordHash');
      expect(after.passwordHash).toBe(hash);
      expect(after.passwordReplacedAt).toBeUndefined();
      expect(await after.comparePassword(document)).toBe(true);
      expect(welcomes).toHaveLength(0);
    });
  });

  it('an owner who was created here and never signed in gets a link with the second business too, and keeps the password', async () => {
    const email = `never.${stamp}@create-business.test`;
    expect((await create({ email })).statusCode).toBe(201);
    expect((await create({ email })).body.data).toMatchObject({ needsPassword: true, replacesPassword: false });
    const second = await create({ email, useExistingAccount: true });
    expect(second.body.data).toMatchObject({ passwordLink: true, passwordReplaced: false });
    expect(await (await UserAccount.findOne({ email }).select('+passwordHash')).comparePassword(password)).toBe(true);
    // Once they sign in, the next business only carries the link to enter
    await UserAccount.updateOne({ email }, { lastLogin: new Date() });
    expect((await create({ email })).body.data.needsPassword).toBe(false);
  });

  it('the 409 says whether the automatic welcome is on', async () => {
    const setting = await realMessages.loadMessagingSetting();
    const was = Boolean(setting.automatic?.welcome);
    try {
      for (const on of [true, false]) {
        await PlatformMessagingSetting.updateOne({ _id: setting._id }, { 'automatic.welcome': on });
        expect((await create({ email: ownerLower })).body.data.automaticWelcome).toBe(on);
      }
    } finally {
      await PlatformMessagingSetting.updateOne({ _id: setting._id }, { 'automatic.welcome': was });
    }
  });

  it('returns only the id, name and email of the account', async () => {
    const created = await create();
    expect(Object.keys(created.body.data.admin).sort()).toEqual(['_id', 'email', 'fullName']);
    const reused = await create({ email: ownerLower, useExistingAccount: true });
    expect(reused.body.data.admin).toEqual({ _id: expect.any(String), email: ownerLower, fullName: 'Admin owner' });
  });

  it('refuses an inactive account or one without access, even when confirmed', async () => {
    await UserAccount.create({ email: `off.${stamp}@create-business.test`, passwordHash: password, fullName: 'Cuenta Inactiva', status: 'inactive' });
    await UserAccount.create({ email: `noaccess.${stamp}@create-business.test`, passwordHash: password, fullName: 'Sin Acceso', noAccess: true });
    const before = await counts();
    for (const email of [`off.${stamp}@create-business.test`, `noaccess.${stamp}@create-business.test`]) {
      for (const useExistingAccount of [true, undefined]) {
        const res = await create({ email, useExistingAccount });
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Esa cuenta no puede entrar a Operix. Actívala primero o usa otro correo.');
      }
    }
    expect((await counts()).slice(1)).toEqual(before.slice(1));
  });

  it('only a true boolean confirms: "true" gets the 409, and a true with no such account creates a new one', async () => {
    expect((await create({ email: ownerLower, useExistingAccount: 'true' })).statusCode).toBe(409);
    expect((await create({ email: `fresh.${stamp}@create-business.test`, useExistingAccount: true, fullName: undefined })).statusCode).toBe(400);
    const res = await create({ email: `fresh.${stamp}@create-business.test`, useExistingAccount: true });
    expect(res.statusCode).toBe(201);
    expect(welcomes[0].passwordLink).toBe(true);
    expect(await (await UserAccount.findOne({ email: `fresh.${stamp}@create-business.test` }).select('+passwordHash')).comparePassword(password)).toBe(true);
  });

  it('lets a platform account (superadmin) be reused, as createUser does for a superadmin', async () => {
    // Registration gives a plain membership: make it a real platform one
    await User.updateOne({ accountId: (await UserAccount.findOne({ email: superEmail }))._id }, { role: 'superadmin' });
    const res = await create({ email: superEmail, useExistingAccount: true, fullName: undefined, password: undefined });
    expect(res.statusCode).toBe(201);
    expect(await UserAccount.countDocuments({ email: superEmail })).toBe(1);
    const account = await UserAccount.findOne({ email: superEmail });
    expect(await User.countDocuments({ accountId: account._id, role: 'superadmin' })).toBe(1);
    const login = await request(app).post('/api/auth/login').send({ email: superEmail, password });
    expect(login.body.data.requiresTenantSelection).toBe(true);
    const names = login.body.data.memberships.map((m) => m.tenantName);
    expect(names).toContain(`Seed super ${stamp}`);
    expect(names).toContain(res.body.data.tenant.name);
  });

  it('keeps the owner phone when the transaction is retried after a transient error', async () => {
    const email = `retry.${stamp}@create-business.test`;
    await UserAccount.create({ email, passwordHash: password, fullName: 'Sin Celular' });
    // The first attempt fails after the phone update; the driver runs the callback again
    const error = new mongoose.mongo.MongoServerError({ message: 'transient' });
    error.addErrorLabel('TransientTransactionError');
    const spy = jest.spyOn(Company, 'create').mockImplementationOnce(async () => { throw error; });
    const res = await create({ email, useExistingAccount: true, fullName: undefined, password: undefined });
    spy.mockRestore();
    expect(res.statusCode).toBe(201);
    expect((await UserAccount.findOne({ email })).phone).toBe('+573001234567');
  });

  it('leaves no half-created records when the project or the tenant is invalid', async () => {
    const email = `rollback.${stamp}@create-business.test`;
    const before = await counts();
    const badProject = await create({ email, propertyType: 'castillos' });
    expect(badProject.statusCode).toBeGreaterThanOrEqual(400);
    const badTenant = await create({ email, tenantEmail: 'not-an-email', status: 'x', nit: { bad: true } });
    expect(badTenant.statusCode).toBeGreaterThanOrEqual(400);
    expect(await UserAccount.countDocuments({ email })).toBe(0);
    expect(await counts()).toEqual(before);
  });

  it('keeps the creation when the welcome fails', async () => {
    welcomeFails = true;
    const res = await create({ businessType: 'residential_complex' });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.welcome).toMatchObject({ sent: false, reason: 'Meta rejected it' });
    expect(await Company.countDocuments({ tenantId: res.body.data.tenant._id })).toBe(1);
  });

  it('POST /api/companies answers 409 in a residential complex, also for the superadmin who chose it, and still works in real estate', async () => {
    const complex = (await create({ businessType: 'residential_complex' })).body.data;
    const msg = 'Un conjunto tiene un solo proyecto. Las torres se crean como parte de él.';
    const viaSuper = await sa(request(app).post('/api/companies')).send({ name: 'Torre 2', tenantId: complex.tenant._id });
    expect(viaSuper.statusCode).toBe(409);
    expect(viaSuper.body.message).toBe(msg);
    const adminAccount = await UserAccount.findOne({ email: complex.admin.email });
    const adminOfComplex = generateAccessToken({ accountId: adminAccount._id, userId: complex.membership._id, tenantId: complex.tenant._id, role: 'tenant_admin' });
    const viaAdmin = await request(app).post('/api/companies').set('Authorization', `Bearer ${adminOfComplex}`).send({ name: 'Torre 3' });
    expect(viaAdmin.statusCode).toBe(409);
    expect(await Company.countDocuments({ tenantId: complex.tenant._id })).toBe(1);
    const realEstate = await request(app).post('/api/companies').set('Authorization', `Bearer ${adminToken}`).send({ name: 'Proyecto 2' });
    expect(realEstate.statusCode).toBe(201);
    const viaSuperReal = await sa(request(app).post('/api/companies')).send({ name: 'Proyecto 3', tenantId: adminTenantId });
    expect(viaSuperReal.statusCode).toBe(201);
  });

  it('keeps the only project of a complex on and of apartments, for its owner and for the superadmin', async () => {
    const { tenant, company, membership, admin } = (await create({ businessType: 'residential_complex' })).body.data;
    const owner = generateAccessToken({ accountId: admin._id, userId: membership._id, tenantId: tenant._id, role: 'tenant_admin' });
    const asOwner = (req) => req.set('Authorization', `Bearer ${owner}`);
    const message = 'El proyecto de un conjunto no se puede desactivar, eliminar ni cambiar de tipo de inmueble.';
    const url = `/api/companies/${company._id}`;
    const attempts = [
      () => asOwner(request(app).put(url)).send({ status: 'inactive' }),
      () => asOwner(request(app).put(url)).send({ propertyType: 'lotes', name: 'Otro' }),
      () => asOwner(request(app).delete(url)),
      // The superadmin works from another tenant: the project's own decides
      () => sa(request(app).put(url)).send({ status: 'inactive' }),
    ];
    for (const attempt of attempts) {
      const res = await attempt();
      expect([res.statusCode, res.body.message]).toEqual([409, message]);
    }
    expect(await Company.findById(company._id).lean()).toMatchObject({ status: 'active', propertyType: 'apartamentos', name: tenant.name });

    // The rest is still edited, also with the same values sent back
    const same = await asOwner(request(app).put(url)).send({ status: 'active', propertyType: 'apartamentos', phone: '6011234567' });
    expect(same.statusCode).toBe(200);
    expect(same.body.data.company.phone).toBe('6011234567');
    // Suspending is done on the complex, not on its project
    const suspended = await sa(request(app).put(`/api/tenants/${tenant._id}`)).send({ status: 'suspended' });
    expect(suspended.body.data.tenant.status).toBe('suspended');
  });

  it('a real estate project can still be turned off and change its property type', async () => {
    const project = await Company.create({ tenantId: adminTenantId, name: `Proyecto off ${stamp}`, slug: `off-${stamp}`, propertyType: 'lotes' });
    const asAdmin = (req) => req.set('Authorization', `Bearer ${adminToken}`);
    const edited = await asAdmin(request(app).put(`/api/companies/${project._id}`)).send({ propertyType: 'apartamentos', status: 'inactive' });
    expect(edited.body.data.company).toMatchObject({ propertyType: 'apartamentos', status: 'inactive' });
    expect((await asAdmin(request(app).delete(`/api/companies/${project._id}`))).statusCode).toBe(200);
  });
});
