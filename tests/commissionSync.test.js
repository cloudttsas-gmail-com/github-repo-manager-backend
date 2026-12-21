import mongoose from 'mongoose';
import Commission from '../src/models/Commission.js';
import CommissionPlan from '../src/models/CommissionPlan.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import { buildCommissionForContract, evaluateCommissionMilestones, syncRetroactiveCommissions } from '../src/services/commission.service.js';

const id = () => new mongoose.Types.ObjectId();
const TIERS = [
  { initialQuotaPercentage: 10, milestones: [{ key: 'INITIAL_QUOTA', amount: 25 }, { key: 'QUOTA_NUMBER', quotaNumber: 6, amount: 25 }] },
  { initialQuotaPercentage: 30, milestones: [{ key: 'INITIAL_QUOTA', amount: 50 }] },
];

// The list of commissions runs the sync on every visit: it must leave the same as going contract by contract
describe('The sync of the commissions of a project', () => {
  const projects = [];

  // [initial quota %, initial quotas, normal quotas, extra fields of the contract, installment statuses it already has]
  const CASES = [
    [10, ['pagado', 'pagado'], { 6: 'pagado' }],
    [10, ['pagado', 'pendiente'], { 6: 'pagado' }],
    [10, ['pagado'], { 5: 'pagado', 6: 'mora' }],
    [10, [], { 6: 'pagado' }],
    [10, [], {}],
    [30, ['pagado'], {}],
    [5, ['pagado'], {}],
    [10, ['pagado'], { 6: 'pagado' }, {}, ['PAID', 'PENDING']],
    [10, ['pagado'], { 6: 'pagado' }, {}, ['FILED', 'CANCELLED']],
    [10, ['pagado'], {}, { status: 'TERMINADO' }],
    [10, ['pagado'], {}, { sellerId: null }],
  ];

  const newProject = async () => {
    const scope = { tenantId: id(), companyId: id() };
    projects.push(scope);
    const plan = await CommissionPlan.create({ ...scope, name: 'Plan', baseType: 'fixed', baseValue: 50, isActive: true, tiers: TIERS });
    const contracts = CASES.map(([percentage, , , extra], n) => ({ _id: id(), ...scope, client: id(), sellerId: id(), status: 'ACTIVO', totalValue: 1000, initialQuotaPercentage: percentage, excelRowId: n, ...extra }));
    await Contract.collection.insertMany(contracts);
    const quotas = CASES.flatMap(([, initial, normal], n) => [
      ...initial.map((status, i) => ({ number: i + 1, type: 'inicial', status })),
      // An initial quota #6 must never count as the monthly #6
      ...Object.entries(normal).map(([number, status]) => ({ number: Number(number), type: 'normal', status })),
    ].map((quota) => ({ ...scope, contract: contracts[n]._id, value: 10, ...quota })));
    await Quota.collection.insertMany(quotas);
    for (const [n, [, , , , statuses]] of CASES.entries()) {
      if (!statuses) continue;
      await Commission.create({
        ...scope, planId: plan._id, contractId: contracts[n]._id, sellerId: contracts[n].sellerId, initialQuotaPercentage: 10, totalAmount: 50,
        installments: TIERS[0].milestones.map((m, i) => ({ milestoneKey: m.key, quotaNumber: m.quotaNumber, amount: m.amount, status: statuses[i] })),
      });
    }
    return { scope, contracts };
  };

  const stateOf = async ({ scope, contracts }) => Promise.all(contracts.map(async (contract) => {
    const found = await Commission.find({ ...scope, contractId: contract._id }).lean();
    return found.map((c) => [c.totalAmount, String(c.sellerId) === String(contract.sellerId), c.installments.map((i) => i.status)]);
  }));

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(process.env.MONGODB_URI);
  });

  afterAll(async () => {
    for (const scope of projects) await Promise.all([Commission, CommissionPlan, Contract, Quota].map((Model) => Model.deleteMany(scope)));
  });

  it('creates and activates the same as going contract by contract, and running it again changes nothing', async () => {
    const one = await newProject();
    for (const contract of one.contracts.filter((c) => c.sellerId && c.status !== 'TERMINADO')) {
      const has = await Commission.exists({ ...one.scope, contractId: contract._id });
      if (has || await buildCommissionForContract({ contract, ...one.scope })) await evaluateCommissionMilestones({ contractId: contract._id, ...one.scope });
    }
    const expected = await stateOf(one);
    expect(expected[0]).toEqual([[50, true, ['AVAILABLE', 'AVAILABLE']]]);
    expect(expected[1]).toEqual([[50, true, ['PENDING', 'AVAILABLE']]]);

    const all = await newProject();
    await syncRetroactiveCommissions(all.scope);
    expect(await stateOf(all)).toEqual(expected);
    await syncRetroactiveCommissions(all.scope);
    expect(await stateOf(all)).toEqual(expected);
  });

  it('asks the database the same few times however many contracts there are', async () => {
    const { scope } = await newProject();
    await syncRetroactiveCommissions(scope);
    const calls = [];
    mongoose.set('debug', (collection, method) => calls.push(`${collection}.${method}`));
    await syncRetroactiveCommissions(scope);
    mongoose.set('debug', false);
    expect(calls.length).toBeLessThanOrEqual(4);
  });
});
