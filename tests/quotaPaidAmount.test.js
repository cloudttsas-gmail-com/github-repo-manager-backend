import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { ROLE_PERMISSIONS, PERMISSIONS } from '../src/config/permissions.js';

// «Corregir valor pagado»: the paid amount of one quota, corrected by hand. Only the superadmin for
// now; it is its own permission so other roles can get it later.
const stamp = Date.now();
const password = 'Password123!';

describe('Correcting the paid amount of a quota', () => {
  let owner;
  let superToken;
  let scope;
  let quota;

  const correct = (token, quotaId, body) => request(app)
    .put(`/api/payments/quotas/${quotaId}/paid-amount?companyId=${owner.companyId}`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner paid', fullName: 'Owner paid', email: `owner.${stamp}@paidamount.test`,
      password, confirmPassword: password,
      tenantName: `Tenant paid ${stamp}`, companyName: `Company paid ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };

    // A second member of the same tenant made superadmin
    const sup = await request(app).post('/api/auth/register').send({
      name: 'Super paid', fullName: 'Super paid', email: `super.${stamp}@paidamount.test`,
      password, confirmPassword: password,
      tenantName: `Tenant super paid ${stamp}`, companyName: `Company super paid ${stamp}`,
    });
    const account = await UserAccount.findOne({ email: `super.${stamp}@paidamount.test` });
    const membership = await User.findOne({ accountId: account._id });
    await User.updateOne({ _id: membership._id }, { role: 'superadmin' });
    superToken = generateAccessToken({ accountId: account._id, userId: membership._id, tenantId: membership.tenantId, role: 'superadmin' });
    expect(sup.statusCode).toBe(201);

    const client = await Client.create({ ...scope, name: 'Paid Buyer', idNumber: `PA${stamp}`, phone: '3000000000' });
    const contract = await Contract.create({ ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: 1546000 });
    const due = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    quota = await Quota.create({ ...scope, contract: contract._id, number: 1, type: 'normal', value: 773000, amountPaid: 812932, status: 'pagado', dueDate: due });
  });

  afterAll(async () => {
    const tenants = await Tenant.find({ name: { $in: [`Tenant paid ${stamp}`, `Tenant super paid ${stamp}`] } });
    const tenantIds = tenants.map((t) => t._id);
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /paidamount\.test$/ });
  });

  it('is its own permission, held only by the superadmin for now', () => {
    expect(PERMISSIONS.CUOTAS_EDIT_PAID).toBe('CUOTAS_EDIT_PAID');
    const holders = Object.entries(ROLE_PERMISSIONS).filter(([, perms]) => perms.includes('CUOTAS_EDIT_PAID')).map(([role]) => role);
    expect(holders).toEqual(['superadmin']);
  });

  it('the administrator of the inmobiliaria cannot correct it', async () => {
    const res = await correct(owner.token, quota._id, { amountPaid: 773000, reason: 'Corrección' });
    expect(res.statusCode).toBe(403);
    expect((await Quota.findById(quota._id)).amountPaid).toBe(812932);
  });

  it('needs a reason and an amount that is a number of 0 or more', async () => {
    expect((await correct(superToken, quota._id, { amountPaid: 773000 })).statusCode).toBe(400);
    expect((await correct(superToken, quota._id, { amountPaid: -1, reason: 'x' })).statusCode).toBe(400);
    expect((await correct(superToken, quota._id, { amountPaid: 'abc', reason: 'x' })).statusCode).toBe(400);
    expect((await Quota.findById(quota._id)).amountPaid).toBe(812932);
  });

  it('the superadmin corrects it: the value of the quota never changes, its state follows, and it is recorded', async () => {
    const res = await correct(superToken, quota._id, { amountPaid: 500000, reason: 'El banco devolvió parte del pago' });
    expect(res.statusCode).toBe(200);
    const after = await Quota.findById(quota._id).lean();
    expect(after).toMatchObject({ value: 773000, amountPaid: 500000, status: 'mora' });
    expect(after.paidAmountCorrections).toHaveLength(1);
    expect(after.paidAmountCorrections[0]).toMatchObject({ from: 812932, to: 500000, reason: 'El banco devolvió parte del pago' });
    const audit = await AuditLog.findOne({ action: 'CORRECT_QUOTA_PAID_AMOUNT', targetId: quota._id }).lean();
    expect(audit.details).toMatchObject({ from: 812932, to: 500000, value: 773000 });

    const back = await correct(superToken, quota._id, { amountPaid: 773000, reason: 'Pago completo' });
    expect(back.statusCode).toBe(200);
    expect(await Quota.findById(quota._id).lean()).toMatchObject({ value: 773000, amountPaid: 773000, status: 'pagado' });
  });
});
