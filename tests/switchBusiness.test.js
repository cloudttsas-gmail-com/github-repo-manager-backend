import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// Listing the businesses of an account and opening another one without signing in again
describe('Businesses of an account and switch-tenant', () => {
  const stamp = Date.now();
  const password = 'Password123!';
  const domain = '@switch-business.test';
  const ownerEmail = `owner.${stamp}${domain}`;
  const loneEmail = `lone.${stamp}${domain}`;
  const rootEmail = `root.${stamp}${domain}`;
  const tenantIds = [];
  let owner; let ownerRe; let ownerRes;
  let ownerReTenant; let resTenant; let suspendedTenant; let inactiveTenant; let foreignTenant; let root;

  const register = async (email, key) => {
    const res = await request(app).post('/api/auth/register').send({
      name: key, fullName: `Full ${key}`, email, password, confirmPassword: password,
      tenantName: `Seed ${key} ${stamp}`, companyName: `Seed ${key} ${stamp}`,
    });
    if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
    tenantIds.push(res.body.data.company.tenantId);
    return String(res.body.data.company.tenantId);
  };
  const tokenOf = (membership, role = membership.role) => generateAccessToken({
    accountId: String(membership.accountId), userId: String(membership._id), tenantId: String(membership.tenantId), role, companies: [],
  });
  const bearer = (token) => ({ Authorization: `Bearer ${token}` });
  const cookiePair = (setCookie, name) => (setCookie || []).find((c) => c.startsWith(`${name}=`))?.split(';')[0];
  const makeTenant = async (name, extra = {}) => {
    const t = await Tenant.create({ name: `${name} ${stamp}`, ...extra });
    tenantIds.push(String(t._id));
    return t;
  };

  beforeAll(async () => {
    ownerReTenant = await register(ownerEmail, 'owner');
    await register(loneEmail, 'lone');
    await register(rootEmail, 'root');
    const account = await UserAccount.findOne({ email: ownerEmail });
    ownerRe = await User.findOne({ accountId: account._id, tenantId: ownerReTenant });
    const res = await makeTenant('Torres', { businessType: 'residential_complex', status: 'active' });
    resTenant = String(res._id);
    ownerRes = await User.create({ accountId: account._id, tenantId: res._id, role: 'tenant_admin' });
    const susp = await makeTenant('Suspendido', { status: 'suspended', businessType: 'residential_complex' });
    suspendedTenant = String(susp._id);
    await User.create({ accountId: account._id, tenantId: susp._id, role: 'tenant_admin' });
    const inact = await makeTenant('Inactivo', { status: 'active' });
    inactiveTenant = String(inact._id);
    await User.create({ accountId: account._id, tenantId: inact._id, role: 'tenant_admin', status: 'inactive' });
    const other = await makeTenant('Ajeno', { status: 'active' });
    foreignTenant = String(other._id);
    await User.create({
      accountId: (await UserAccount.findOne({ email: loneEmail }))._id, tenantId: other._id, role: 'tenant_admin',
    });
    owner = account;
    // The root superadmin also runs a second business, with another role
    root = await User.findOne({ accountId: (await UserAccount.findOne({ email: rootEmail }))._id });
    await User.updateOne({ _id: root._id }, { role: 'superadmin' });
    root = await User.findById(root._id);
  });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: new RegExp(`${domain.replace('.', '\\.')}$`) }).select('_id');
    const ids = { $in: tenantIds };
    await UserCompany.deleteMany({ tenantId: ids });
    await User.deleteMany({ $or: [{ tenantId: ids }, { accountId: { $in: accounts.map((a) => a._id) } }] });
    await Company.deleteMany({ tenantId: ids });
    await Tenant.deleteMany({ _id: ids });
    await UserAccount.deleteMany({ _id: { $in: accounts.map((a) => a._id) } });
  });

  describe('GET /api/auth/businesses', () => {
    it('needs a session', async () => {
      expect((await request(app).get('/api/auth/businesses')).statusCode).toBe(401);
    });

    it('lists the businesses of the account sorted by name, current only on the open one, without suspended or inactive ones', async () => {
      const res = await request(app).get('/api/auth/businesses').set(bearer(tokenOf(ownerRe)));
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.businesses).toEqual([
        { tenantId: ownerReTenant, name: `Seed owner ${stamp}`, businessType: 'real_estate', role: 'tenant_admin', current: true },
        { tenantId: resTenant, name: `Torres ${stamp}`, businessType: 'residential_complex', role: 'tenant_admin', current: false },
      ]);
    });

    it('marks the other business as current when it is the open one', async () => {
      const res = await request(app).get('/api/auth/businesses').set(bearer(tokenOf(ownerRes)));
      expect(res.body.data.businesses.map((b) => [b.name, b.current])).toEqual([[`Seed owner ${stamp}`, false], [`Torres ${stamp}`, true]]);
    });

    it('lists a superadmin with a second business, each with its own role', async () => {
      const t = await makeTenant('Edificio Raíz', { businessType: 'residential_complex', status: 'active' });
      await User.create({ accountId: root.accountId, tenantId: t._id, role: 'tenant_admin' });
      const res = await request(app).get('/api/auth/businesses').set(bearer(tokenOf(root, 'superadmin')));
      expect(res.statusCode).toBe(200);
      const roles = Object.fromEntries(res.body.data.businesses.map((b) => [b.name, b.role]));
      expect(roles).toEqual({ [`Edificio Raíz ${stamp}`]: 'tenant_admin', [`Seed root ${stamp}`]: 'superadmin' });
    });

    it('refuses a buyer session, even when the account has a team membership', async () => {
      const buyerOf = await User.create({ accountId: owner._id, tenantId: foreignTenant, role: 'cliente', clientId: new mongoose.Types.ObjectId() });
      try {
        const res = await request(app).get('/api/auth/businesses').set(bearer(tokenOf(buyerOf)));
        expect(res.statusCode).toBe(403);
      } finally {
        await User.deleteOne({ _id: buyerOf._id });
      }
    });
  });

  describe('a team account that is also a buyer in another tenant', () => {
    it('omits that tenant from the list and refuses to switch to it', async () => {
      const buyerOf = await User.create({ accountId: owner._id, tenantId: foreignTenant, role: 'cliente', clientId: new mongoose.Types.ObjectId() });
      try {
        const list = await request(app).get('/api/auth/businesses').set(bearer(tokenOf(ownerRe)));
        expect(list.body.data.businesses.map((b) => b.tenantId)).not.toContain(foreignTenant);
        const res = await request(app).post('/api/auth/switch-tenant').set(bearer(tokenOf(ownerRe))).send({ tenantId: foreignTenant });
        expect(res.statusCode).toBe(403);
      } finally {
        await User.deleteOne({ _id: buyerOf._id });
      }
    });
  });

  describe('POST /api/auth/switch-tenant', () => {
    const switchTo = (token, tenantId) => request(app).post('/api/auth/switch-tenant').set(bearer(token)).send({ tenantId });

    it('needs a session', async () => {
      expect((await request(app).post('/api/auth/switch-tenant').send({ tenantId: resTenant })).statusCode).toBe(401);
    });

    it('answers a token whose tenant and role belong to the chosen business, with the user of select-tenant', async () => {
      const res = await switchTo(tokenOf(ownerRe), resTenant);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      const decoded = jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET);
      expect(decoded).toMatchObject({ accountId: String(owner._id), userId: String(ownerRes._id), tenantId: resTenant, role: 'tenant_admin' });
      expect(res.body.data.user).toMatchObject({ id: String(owner._id), tenantId: resTenant, tenantName: `Torres ${stamp}`, businessType: 'residential_complex', role: 'tenant_admin' });
      expect(Object.keys(res.body.data).sort()).toEqual(['accessToken', 'user']);
    });

    it('sets the session cookies and a refresh token of the account', async () => {
      const res = await switchTo(tokenOf(ownerRe), resTenant);
      expect(cookiePair(res.headers['set-cookie'], 'accessToken')).toBeTruthy();
      const refresh = cookiePair(res.headers['set-cookie'], 'refreshToken');
      expect(refresh).toBeTruthy();
      const raw = res.headers['set-cookie'].find((c) => c.startsWith('refreshToken='));
      expect(raw).toMatch(/Path=\/api\/auth\/refresh/);
    });

    it('takes the role from the database, not from the old token', async () => {
      // The old token claims superadmin on the first business; the membership says tenant_admin
      const res = await switchTo(tokenOf(ownerRe, 'superadmin'), resTenant);
      expect(jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET).role).toBe('tenant_admin');
    });

    it('opens the business already open and answers normally', async () => {
      const res = await switchTo(tokenOf(ownerRe), ownerReTenant);
      expect(res.statusCode).toBe(200);
      expect(jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET).tenantId).toBe(ownerReTenant);
    });

    it('keeps each role of a superadmin with a second business', async () => {
      const t = await Tenant.findOne({ name: `Edificio Raíz ${stamp}` });
      const res = await switchTo(tokenOf(root, 'superadmin'), String(t._id));
      expect(res.statusCode).toBe(200);
      expect(jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET).role).toBe('tenant_admin');
      const back = await switchTo(res.body.data.accessToken, String(root.tenantId));
      expect(jwt.verify(back.body.data.accessToken, process.env.JWT_SECRET).role).toBe('superadmin');
    });

    it('accepts the tenantId in uppercase hex, as select-tenant does', async () => {
      const res = await switchTo(tokenOf(ownerRe), resTenant.toUpperCase());
      expect(res.statusCode).toBe(200);
      expect(jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET).tenantId).toBe(resTenant);
    });

    it('refuses a business without access, an inactive access or a suspended business with 403', async () => {
      for (const id of [foreignTenant, inactiveTenant, suspendedTenant, '64b000000000000000000000']) {
        const res = await switchTo(tokenOf(ownerRe), id);
        expect(res.statusCode).toBe(403);
        expect(res.body.success).toBe(false);
        expect(res.body.data).toBeUndefined();
      }
    });

    it('refuses a malformed or missing tenantId with 400', async () => {
      for (const id of ['abc', '', undefined, 123, { $ne: null }, ['x']]) {
        const res = await switchTo(tokenOf(ownerRe), id);
        expect(res.statusCode).toBe(400);
      }
    });

    it('refuses a buyer session with 403, even when the account has a team membership', async () => {
      const buyerOf = await User.create({ accountId: owner._id, tenantId: foreignTenant, role: 'cliente', clientId: new mongoose.Types.ObjectId() });
      try {
        const res = await switchTo(tokenOf(buyerOf), resTenant);
        expect(res.statusCode).toBe(403);
        expect(res.body.data).toBeUndefined();
      } finally {
        await User.deleteOne({ _id: buyerOf._id });
      }
    });

    it('with the new token the residential business answers /api/admin-users and refuses /api/lots', async () => {
      const token = (await switchTo(tokenOf(ownerRe), resTenant)).body.data.accessToken;
      expect((await request(app).get('/api/admin-users/all').set(bearer(token))).statusCode).toBe(200);
      const lots = await request(app).get('/api/lots').set(bearer(token));
      expect(lots.statusCode).toBe(403);
      expect(lots.body.code).toBe('WRONG_BUSINESS_TYPE');
    });

    it('POST /auth/refresh with the new tenantId stays in the new business', async () => {
      const res = await switchTo(tokenOf(ownerRe), resTenant);
      const refresh = cookiePair(res.headers['set-cookie'], 'refreshToken');
      const again = await request(app).post('/api/auth/refresh').set('Cookie', refresh).send({ tenantId: resTenant });
      expect(again.statusCode).toBe(200);
      expect(jwt.verify(again.body.data.accessToken, process.env.JWT_SECRET)).toMatchObject({ tenantId: resTenant });
    });
  });
});
