import 'dotenv/config';
import { jest } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';

// No R2 in tests
jest.unstable_mockModule('../src/utils/storage.js', () => ({
  buildObjectKey: (folder) => `${folder}/test`,
  uploadToR2: async (file, folder) => `https://files.test/${folder}/test.pdf`,
  deleteFromR2: async () => {},
  default: {},
}));
const { default: app } = await import('../src/app.js');
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Commission from '../src/models/Commission.js';
import AuditLog from '../src/models/AuditLog.js';

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@termcommission.test`;
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);
const isoDay = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

describe('Terminating a contract and the seller commission', () => {
  let owner;
  let seller;
  let commission;
  let res;

  beforeAll(async () => {
    const reg = await request(app).post('/api/auth/register').send({
      name: 'Owner c', fullName: 'Owner c', email: email('owner'), password, confirmPassword: password,
      tenantName: `Tenant termcommission ${stamp}`, companyName: `Company termcommission ${stamp}`,
    });
    owner = { token: reg.body.data.accessToken, companyId: reg.body.data.company._id, tenantId: reg.body.data.company.tenantId };
    const created = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ password, companyIds: [owner.companyId], fullName: 'Asesor c', email: email('vendedor'), role: 'vendedor' });
    if (created.statusCode !== 201) throw new Error(JSON.stringify(created.body));
    seller = await User.findOne({ tenantId: owner.tenantId, role: 'vendedor' });
    const scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    const client = await Client.create({ ...scope, name: 'Comprador C', idNumber: `TC${stamp}`, phone: '3001234567' });
    const lot = await Lot.create({ ...scope, lotNumber: `C${stamp}`, manzana: 'M1', area: 100, price: 10000000, status: 'vendido', sellerId: seller._id });
    const contract = await Contract.create({
      ...scope, client: client._id, lot: lot._id, totalValue: 6000000, contractDate: daysFromNow(-90), status: 'ACTIVO', sellerId: seller._id,
    });
    await Quota.insertMany([
      { ...scope, contract: contract._id, type: 'inicial', number: 1, value: 3000000, amountPaid: 3000000, status: 'pagado', dueDate: daysFromNow(-60) },
      { ...scope, contract: contract._id, type: 'normal', number: 1, value: 1000000, status: 'pendiente', dueDate: daysFromNow(5) },
    ]);
    commission = await Commission.create({
      ...scope, contractId: contract._id, sellerId: seller._id, totalAmount: 1000000,
      installments: [
        { milestoneKey: 'INITIAL_QUOTA', amount: 300000, status: 'PAID' },
        { milestoneKey: 'QUOTA_NUMBER', quotaNumber: 1, amount: 200000, status: 'APPROVED' },
        { milestoneKey: 'QUOTA_NUMBER', quotaNumber: 2, amount: 100000, status: 'FILED' },
        { milestoneKey: 'QUOTA_NUMBER', quotaNumber: 3, amount: 100000, status: 'AVAILABLE' },
        { milestoneKey: 'QUOTA_NUMBER', quotaNumber: 6, amount: 150000, status: 'PENDING' },
        { milestoneKey: 'QUOTA_NUMBER', quotaNumber: 12, amount: 150000, status: 'PENDING' },
      ],
    });
    res = await request(app).post(`/api/contracts/${contract._id}/terminate?companyId=${owner.companyId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'incumplimiento', date: isoDay(new Date()), reason: 'Dejó de pagar', refundAmount: 0, retainedAmount: 0 });
  });

  afterAll(async () => {
    await Commission.deleteMany({ tenantId: owner?.tenantId });
    await Quota.deleteMany({ tenantId: owner?.tenantId });
    await Contract.deleteMany({ tenantId: owner?.tenantId });
    await Lot.deleteMany({ tenantId: owner?.tenantId });
    await Client.deleteMany({ tenantId: owner?.tenantId });
    await AuditLog.deleteMany({ tenantId: owner?.tenantId });
    await UserCompany.deleteMany({ tenantId: owner?.tenantId });
    await User.deleteMany({ tenantId: owner?.tenantId });
    await Company.deleteMany({ tenantId: owner?.tenantId });
    await Tenant.deleteMany({ _id: owner?.tenantId });
    await UserAccount.deleteMany({ email: /termcommission\.test$/ });
  });

  it('terminates the contract', () => {
    expect(res.statusCode).toBe(200);
    expect(res.body.data.cancelledCommissionInstallments).toBe(2);
  });

  it('cancels only the installments not earned yet, with the reason in their history', async () => {
    const stored = await Commission.findById(commission._id);
    expect(stored.installments.map((i) => i.status)).toEqual(['PAID', 'APPROVED', 'FILED', 'AVAILABLE', 'CANCELLED', 'CANCELLED']);
    const cancelled = stored.installments[4];
    expect(cancelled.history.at(-1)).toMatchObject({ action: 'CANCELLED', note: 'Contrato terminado' });
    expect(stored.installments[3].history).toHaveLength(0);
  });

  it('records the cancelled installments in the audit log', async () => {
    const log = await AuditLog.findOne({ tenantId: owner.tenantId, action: 'TERMINATE_CONTRACT' });
    expect(log.details.cancelledCommissionInstallments).toBe(2);
    expect(log.details.cancelledCommissionAmount).toBe(300000);
  });
});
