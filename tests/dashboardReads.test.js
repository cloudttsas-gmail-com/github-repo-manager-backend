import mongoose from 'mongoose';
import Client from '../src/models/Client.js';
import Company from '../src/models/Company.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import {
  collectionLedger, collectedBetween, dueBetween, dueByPeriod, incompletePlans, periodEntries, portfolioFigures, projectBalances,
} from '../src/services/collections.service.js';
import { evaluateForScreens } from '../src/services/importReviewRows.service.js';
import { lastBogotaMonths } from '../src/utils/dates.js';

const id = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const day = (n) => new Date(NOW.getTime() + n * DAY);

/**
 * Inicio and Pendientes read figures the database adds up; the reports read the whole ledger. Both must
 * give the same money, whatever the quotas look like (old imports left dates and amounts missing).
 */
describe('What Inicio reads gives the same figures as the whole ledger', () => {
  const scope = { tenantId: id(), companyId: id() };
  const seller = id();
  const months = lastBogotaMonths(6);

  // Stored as they are: the odd shapes come from old data, which the models no longer write
  const SHAPES = [
    { status: 'pagado', value: 100, amountPaid: 100, dueDate: day(-40), paymentDate: day(-38) },
    { status: 'pagado', value: 100, dueDate: day(-70), paymentDate: day(-65) },
    { status: 'pagado', value: 100, amountPaid: -5, dueDate: day(-10) },
    { status: 'pagado', value: 100, amountPaid: 140, dueDate: day(-20) },
    { status: 'mora', value: 100, amountPaid: 30, dueDate: day(-35), paymentDate: day(-3) },
    { status: 'mora', value: 100, amountPaid: null, dueDate: day(-90) },
    { status: 'pendiente', value: 100, amountPaid: 120, dueDate: day(-5) },
    { status: 'pendiente', value: 100, dueDate: day(45) },
    { status: 'pendiente', value: 100 },
    { status: 'pendiente', value: 100, dueDate: null },
    { status: 'pendiente', dueDate: day(-15) },
    { status: 'pendiente', value: 100, dueDate: new Date('0206-03-15T17:00:00Z') },
    { status: 'anulada', value: 100, amountPaid: 20, dueDate: day(-25), paymentDate: day(-24) },
  ];

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(process.env.MONGODB_URI);
    const contracts = [];
    const quotas = [];
    const payments = [];
    const CONTRACTS = [
      { status: 'ACTIVO', totalValue: 1300 }, { status: 'ACTIVO', totalValue: 5000, recaudadoSiigo2024: 900 },
      { status: 'ACTIVO', recaudadoSiigo2025: 50 }, { status: 'TERMINADO', totalValue: 1300 }, { status: 'ACTIVO', totalValue: 700, empty: true },
    ];
    CONTRACTS.forEach(({ empty, ...fields }, n) => {
      const contract = { _id: id(), ...scope, client: id(), createdAt: day(-200 + n), ...(n % 2 && { sellerId: seller }), ...fields };
      contracts.push(contract);
      if (empty) return;
      const own = SHAPES.map((shape, i) => ({ _id: id(), ...scope, contract: contract._id, number: i + 1, type: i ? 'normal' : 'inicial', ...shape }));
      quotas.push(...own);
      const pay = (parts, extra) => payments.push({
        _id: id(), ...scope, contractId: contract._id, status: 'APROBADO', createdAt: day(-12), quotas: parts.map(([i, amount]) => ({ quotaId: own[i]._id, amount })), ...extra,
      });
      // The first quota: filled over two months, and a later payment it can no longer hold
      pay([[0, 60]], { fechaPago: day(-75) });
      pay([[0, 30], [3, 100]], { fechaPago: day(-33) });
      pay([[0, 50], [4, 10]], { fechaPago: day(-1) });
      // No payment date (its record counts), an unknown one, one that was never approved and an empty part
      pay([[3, 25]], {});
      pay([[1, 40]], { fechaPago: day(-2), dateUnknown: true });
      pay([[4, 20]], { fechaPago: day(-2), status: 'RECHAZADO' });
      pay([[12, 0]], { fechaPago: day(-2) });
    });
    await Contract.collection.insertMany(contracts);
    await Quota.collection.insertMany(quotas);
    await PaymentAttempt.collection.insertMany(payments);
  });

  afterAll(async () => {
    await Promise.all([Contract, Quota, PaymentAttempt].map((Model) => Model.deleteMany(scope)));
  });

  it.each([['the project', {}], ['a seller', { sellerId: seller }]])('for %s', async (_who, extra) => {
    const reads = { ...scope, ...extra };
    const ledger = await collectionLedger(reads);
    const balances = await projectBalances(reads, NOW);
    expect(balances.contracts).toHaveLength(ledger.contracts.length);

    const figures = portfolioFigures(ledger, NOW);
    expect(figures.overdue).toBeGreaterThan(0);
    expect(figures.unscheduled).toBeGreaterThan(0);
    expect(portfolioFigures(balances, NOW)).toEqual(figures);
    expect(incompletePlans(balances, NOW)).toEqual(incompletePlans(ledger, NOW));

    const ids = ledger.contracts.map((c) => c._id);
    const entries = await periodEntries(ids, months[0].start, months.at(-1).end);
    const collected = months.map((m) => collectedBetween(ledger.entries, m.start, m.end));
    expect(collected.reduce((sum, amount) => sum + amount, 0)).toBeGreaterThan(0);
    expect(months.map((m) => collectedBetween(entries, m.start, m.end))).toEqual(collected);
    // One month alone: a payment of an earlier month still fills the quota first
    const last = months.at(-1);
    const lastEntries = await periodEntries(ids, last.start, last.end);
    expect(collectedBetween(lastEntries, last.start, last.end)).toBe(collected.at(-1));
    expect(await dueByPeriod(ids, months)).toEqual(months.map((m) => dueBetween(ledger.quotas, m.start, m.end)));
  });
});

describe('The check of an imported project is repeated only when its data changes', () => {
  const tenantId = id();
  let company;
  let client;
  const after = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(process.env.MONGODB_URI);
    const _id = id();
    company = { _id, tenantId, importReview: { pausedAt: day(-1), lastImportAt: day(-1), mode: 'all' } };
    client = await Client.create({ tenantId, companyId: _id, name: 'Comprador Prueba', idNumber: `R${Date.now()}`, phone: '3000000001' });
    await Contract.collection.insertOne({
      _id: id(), tenantId, companyId: _id, client: client._id, status: 'ACTIVO', totalValue: 100, excelRowId: 2, createdAt: day(-1), updatedAt: day(-1),
    });
  });

  afterAll(async () => {
    await Promise.all([Contract, Quota, Client].map((Model) => Model.deleteMany({ tenantId })));
    await Company.deleteMany({ tenantId });
  });

  it('gives the same check while nothing changes, and a fresh one after a correction or a deletion', async () => {
    const first = await evaluateForScreens(company);
    expect(first.size).toBe(1);
    await after(5);
    expect(await evaluateForScreens(company)).toBe(first);

    await Client.updateOne({ _id: client._id }, { name: 'Comprador Corregido' });
    const second = await evaluateForScreens(company);
    expect(second).not.toBe(first);
    expect([...second.values()][0].name).toBe('Comprador Corregido');

    await Contract.deleteMany({ tenantId });
    expect((await evaluateForScreens(company)).size).toBe(0);
  });
});
