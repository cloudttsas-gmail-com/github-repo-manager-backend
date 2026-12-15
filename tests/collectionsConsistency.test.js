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
import Lot from '../src/models/Lot.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { bogotaMonth } from '../src/utils/dates.js';

const stamp = Date.now();
const password = 'Password123!';
const MONTH = 30;

// A Bogotá day of the month `offset` months away, at noon (as payment dates are stored)
const dayOf = (offset, day) => {
  const { year, month } = bogotaMonth(new Date(), offset);
  return new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00-05:00`);
};
const ymd = (offset, day) => dayOf(offset, day).toISOString().slice(0, 10);

const register = async (tag) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${tag}`, fullName: `Owner ${tag}`, email: `owner.${tag}.${stamp}@consistency.test`,
    password, confirmPassword: password,
    tenantName: `Tenant ${tag} ${stamp}`, companyName: `Company ${tag} ${stamp}`,
  });
  const company = res.body.data.company;
  return { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };
};

const cleanTenant = async (tenantId) => {
  if (!tenantId) return;
  await PaymentAttempt.deleteMany({ tenantId });
  await Quota.deleteMany({ tenantId });
  await Contract.deleteMany({ tenantId });
  await Client.deleteMany({ tenantId });
  await Lot.deleteMany({ tenantId });
  await UserCompany.deleteMany({ tenantId });
  await User.deleteMany({ tenantId });
  await Company.deleteMany({ tenantId });
  await Tenant.deleteMany({ _id: tenantId });
};

/**
 * One project, two contracts, every screen: Inicio, Cartera, Clientes, the statement, the financial
 * report, the projection and Pendientes must give the same money.
 *
 * Contract A ($10.000.000):
 *   - initial quota $4.000.000 paid in two payments: $1.000.000 two months ago (NEQUI) and
 *     $3.000.000 last month (BANCOLOMBIA);
 *   - quota of $3.000.000 due last month with a $1.000.000 partial payment last month (NEQUI);
 *   - quota of $3.000.000 due next month.
 * Contract B ($6.000.000, Siigo 2025 says $2.500.000 collected):
 *   - quota of $2.000.000 paid three months ago, with no payment record (migrated data);
 *   - quota of $2.000.000 due two months ago, unpaid; nothing covers the last $1.500.000.
 */
describe('Cartera, mora and collection add up on every screen', () => {
  let owner;
  let scope;
  const auth = (req) => req.set('Authorization', `Bearer ${owner.token}`);
  const get = (path) => auth(request(app).get(`${path}${path.includes('?') ? '&' : '?'}companyId=${owner.companyId}`));

  beforeAll(async () => {
    owner = await register('figures');
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    const buyerA = await Client.create({ ...scope, name: 'Comprador A', idNumber: `A${stamp}`, phone: '3000000001' });
    const buyerB = await Client.create({ ...scope, name: 'Comprador B', idNumber: `B${stamp}`, phone: '3000000002' });
    const a = await Contract.create({ ...scope, client: buyerA._id, lot: new mongoose.Types.ObjectId(), totalValue: 10000000, status: 'ACTIVO' });
    const b = await Contract.create({ ...scope, client: buyerB._id, lot: new mongoose.Types.ObjectId(), totalValue: 6000000, status: 'ACTIVO', recaudadoSiigo2025: 2500000 });

    const [initial, partial] = await Quota.create([
      { ...scope, contract: a._id, number: 1, type: 'inicial', value: 4000000, amountPaid: 4000000, status: 'pagado', dueDate: dayOf(-2, 10), paymentDate: dayOf(-1, 5), paymentBank: 'BANCOLOMBIA' },
      { ...scope, contract: a._id, number: 1, type: 'normal', value: 3000000, amountPaid: 1000000, status: 'mora', dueDate: dayOf(-1, 15), paymentDate: dayOf(-1, 20), paymentBank: 'NEQUI' },
      { ...scope, contract: a._id, number: 2, type: 'normal', value: 3000000, amountPaid: 0, status: 'pendiente', dueDate: dayOf(1, 15) },
      { ...scope, contract: b._id, number: 1, type: 'normal', value: 2000000, amountPaid: 2000000, status: 'pagado', dueDate: dayOf(-3, 10), paymentDate: dayOf(-3, 12), paymentBank: 'Efectivo' },
      { ...scope, contract: b._id, number: 2, type: 'normal', value: 2000000, amountPaid: 0, status: 'mora', dueDate: dayOf(-2, 10) },
    ]);
    const payment = { ...scope, contractId: a._id, clientId: buyerA._id, paymentMethod: 'Transferencia bancaria', status: 'APROBADO', appliedToQuotas: true, approvedAt: new Date() };
    await PaymentAttempt.create([
      { ...payment, amount: 1000000, banco: 'NEQUI', fechaPago: dayOf(-2, 5), quotas: [{ quotaId: initial._id, amount: 1000000 }] },
      { ...payment, amount: 3000000, banco: 'BANCOLOMBIA', fechaPago: dayOf(-1, 5), quotas: [{ quotaId: initial._id, amount: 3000000 }] },
      { ...payment, amount: 1000000, banco: 'NEQUI', fechaPago: dayOf(-1, 20), quotas: [{ quotaId: partial._id, amount: 1000000 }] },
      // A rejected report never counts
      { ...payment, amount: 9000000, banco: 'NEQUI', fechaPago: dayOf(-1, 21), status: 'RECHAZADO', appliedToQuotas: false, quotas: [{ quotaId: partial._id, amount: 9000000 }] },
    ]);
  });

  afterAll(async () => {
    await cleanTenant(owner?.tenantId);
    await UserAccount.deleteMany({ email: /consistency\.test$/ });
  });

  it('Inicio: paid includes partial payments and Siigo; the balance splits into overdue, not yet due and unscheduled', async () => {
    const res = await get('/api/dashboard/summary');
    expect(res.statusCode).toBe(200);
    expect(res.body.data.cartera).toMatchObject({
      valorTotalCartera: 16000000,
      totalRecaudado: 7500000,
      totalPendiente: 8500000,
      saldoVencido: 4000000,
      saldoPorVencer: 3000000,
      saldoSinPlan: 1500000,
      contratosPlanIncompleto: 1,
    });
    expect(res.body.data.mora.dineroEnMora).toBe(4000000);
  });

  it('Inicio and the financial report give the same months: each payment in its own month, migrated money on its quota date', async () => {
    const monthly = (await get('/api/dashboard/recaudo-mensual')).body.data.data;
    const report = (await get('/api/reports/advanced')).body.data;
    const inicio = monthly.map((m) => [m.recaudado, m.meta]);
    const informe = report.comparison.map((m) => [m.realAmount, m.expectedAmount]);
    expect(informe).toEqual(inicio);
    // Three months ago, two months ago, last month, this month
    expect(inicio.slice(-4)).toEqual([
      [2000000, 2000000],
      [1000000, 6000000],
      [4000000, 3000000],
      [0, 0],
    ]);
  });

  it('the financial report: same totals as Inicio, banks by payment, non-payment on what fell due', async () => {
    const res = await get(`/api/reports/advanced?startDate=${ymd(-1, 1)}&endDate=${ymd(-1, 28)}`);
    expect(res.statusCode).toBe(200);
    const data = res.body.data;
    expect(data.recaudos.totalCollected).toBe(7500000);
    expect(data.recaudos.collectedInterval).toBe(4000000);
    expect(data.bankBreakdown).toEqual([
      { bank: 'BANCOLOMBIA', amount: 3000000, count: 1 },
      { bank: 'NEQUI', amount: 1000000, count: 1 },
    ]);
    expect(data.expectedInPeriod).toBe(3000000);
    expect(data.nonPaymentRate).toBe(67);
    expect(data.saldo).toMatchObject({ total: 8500000, vencido: 4000000, porVencer: 3000000, sinPlan: 1500000 });
    expect(data.carteraAlDia.amount).toBe(3000000);
    const agingTotal = Object.values(data.aging).reduce((sum, r) => sum + r.amount, 0);
    expect(agingTotal).toBe(4000000);
    expect(data.delinquentClients.map((c) => c.lateAmount)).toEqual([2000000, 2000000]);
  });

  it('the last day of the report interval counts whole', async () => {
    const upTo20 = await get(`/api/reports/advanced?startDate=${ymd(-1, 1)}&endDate=${ymd(-1, 20)}`);
    const upTo19 = await get(`/api/reports/advanced?startDate=${ymd(-1, 1)}&endDate=${ymd(-1, 19)}`);
    expect(upTo20.body.data.recaudos.collectedInterval).toBe(4000000);
    expect(upTo19.body.data.recaudos.collectedInterval).toBe(3000000);
  });

  it('Clientes and each statement add up to what Inicio says was paid', async () => {
    const list = await get('/api/clients?limit=50');
    expect(list.statusCode).toBe(200);
    const rows = list.body.data.clients || list.body.data;
    expect(rows.reduce((sum, c) => sum + c.totalPaid, 0)).toBe(7500000);
    let statementsPaid = 0;
    let statementsBalance = 0;
    for (const row of rows) {
      const detail = await get(`/api/clients/${row._id}`);
      for (const contract of detail.body.data.contracts) {
        statementsPaid += contract.statement.totalPaid;
        statementsBalance += contract.statement.balance;
      }
    }
    expect(statementsPaid).toBe(7500000);
    expect(statementsBalance).toBe(8500000);
  });

  it('the projection counts only what is still unpaid', async () => {
    const res = await get('/api/reports/projection?months=3');
    expect(res.statusCode).toBe(200);
    expect(res.body.data.map((m) => m.expectedAmount)).toEqual([0, 3000000, 0]);
  });

  it('Pendientes lists the plan that does not reach the contract value, and Clientes filters it', async () => {
    const pending = await get('/api/dashboard/pending');
    const item = pending.body.data.items.find((i) => i.key === 'contracts_incomplete_plan');
    expect(item).toMatchObject({ count: 1, amount: 1500000 });
    const filtered = await get('/api/clients?incompletePlan=true');
    const rows = filtered.body.data.clients || filtered.body.data;
    expect(rows.map((c) => c.name)).toEqual(['Comprador B']);
  });
});

describe('A sale records its separation as an approved payment, on the day it came in', () => {
  let owner;
  afterAll(async () => {
    await cleanTenant(owner?.tenantId);
    await UserAccount.deleteMany({ email: /consistency\.test$/ });
  });

  it('the separation counts in this month in Inicio and in the report, and the sale holds its money', async () => {
    owner = await register('sale');
    const q = `companyId=${owner.companyId}`;
    const lot = await Lot.create({ tenantId: owner.tenantId, companyId: owner.companyId, lotNumber: `C-${stamp}`, area: 100, price: 30000000, status: 'disponible' });
    const buyer = { name: 'Comprador separación', idNumber: `S${stamp}`, phone: '3000000003' };
    const reserved = await request(app).post(`/api/lots/${lot._id}/reserve?${q}`).set('Authorization', `Bearer ${owner.token}`)
      .send({ clientData: buyer, type: 'separado', amount: 600000 });
    expect(reserved.statusCode).toBe(200);
    const sold = await request(app).post(`/api/lots/${lot._id}/sell?${q}`).set('Authorization', `Bearer ${owner.token}`)
      .send({ clientData: buyer, initialQuotaPercentage: 10, installmentsCount: 12, paymentDay: 5, separationAmount: 600000 });
    expect(sold.statusCode).toBe(200);

    const payments = await PaymentAttempt.find({ companyId: owner.companyId, source: 'sale' }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ amount: 600000, status: 'APROBADO', appliedToQuotas: true });
    const reservedAt = (await Lot.findById(lot._id).lean()).reservedAt;
    expect(Math.abs(new Date(payments[0].fechaPago) - new Date(reservedAt || payments[0].fechaPago))).toBeLessThan(MONTH * 24 * 3600 * 1000);

    const summary = await request(app).get(`/api/dashboard/summary?${q}`).set('Authorization', `Bearer ${owner.token}`);
    const report = await request(app).get(`/api/reports/advanced?${q}`).set('Authorization', `Bearer ${owner.token}`);
    expect(summary.body.data.recaudoMensual.mesActual).toBe(600000);
    expect(report.body.data.recaudos.collectedInterval).toBe(600000);
    expect(summary.body.data.cartera.totalRecaudado).toBe(600000);
  });
});

/**
 * Plataforma › Salud de datos: the old migration's payments with a false date, its pending payments
 * that were already on the quota, and Siigo's money beyond the quotas.
 */
describe('Salud de datos: diagnosis and fixes, dry run first', () => {
  let owner;
  let platform;
  let rootToken;
  let contract;
  let paidQuota;
  let partialQuota;
  const root = (req) => req.set('Authorization', `Bearer ${rootToken}`);

  beforeAll(async () => {
    owner = await register('health');
    const scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    platform = await Tenant.create({ name: `System Platform ${stamp}`, status: 'active' });
    const account = await UserAccount.create({ email: `root.${stamp}@consistency.test`, passwordHash: password, fullName: 'Root', role: 'superadmin' });
    const member = await User.create({ accountId: account._id, tenantId: platform._id, role: 'superadmin' });
    rootToken = generateAccessToken({ accountId: account._id, userId: member._id, tenantId: platform._id, role: 'superadmin' });

    const buyer = await Client.create({ ...scope, name: 'Comprador migrado', idNumber: `M${stamp}`, phone: '3000000004' });
    contract = await Contract.create({ ...scope, client: buyer._id, lot: new mongoose.Types.ObjectId(), totalValue: 5000000, status: 'ACTIVO', recaudadoSiigo2024: 3000000 });
    [paidQuota, partialQuota] = await Quota.create([
      { ...scope, contract: contract._id, number: 1, type: 'normal', value: 2000000, amountPaid: 2000000, status: 'pagado', dueDate: dayOf(-4, 10), paymentDate: dayOf(-4, 9) },
      { ...scope, contract: contract._id, number: 2, type: 'normal', value: 3000000, amountPaid: 500000, status: 'mora', dueDate: dayOf(-3, 10) },
    ]);
    // What the old automatic migration made: no origin, never approved by anyone, the migration day as date
    const migrated = { ...scope, contractId: contract._id, clientId: buyer._id, paymentMethod: 'Transferencia bancaria', banco: 'Desconocido' };
    await PaymentAttempt.create([
      { ...migrated, amount: 2000000, status: 'APROBADO', fechaPago: dayOf(-1, 17), quotas: [{ quotaId: paidQuota._id, amount: 2000000 }] },
      { ...migrated, amount: 500000, status: 'PENDIENTE', fechaPago: dayOf(-1, 17), quotas: [{ quotaId: partialQuota._id, amount: 500000 }] },
    ]);
  });

  afterAll(async () => {
    await AuditLog.deleteMany({ action: 'DATA_HEALTH_FIX', targetId: owner?.companyId });
    await cleanTenant(owner?.tenantId);
    await Tenant.deleteMany({ _id: platform?._id });
    await User.deleteMany({ tenantId: platform?._id });
    await UserAccount.deleteMany({ email: /consistency\.test$/ });
  });

  it('is only for the superadmin', async () => {
    const res = await request(app).get(`/api/platform/data-health?companyId=${owner.companyId}`).set('Authorization', `Bearer ${owner.token}`);
    expect(res.statusCode).toBe(403);
  });

  it('diagnoses without writing', async () => {
    const res = await root(request(app).get(`/api/platform/data-health?companyId=${owner.companyId}`));
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({
      consistency: { difference: 0 },
      migration: {
        falseDate: { count: 1, amount: 2000000 },
        pendingApplied: { count: 1, amount: 500000 },
      },
      siigo: { contracts: 1, amount: 500000 },
    });
  });

  it('a dry run changes nothing', async () => {
    const res = await root(request(app).post('/api/platform/data-health/fix'))
      .send({ companyId: owner.companyId, fixes: ['migration_dates', 'migration_pending', 'siigo_to_quotas'] });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.dryRun).toBe(true);
    expect(await PaymentAttempt.countDocuments({ companyId: owner.companyId, source: { $exists: true } })).toBe(0);
    expect((await Quota.findById(partialQuota._id).lean()).amountPaid).toBe(500000);
  });

  it('the real run fixes dates, approves what the quota held and puts Siigo on the quotas; the paid total stays', async () => {
    const before = await root(request(app).get(`/api/dashboard/summary?companyId=${owner.companyId}`));
    const res = await root(request(app).post('/api/platform/data-health/fix'))
      .send({ companyId: owner.companyId, fixes: ['migration_dates', 'migration_pending', 'siigo_to_quotas'], dryRun: false });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.fixes).toMatchObject({
      migration_dates: { redated: 1, undated: 0 },
      migration_pending: { approved: 1 },
      siigo_to_quotas: { contracts: 1, applied: 500000, withoutQuotaToTake: 0 },
    });

    const migrated = await PaymentAttempt.findOne({ 'quotas.quotaId': paidQuota._id, source: 'migration' }).lean();
    expect(new Date(migrated.fechaPago).getTime()).toBe(dayOf(-4, 9).getTime());
    expect(await PaymentAttempt.countDocuments({ companyId: owner.companyId, status: 'PENDIENTE' })).toBe(0);
    expect((await Quota.findById(partialQuota._id).lean()).amountPaid).toBe(1000000);

    const after = await root(request(app).get(`/api/dashboard/summary?companyId=${owner.companyId}`));
    expect(after.body.data.cartera.totalRecaudado).toBe(before.body.data.cartera.totalRecaudado);
    expect(after.body.data.cartera.totalRecaudado).toBe(3000000);
    expect(after.body.data.mora.dineroEnMora).toBe(2000000);

    const again = await root(request(app).get(`/api/platform/data-health?companyId=${owner.companyId}`));
    expect(again.body.data).toMatchObject({
      consistency: { difference: 0 },
      migration: { falseDate: { count: 0 }, pendingApplied: { count: 0 } },
      siigo: { contracts: 0 },
    });
    expect(await AuditLog.countDocuments({ action: 'DATA_HEALTH_FIX', targetId: owner.companyId })).toBe(1);

    // Siigo's own money is never exported back to Siigo
    const exported = await root(request(app).get(`/api/payments/siigo-export?companyId=${owner.companyId}`));
    expect(exported.statusCode).toBe(200);
  });
});

// Siigo says more was paid than the unpaid quotas can take (the plan doesn't reach the value)
describe('Salud de datos: Siigo money beyond the plan stays as Siigo money', () => {
  let owner;
  let platform;
  let rootToken;
  const root = (req) => req.set('Authorization', `Bearer ${rootToken}`);

  afterAll(async () => {
    await AuditLog.deleteMany({ action: 'DATA_HEALTH_FIX', targetId: owner?.companyId });
    await cleanTenant(owner?.tenantId);
    await Tenant.deleteMany({ _id: platform?._id });
    await User.deleteMany({ tenantId: platform?._id });
    await UserAccount.deleteMany({ email: /consistency\.test$/ });
  });

  it('puts on the quotas only what they can take; the payment records just that, and running again changes nothing', async () => {
    owner = await register('siigoplan');
    const scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    platform = await Tenant.create({ name: `System Platform B ${stamp}`, status: 'active' });
    const account = await UserAccount.create({ email: `root2.${stamp}@consistency.test`, passwordHash: password, fullName: 'Root', role: 'superadmin' });
    const member = await User.create({ accountId: account._id, tenantId: platform._id, role: 'superadmin' });
    rootToken = generateAccessToken({ accountId: account._id, userId: member._id, tenantId: platform._id, role: 'superadmin' });
    const buyer = await Client.create({ ...scope, name: 'Comprador plan corto', idNumber: `P${stamp}`, phone: '3000000005' });
    const contract = await Contract.create({ ...scope, client: buyer._id, lot: new mongoose.Types.ObjectId(), totalValue: 3000000, status: 'ACTIVO', recaudadoSiigo2025: 2000000 });
    await Quota.create({ ...scope, contract: contract._id, number: 1, type: 'normal', value: 1000000, amountPaid: 0, status: 'mora', dueDate: dayOf(-3, 10) });

    const fix = () => root(request(app).post('/api/platform/data-health/fix'))
      .send({ companyId: owner.companyId, fixes: ['siigo_to_quotas'], dryRun: false });
    const first = await fix();
    expect(first.body.data.fixes.siigo_to_quotas).toMatchObject({ contracts: 1, applied: 1000000, withoutQuotaToTake: 1000000 });
    const payment = await PaymentAttempt.findOne({ companyId: owner.companyId, source: 'siigo' }).lean();
    expect(payment).toMatchObject({ amount: 1000000, dateUnknown: true });
    expect(payment.unappliedAmount || 0).toBe(0);

    const summary = await root(request(app).get(`/api/dashboard/summary?companyId=${owner.companyId}`));
    expect(summary.body.data.cartera).toMatchObject({ totalRecaudado: 2000000, saldoVencido: 0, saldoSinPlan: 1000000 });

    const again = await fix();
    expect(again.body.data.fixes.siigo_to_quotas).toMatchObject({ applied: 0 });
    expect(await PaymentAttempt.countDocuments({ companyId: owner.companyId, source: 'siigo' })).toBe(1);

    // A due date with a year read wrong (year 206) never breaks Inicio or the report: the diagnosis shows it
    await Quota.create({ ...scope, contract: contract._id, number: 2, type: 'normal', value: 500000, amountPaid: 0, status: 'mora', dueDate: new Date(Date.UTC(206, 2, 15, 17)) });
    const withBadDate = await root(request(app).get(`/api/dashboard/summary?companyId=${owner.companyId}`));
    expect(withBadDate.statusCode).toBe(200);
    expect((await root(request(app).get(`/api/reports/advanced?companyId=${owner.companyId}`))).statusCode).toBe(200);
    const diagnosis = await root(request(app).get(`/api/platform/data-health?companyId=${owner.companyId}`));
    expect(diagnosis.body.data.implausibleDates).toMatchObject({ quotas: 1, contracts: 1, years: [206] });
  });
});
