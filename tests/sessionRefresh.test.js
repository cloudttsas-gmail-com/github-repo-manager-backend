import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@refresh.test`;

const register = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name, fullName: name, email: email(name),
    password, confirmPassword: password,
    tenantName: `Tenant ${name} ${stamp}`, companyName: `Company ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { tenantId: String(res.body.data.company.tenantId), cookies: res.headers['set-cookie'] };
};

/** The `name=value` pair of a cookie set by a response */
const cookiePair = (setCookie, name) => (setCookie || []).find((c) => c.startsWith(`${name}=`))?.split(';')[0];

describe('POST /auth/refresh', () => {
  let main;
  let second;
  let multiAccount;

  beforeAll(async () => {
    main = await register('main');
    second = await register('second');
    // The main owner also belongs to the second team; that membership is the most recently updated
    multiAccount = await UserAccount.findOne({ email: email('main') });
    await User.create({ accountId: multiAccount._id, tenantId: second.tenantId, role: 'gerente' });
  });

  afterAll(async () => {
    const tenantId = { $in: [main?.tenantId, second?.tenantId] };
    await UserCompany.deleteMany({ tenantId });
    await User.deleteMany({ tenantId });
    await Company.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /refresh\.test$/ });
  });

  it('the login sets a refresh cookie scoped to the refresh route', () => {
    const raw = main.cookies.find((c) => c.startsWith('refreshToken='));
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/Path=\/api\/auth\/refresh/);
  });

  it('with the cookie returns a new access token, the user and rotates the cookie', async () => {
    const res = await request(app).post('/api/auth/refresh')
      .set('Cookie', cookiePair(main.cookies, 'refreshToken'));
    expect(res.statusCode).toBe(200);
    const decoded = jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET);
    expect(decoded.accountId).toBe(String(multiAccount._id));
    expect(res.body.data.user.id).toBe(String(multiAccount._id));
    expect(cookiePair(res.headers['set-cookie'], 'refreshToken')).toBeTruthy();
    expect(cookiePair(res.headers['set-cookie'], 'accessToken')).toBeTruthy();

    // The new token opens the API
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.data.accessToken}`);
    expect(me.statusCode).toBe(200);
  });

  it('with tenantId keeps the session in that inmobiliaria', async () => {
    for (const tenantId of [main.tenantId, second.tenantId]) {
      const res = await request(app).post('/api/auth/refresh')
        .set('Cookie', cookiePair(main.cookies, 'refreshToken'))
        .send({ tenantId });
      expect(res.statusCode).toBe(200);
      const decoded = jwt.verify(res.body.data.accessToken, process.env.JWT_SECRET);
      expect(decoded.tenantId).toBe(tenantId);
      expect(res.body.data.user.tenantId).toBe(tenantId);
    }
    const ownerRole = jwt.decode((await request(app).post('/api/auth/refresh')
      .set('Cookie', cookiePair(main.cookies, 'refreshToken'))
      .send({ tenantId: main.tenantId })).body.data.accessToken).role;
    expect(ownerRole).toBe('tenant_admin');
  });

  it('with a tenantId without access falls back to an active membership of the account', async () => {
    const res = await request(app).post('/api/auth/refresh')
      .set('Cookie', cookiePair(main.cookies, 'refreshToken'))
      .send({ tenantId: '64b000000000000000000000' });
    expect(res.statusCode).toBe(200);
    expect([main.tenantId, second.tenantId]).toContain(jwt.decode(res.body.data.accessToken).tenantId);
  });

  it('without the cookie answers 401', async () => {
    const res = await request(app).post('/api/auth/refresh').send({ tenantId: main.tenantId });
    expect(res.statusCode).toBe(401);
  });

  it('with an invalid cookie answers 401', async () => {
    const res = await request(app).post('/api/auth/refresh').set('Cookie', 'refreshToken=not-a-token');
    expect(res.statusCode).toBe(401);
  });

  it('a deactivated account answers 401', async () => {
    const account = await UserAccount.findOne({ email: email('second') });
    await UserAccount.updateOne({ _id: account._id }, { status: 'inactive' });
    try {
      const res = await request(app).post('/api/auth/refresh')
        .set('Cookie', cookiePair(second.cookies, 'refreshToken'));
      expect(res.statusCode).toBe(401);
    } finally {
      await UserAccount.updateOne({ _id: account._id }, { status: 'active' });
    }
  });

  it('logout clears the session cookies without an access token', async () => {
    const res = await request(app).post('/api/auth/logout');
    expect(res.statusCode).toBe(200);
    const cleared = res.headers['set-cookie'] || [];
    expect(cleared.find((c) => c.startsWith('refreshToken=;'))).toMatch(/Path=\/api\/auth\/refresh/);
    expect(cleared.find((c) => c.startsWith('accessToken=;'))).toBeTruthy();
  });

  it('the Authorization header wins over the browser-wide access cookie', async () => {
    const mainSession = await request(app).post('/api/auth/refresh')
      .set('Cookie', cookiePair(main.cookies, 'refreshToken')).send({ tenantId: main.tenantId });
    const me = await request(app).get('/api/auth/me')
      .set('Authorization', `Bearer ${mainSession.body.data.accessToken}`)
      .set('Cookie', cookiePair(second.cookies, 'accessToken'));
    expect(me.statusCode).toBe(200);
    expect(String(me.body.data.user.tenantId)).toBe(main.tenantId);
  });
});
