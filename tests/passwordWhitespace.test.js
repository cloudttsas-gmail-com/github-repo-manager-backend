import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@whitespace.test`;
const login = (mail, pass) => request(app).post('/api/auth/admin/login').send({ email: mail, password: pass });

describe('Login with spaces around the password', () => {
  let token;
  let companyId;
  let tenantId;

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner Whitespace',
      fullName: 'Owner Whitespace',
      email: email('owner'),
      password,
      confirmPassword: password,
      tenantName: `Tenant Whitespace ${stamp}`,
      companyName: `Company Whitespace ${stamp}`,
    });
    if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
    token = res.body.data.accessToken;
    companyId = res.body.data.company._id;
    tenantId = res.body.data.company.tenantId;
  });

  afterAll(async () => {
    const accounts = await UserAccount.find({ email: /@whitespace\.test$/ });
    const ids = accounts.map((a) => a._id);
    await User.deleteMany({ accountId: { $in: ids } });
    await UserAccount.deleteMany({ _id: { $in: ids } });
    await Company.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
  });

  it('accepts the exact password', async () => {
    const res = await login(email('owner'), password);
    expect(res.status).toBe(200);
  });

  it.each([
    ['a trailing space', `${password} `],
    ['a leading space', ` ${password}`],
    ['a trailing newline', `${password}\n`],
    ['a tab and spaces', `\t${password}  `],
  ])('accepts the password pasted with %s', async (_label, pasted) => {
    const res = await login(email('owner'), pasted);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('still rejects a wrong password and a space inside it', async () => {
    expect((await login(email('owner'), 'Password123?')).status).toBe(401);
    expect((await login(email('owner'), 'Password 123!')).status).toBe(401);
    expect((await login(email('owner'), '   ')).status).toBe(401);
  });

  it('saves a new member password without the spaces at its edges', async () => {
    const created = await request(app)
      .post(`/api/admin-users/create?companyId=${companyId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        fullName: 'Gerente Whitespace', email: email('gerente'), role: 'gerente',
        password: `  ${password} `, companyIds: [companyId],
      });
    expect(created.status).toBe(201);

    expect((await login(email('gerente'), password)).status).toBe(200);
    expect((await login(email('gerente'), `${password} `)).status).toBe(200);
  });

  it('keeps an older account whose password was saved with an edge space working', async () => {
    const legacy = await UserAccount.create({ email: email('legacy'), passwordHash: 'temporary-123', fullName: 'Legacy' });
    await User.create({ accountId: legacy._id, tenantId, role: 'gerente' });
    // Written straight to the collection, as it was before edges were trimmed
    await UserAccount.collection.updateOne(
      { _id: legacy._id },
      { $set: { passwordHash: await bcrypt.hash(`${password} `, 4) } },
    );

    expect((await login(email('legacy'), `${password} `)).status).toBe(200);
  });
});
