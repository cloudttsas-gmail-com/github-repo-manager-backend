import mongoose from 'mongoose';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import '../src/models/Lot.js';
import { buildStatementSummary, getCompanyOverdueStats, isQuotaOverdue } from '../src/services/statementSummary.service.js';
import { overdueByContract } from '../src/services/arrears.service.js';
import { buildAudience } from '../src/services/campaignAudience.service.js';

// 12 January 2026 is a Monday holiday (Reyes): the quota can be paid on Tuesday the 13th
const due = new Date('2026-01-12T12:00:00-05:00');
const tuesday = new Date('2026-01-13T10:00:00-05:00');
const wednesday = new Date('2026-01-14T10:00:00-05:00');
const stamp = Date.now();
// The summary signs public links with JWT_SECRET
process.env.JWT_SECRET = process.env.JWT_SECRET || 'holiday-test-secret';

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) await mongoose.connect(process.env.MONGODB_URI);
});
afterAll(() => mongoose.disconnect());

describe('A quota due on a holiday is not overdue until the next business day', () => {
  const quota = { type: 'normal', number: 1, value: 500000, amountPaid: 0, status: 'pendiente', dueDate: due };
  const contract = { _id: new mongoose.Types.ObjectId(), totalValue: 500000 };

  it('in the statement summary', () => {
    expect(isQuotaOverdue(quota, tuesday)).toBe(false);
    expect(buildStatementSummary(contract, [quota], { now: tuesday })).toMatchObject({ status: 'al_dia', daysOverdue: 0 });
    expect(isQuotaOverdue(quota, wednesday)).toBe(true);
    expect(buildStatementSummary(contract, [quota], { now: wednesday })).toMatchObject({ status: 'en_mora', daysOverdue: 1 });
  });

  describe('in the company figures', () => {
    let scope;
    beforeAll(async () => {
      const tenant = await Tenant.create({ name: `Holiday tenant ${stamp}`, slug: `holiday-${stamp}` });
      const company = await Company.create({ tenantId: tenant._id, name: `Holiday project ${stamp}`, slug: `holiday-project-${stamp}` });
      scope = { tenantId: tenant._id, companyId: company._id };
      const client = await Client.create({ ...scope, name: 'Holiday Buyer', idNumber: `HD${stamp}`, phone: '3000000000' });
      const saved = await Contract.create({ ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: 500000 });
      await Quota.create({ ...scope, contract: saved._id, number: 1, type: 'normal', value: 500000, dueDate: due, status: 'pendiente' });
    });

    afterAll(async () => {
      await Promise.all([Quota, Contract, Client, Company].map((M) => M.deleteMany({ companyId: scope.companyId })));
      await Company.deleteMany({ _id: scope.companyId });
      await Tenant.deleteMany({ _id: scope.tenantId });
    });

    it('arrears ranges and overdue stats wait for Wednesday', async () => {
      expect((await overdueByContract(scope, tuesday)).contracts).toBe(0);
      expect((await getCompanyOverdueStats(scope.tenantId, scope.companyId, tuesday)).overdueQuotas).toBe(0);
      const late = await overdueByContract(scope, wednesday);
      expect(late.contracts).toBe(1);
      expect(late.ranges.MORA_1_30.contracts).toBe(1);
      expect((await getCompanyOverdueStats(scope.tenantId, scope.companyId, wednesday)).overdueQuotas).toBe(1);
    });

    it('a «vence en N días» send never reaches a quota whose due date already passed', async () => {
      const audience = await buildAudience({ ...scope, filters: { mora: 'al_dia', dueWithinDays: 7 } }, tuesday);
      expect(audience.matched).toBe(0);
      const before = await buildAudience({ ...scope, filters: { mora: 'al_dia', dueWithinDays: 7 } }, new Date('2026-01-09T10:00:00-05:00'));
      expect(before.matched).toBe(1);
    });
  });
});
