import 'dotenv/config';
import { jest } from '@jest/globals';
import request from 'supertest';

// No R2 in tests
jest.unstable_mockModule('../src/utils/storage.js', () => ({
  buildObjectKey: (folder) => `${folder}/test`,
  uploadToR2: async (file, folder) => `https://files.test/${folder}/test.pdf`,
  deleteFromR2: async () => {},
  default: {},
}));
const { default: app } = await import('../src/app.js');
const rules = await import('../src/services/paymentPlanRules.js');
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import AuditLog from '../src/models/AuditLog.js';

// The initial quota's deadline: 15 or 30 days chosen at the sale
const { buildSalePlan, toCalendarDate, toISODate } = rules;
const iso = (date) => toISODate(toCalendarDate(date));
const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@deadline.test`;

describe('Initial quota deadline chosen at the sale (rules)', () => {
  const plan = (initialDeadlineDays, policy = {}) => buildSalePlan({
    saleDate: '2027-01-10', totalValue: 10000000, initialQuotaPercentage: 30, installmentsCount: 4, paymentDay: 5,
    policy, initialDeadlineDays,
  });

  it('15 or 30 days from the sale', () => {
    expect(iso(plan(15).initialDeadline)).toBe('2027-01-25');
    expect(plan(15).policy.initialDeadlineDays).toBe(15);
    expect(iso(plan(30).initialDeadline)).toBe('2027-02-09');
    expect(iso(plan('15').initialDeadline)).toBe('2027-01-25');
  });

  it('without a choice, the project policy', () => {
    expect(iso(plan(undefined).initialDeadline)).toBe('2027-02-09');
    expect(plan(undefined).policy.initialDeadlineDays).toBe(30);
  });

  it('only 15, 30 or the project policy', () => {
    expect(() => plan(20)).toThrow('El plazo de la cuota inicial debe ser 15 o 30 días');
    expect(iso(plan(45, { initialDeadlineDays: 45 }).initialDeadline)).toBe('2027-02-24');
  });
});

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Tenant deadline ${name} ${stamp}`, companyName: `Company deadline ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role, extra = {}) => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${role}`, email: email(`${role}${extra.suffix || ''}`), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(`${role}${extra.suffix || ''}`), password });
  const user = await User.findOne({ tenantId: owner.tenantId, role }).sort({ createdAt: -1 });
  return { token: login.body.data.accessToken, userId: String(user._id) };
};

describe('Initial quota deadline (API)', () => {
  let a;
  let b;
  let client;
  let lotCounter = 0;

  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const newLot = () => Lot.create({
    tenantId: a.tenantId, companyId: a.companyId, lotNumber: `D${stamp}-${++lotCounter}`, manzana: 'M1', area: 100, price: 10000000, status: 'disponible',
  });
  const sale = (lot, body = {}) => ({
    clientId: client._id.toString(), totalValue: 10000000, initialQuotaPercentage: 30, installmentsCount: 4, contractDate: '2027-01-10', paymentDay: 5, ...body,
  });

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    client = await Client.create({ tenantId: a.tenantId, companyId: a.companyId, name: 'Deadline Buyer', idNumber: `DL${stamp}`, phone: '3000000000' });
  });

  afterAll(async () => {
    const tenantIds = [a?.tenantId, b?.tenantId].filter(Boolean);
    await PaymentAttempt.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /deadline\.test$/ });
  });

  describe('sale', () => {
    it('the preview and the sale use the chosen days', async () => {
      const lot = await newLot();
      const preview = await request(app).post(`/api/lots/${lot._id}/sale-preview?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 15 }));
      expect(preview.statusCode).toBe(200);
      expect(preview.body.data.initialDeadline).toBe('2027-01-25');

      const sold = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 15 }));
      expect(sold.statusCode).toBe(200);
      const contract = await Contract.findById(sold.body.data.contract._id);
      expect(iso(contract.initialDeadline)).toBe('2027-01-25');
      expect(contract.planPolicy.initialDeadlineDays).toBe(15);
    });

    it('another number of days is rejected before creating anything', async () => {
      const lot = await newLot();
      const res = await request(app).post(`/api/lots/${lot._id}/sell?companyId=${a.companyId}`).set(auth(a.token))
        .send(sale(lot, { initialDeadlineDays: 20 }));
      expect(res.statusCode).toBe(400);
      expect(await Contract.countDocuments({ lot: lot._id })).toBe(0);
    });
  });
});

