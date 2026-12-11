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
const { importTerminatedContract } = await import('../src/services/contractTermination.service.js');
const { loadStatement, getCompanyOverdueStats } = await import('../src/services/statementSummary.service.js');
const { loadClientSummaries } = await import('../src/services/campaignAudience.service.js');
const { planQuotaReminders } = await import('../src/services/automaticNotices.service.js');
const { overdueByContract } = await import('../src/services/arrears.service.js');
const { PERMISSIONS: P, hasPermission } = await import('../src/config/permissions.js');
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
import ScheduledNotice from '../src/models/ScheduledNotice.js';

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@termination.test`;
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);
const isoDay = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Tenant termination ${name} ${stamp}`, companyName: `Company termination ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role) => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${role}`, email: email(role), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(role), password });
  const user = await User.findOne({ tenantId: owner.tenantId, role }).sort({ createdAt: -1 });
  return { token: login.body.data.accessToken, userId: String(user._id) };
};

describe('CONTRATOS_TERMINATE permission', () => {
  it('admins and gerente only, never sellers or cartera', () => {
    const allowed = ['superadmin', 'tenant_admin', 'company_admin', 'administrador', 'gerente'];
    const denied = ['jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable', 'ejecutivo_comercial', 'vendedor', 'agent', 'cliente'];
    allowed.forEach((role) => expect(hasPermission(role, P.CONTRATOS_TERMINATE)).toBe(true));
    denied.forEach((role) => expect(hasPermission(role, P.CONTRATOS_TERMINATE)).toBe(false));
  });
});

describe('Contract termination (desistimiento)', () => {
  let a;
  let b;
  let gerente;
  let jefe;
  let vendedor;
  let client;
  let counter = 0;

  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const scope = () => ({ tenantId: a.tenantId, companyId: a.companyId });

  /** A sold lot with its contract: initial paid, ordinary 1 overdue with a partial payment, 2 and 3 pending. */
  const soldContract = async ({ status = 'ACTIVO', sellerId } = {}) => {
    counter += 1;
    const lot = await Lot.create({
      ...scope(), lotNumber: `T${stamp}-${counter}`, manzana: 'M1', area: 100, price: 10000000, status: 'vendido', sellerId,
    });
    const contract = await Contract.create({
      ...scope(), client: client._id, lot: lot._id, totalValue: 6000000, contractDate: daysFromNow(-90), status, sellerId,
      legalStatus: 'firmado',
    });
    const quotas = await Quota.insertMany([
      { ...scope(), contract: contract._id, type: 'inicial', number: 1, value: 3000000, amountPaid: 3000000, status: 'pagado', dueDate: daysFromNow(-60), receiptNumber: 10 },
      { ...scope(), contract: contract._id, type: 'normal', number: 1, value: 1000000, amountPaid: 400000, status: 'mora', dueDate: daysFromNow(-20), receiptNumber: 11 },
      { ...scope(), contract: contract._id, type: 'normal', number: 2, value: 1000000, status: 'pendiente', dueDate: daysFromNow(2) },
      { ...scope(), contract: contract._id, type: 'normal', number: 3, value: 1000000, status: 'pendiente', dueDate: daysFromNow(40) },
    ]);
    const payment = await PaymentAttempt.create({
      ...scope(), contractId: contract._id, clientId: client._id, amount: 3400000, banco: 'Bancolombia', paymentMethod: 'Transferencia',
      fechaPago: daysFromNow(-25), status: 'APROBADO', appliedToQuotas: true, receiptNumber: 10,
      quotas: [{ quotaId: quotas[0]._id, amount: 3000000 }, { quotaId: quotas[1]._id, amount: 400000 }],
    });
    return { lot, contract, quotas, payment };
  };

  const terminate = (contractId, body = {}, token = a.token) => request(app)
    .post(`/api/contracts/${contractId}/terminate?companyId=${a.companyId}`)
    .set(auth(token))
    .send({
      type: 'desistimiento', date: isoDay(new Date()), reason: 'El comprador desiste por motivos personales',
      refundAmount: 2400000, retainedAmount: 1000000, observations: 'Acta firmada', ...body,
    });

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    gerente = await createMember(a, 'gerente');
    jefe = await createMember(a, 'jefe_cartera');
    vendedor = await createMember(a, 'vendedor');
    client = await Client.create({ ...scope(), name: 'Comprador Prueba', idNumber: `TR${stamp}`, phone: '3001234567' });
  });

  afterAll(async () => {
    const tenantIds = [a?.tenantId, b?.tenantId].filter(Boolean);
    await ScheduledNotice.deleteMany({ tenantId: { $in: tenantIds } });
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
    await UserAccount.deleteMany({ email: /termination\.test$/ });
  });

  describe('who can terminate', () => {
    it('a seller or cartera gets 403', async () => {
      const { contract } = await soldContract();
      expect((await terminate(contract._id, {}, vendedor.token)).statusCode).toBe(403);
      expect((await terminate(contract._id, {}, jefe.token)).statusCode).toBe(403);
      expect((await Contract.findById(contract._id)).status).toBe('ACTIVO');
    });

    it('another tenant does not find the contract', async () => {
      const { contract } = await soldContract();
      const res = await request(app).post(`/api/contracts/${contract._id}/terminate?companyId=${b.companyId}`)
        .set(auth(b.token)).send({ type: 'desistimiento', date: isoDay(new Date()), reason: 'x' });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('validation', () => {
    it('requires a reason, a known type, a valid date and amounts not below 0', async () => {
      const { contract } = await soldContract();
      const noReason = await terminate(contract._id, { reason: '  ' });
      expect(noReason.statusCode).toBe(400);
      expect(noReason.body.message).toMatch(/motivo/i);
      expect((await terminate(contract._id, { type: 'otro' })).statusCode).toBe(400);
      expect((await terminate(contract._id, { date: 'mañana' })).statusCode).toBe(400);
      const negative = await terminate(contract._id, { refundAmount: -1 });
      expect(negative.statusCode).toBe(400);
      expect(negative.body.message).toMatch(/devolver/i);
      expect((await terminate(contract._id, { retainedAmount: 'abc' })).statusCode).toBe(400);
      expect((await Contract.findById(contract._id)).status).toBe('ACTIVO');
    });

    it('rejects a date in the future or before the contract', async () => {
      const { contract } = await soldContract();
      const future = await terminate(contract._id, { date: isoDay(daysFromNow(5)) });
      expect(future.statusCode).toBe(400);
      expect(future.body.message).toMatch(/futura/i);
      const before = await terminate(contract._id, { date: isoDay(daysFromNow(-200)) });
      expect(before.statusCode).toBe(400);
      expect(before.body.message).toMatch(/fecha del contrato/i);
    });
  });

  describe('terminating a sold contract', () => {
    let sale;
    let res;

    beforeAll(async () => {
      sale = await soldContract({ sellerId: gerente.userId });
      await ScheduledNotice.create({
        ...scope(), clientId: client._id, contractId: sale.contract._id, quotaId: sale.quotas[2]._id,
        notice: 'cuota_por_vencer', key: `cuota_por_vencer:${sale.quotas[2]._id}:${stamp}`, collection: true,
      });
      res = await request(app).post(`/api/contracts/${sale.contract._id}/terminate?companyId=${a.companyId}`)
        .set(auth(gerente.token))
        .field('type', 'mutuo_acuerdo')
        .field('date', isoDay(new Date()))
        .field('reason', 'Mutuo acuerdo entre las partes')
        .field('refundAmount', '2400000')
        .field('retainedAmount', '1000000')
        .field('observations', 'Se devuelve por transferencia')
        .attach('document', Buffer.from('%PDF-1.4 test'), { filename: 'acta.pdf', contentType: 'application/pdf' });
    });

    it('answers with the terminated contract', () => {
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.contract.status).toBe('TERMINADO');
      expect(res.body.data.cancelledQuotas).toBe(3);
    });

    it('stores the termination and its amendment', async () => {
      const contract = await Contract.findById(sale.contract._id);
      expect(contract.status).toBe('TERMINADO');
      expect(contract.lot.toString()).toBe(sale.lot._id.toString());
      expect(contract.termination).toMatchObject({
        type: 'mutuo_acuerdo', reason: 'Mutuo acuerdo entre las partes', refundAmount: 2400000, retainedAmount: 1000000,
        paidAmount: 3400000, observations: 'Se devuelve por transferencia', documentUrl: 'https://files.test/contracts/test.pdf',
        previousStatus: 'ACTIVO', previousLotStatus: 'vendido', cancelledQuotas: 3, cancelledAmount: 2600000,
      });
      expect(contract.termination.recordedByRole).toBe('gerente');
      const entry = contract.planHistory.at(-1);
      expect(entry.kind).toBe('termination');
      expect(entry.reason).toBe('Mutuo acuerdo entre las partes');
      expect(entry.documentUrl).toBe('https://files.test/contracts/test.pdf');
    });

    it('cancels the unpaid quotas and keeps the paid ones and the payments', async () => {
      const quotas = await Quota.find({ contract: sale.contract._id }).sort({ type: 1, number: 1 });
      const byKey = Object.fromEntries(quotas.map((q) => [`${q.type}${q.number}`, q]));
      expect(byKey.inicial1.status).toBe('pagado');
      expect(byKey.normal1.status).toBe('anulada');
      expect(byKey.normal1.amountPaid).toBe(400000);
      expect(byKey.normal1.receiptNumber).toBe(11);
      expect(byKey.normal2.status).toBe('anulada');
      expect(byKey.normal3.status).toBe('anulada');
      const payment = await PaymentAttempt.findById(sale.payment._id);
      expect(payment.status).toBe('APROBADO');
      expect(payment.amount).toBe(3400000);
      expect(payment.quotas).toHaveLength(2);
    });

    it('frees the lot', async () => {
      const lot = await Lot.findById(sale.lot._id);
      expect(lot.status).toBe('disponible');
      expect(lot.sellerId).toBeUndefined();
    });

    it('records it in the audit log', async () => {
      const log = await AuditLog.findOne({ tenantId: a.tenantId, action: 'TERMINATE_CONTRACT', targetId: String(sale.contract._id) });
      expect(log).toBeTruthy();
      expect(log.module).toBe('CONTRACTS');
      expect(log.role).toBe('gerente');
      expect(log.details).toMatchObject({ type: 'mutuo_acuerdo', lotId: String(sale.lot._id), cancelledQuotas: 3 });
    });

    it('skips the notices already queued for the contract', async () => {
      const notice = await ScheduledNotice.findOne({ contractId: sale.contract._id });
      expect(notice.status).toBe('skipped');
      expect(notice.skipReason).toBe('contract_terminated');
    });

    it('cannot be terminated twice', async () => {
      const again = await terminate(sale.contract._id);
      expect(again.statusCode).toBe(409);
      expect(again.body.message).toMatch(/ya está terminado/i);
    });

    it('leaves no balance, overdue or next quota in the statement', async () => {
      const { summary } = await loadStatement({ _id: sale.contract._id, ...scope() });
      expect(summary.status).toBe('terminado');
      expect(summary.balance).toBe(0);
      expect(summary.totalPaid).toBe(3400000);
      expect(summary.overdueCount).toBe(0);
      expect(summary.overdueAmount).toBe(0);
      expect(summary.nextQuota).toBeNull();
      expect(summary.termination).toMatchObject({ type: 'mutuo_acuerdo', refundAmount: 2400000 });
      const states = summary.quotas.map((q) => q.state);
      expect(states).toEqual(['pagada', 'anulada', 'anulada', 'anulada']);
      expect(summary.quotas[1].stateLabel).toBe('ANULADA');
      expect(summary.quotas[1].pending).toBe(0);
    });

    it('drops out of overdue figures, arrears and campaign audiences', async () => {
      // Its quota 1 was overdue with $600.000 pending: none of it counts now
      const overdue = await overdueByContract({ contract: { $in: [new mongoose.Types.ObjectId(String(sale.contract._id))] } });
      expect(overdue.contracts).toBe(0);
      expect(overdue.amount).toBe(0);
      const stats = await getCompanyOverdueStats(a.tenantId, a.companyId);
      const activeOverdue = await Quota.countDocuments({ ...scope(), status: { $in: ['pendiente', 'mora'] }, dueDate: { $lt: new Date() } });
      expect(stats.overdueQuotas).toBe(activeOverdue);
      const summaries = await loadClientSummaries({ ...scope(), clientIds: [String(client._id)] });
      expect(summaries.every((s) => String(s.contract._id) !== String(sale.contract._id))).toBe(true);
    });

    it('plans no reminders for it', async () => {
      await Company.updateOne({ _id: a.companyId }, {
        'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'token', 'integrations.whatsappPhoneId': `tphone${stamp}`,
        reminders: { enabled: true, daysBefore: 3 },
      });
      // Other contracts of the tenant are terminated first, so this one alone would be reminded
      await Quota.updateMany({ ...scope(), contract: { $ne: sale.contract._id }, status: { $ne: 'pagado' } }, { $set: { status: 'anulada' } });
      const company = await Company.findById(a.companyId);
      expect(await planQuotaReminders(company)).toBe(0);
      expect(await ScheduledNotice.countDocuments({ contractId: sale.contract._id, notice: 'cuota_por_vencer', status: 'queued' })).toBe(0);
    });

    it('no longer takes manual payments on its quotas', async () => {
      const quota = await Quota.findOne({ contract: sale.contract._id, type: 'normal', number: 2 });
      const pay = await request(app).post(`/api/payments/manual?companyId=${a.companyId}`).set(auth(a.token))
        .send({ quotaId: String(quota._id), amount: 1000000, paymentMethod: 'Efectivo', paymentDate: isoDay(new Date()), requestId: `term-${stamp}` });
      expect(pay.statusCode).toBe(400);
      expect(pay.body.message).toMatch(/terminado/i);
    });

    it('refuses plan and legal changes on it', async () => {
      const otrosi = await request(app).post(`/api/contracts/${sale.contract._id}/otrosi?companyId=${a.companyId}`).set(auth(a.token))
        .send({ reason: 'x', approvedByName: 'y', approvedAt: isoDay(new Date()), paymentDay: 5 });
      expect(otrosi.statusCode).toBe(400);
      expect(otrosi.body.message).toMatch(/terminado/i);
    });

    it('shows its history on the lot and in the list of terminated contracts', async () => {
      const lot = await request(app).get(`/api/lots/${sale.lot._id}?companyId=${a.companyId}`).set(auth(a.token));
      expect(lot.statusCode).toBe(200);
      expect(lot.body.data.status).toBe('disponible');
      expect(lot.body.data.terminatedContracts).toHaveLength(1);
      expect(lot.body.data.terminatedContracts[0]).toMatchObject({ _id: String(sale.contract._id), clientName: 'Comprador Prueba' });
      expect(lot.body.data.terminatedContracts[0].termination.type).toBe('mutuo_acuerdo');

      const lots = await request(app).get(`/api/lots?companyId=${a.companyId}&terminated=true&limit=100`).set(auth(a.token));
      expect(lots.statusCode).toBe(200);
      expect(lots.body.data.lots.map((l) => String(l._id))).toContain(String(sale.lot._id));
      expect(lots.body.data.lots.every((l) => l.terminatedCount >= 1)).toBe(true);

      const list = await request(app).get(`/api/contracts/terminated?companyId=${a.companyId}`).set(auth(a.token));
      expect(list.statusCode).toBe(200);
      const row = list.body.data.find((c) => c._id === String(sale.contract._id));
      expect(row).toMatchObject({ clientName: 'Comprador Prueba', totalValue: 6000000 });
      expect(row.termination.type).toBe('mutuo_acuerdo');
      expect(row.lotLabel).toBeTruthy();

      const byType = await request(app).get(`/api/contracts/terminated?companyId=${a.companyId}&type=desistimiento`).set(auth(a.token));
      expect(byType.body.data.find((c) => c._id === String(sale.contract._id))).toBeUndefined();

      // A seller without sales does not see other people's terminated contracts
      const seller = await request(app).get(`/api/contracts/terminated?companyId=${a.companyId}`).set(auth(vendedor.token));
      expect(seller.statusCode).toBe(200);
      expect(seller.body.data).toHaveLength(0);
    });

    it('can be sold again: the sale detail shows the new contract, not the terminated one', async () => {
      const resale = await Contract.create({ ...scope(), client: client._id, lot: sale.lot._id, totalValue: 7000000, status: 'ACTIVO', contractDate: new Date() });
      await Lot.updateOne({ _id: sale.lot._id }, { status: 'vendido' });
      const detail = await request(app).get(`/api/lots/${sale.lot._id}/sale-detail?companyId=${a.companyId}`).set(auth(a.token));
      expect(detail.statusCode).toBe(200);
      expect(String(detail.body.data.contract._id)).toBe(String(resale._id));
    });
  });

  describe('contracts that cannot be terminated', () => {
    it('a contract that is not sold or signed', async () => {
      const { contract } = await soldContract({ status: 'SEPARADO' });
      const res = await terminate(contract._id);
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(/vendido o firmado/i);
    });

    it('an imported FIRMADO contract can', async () => {
      const { contract } = await soldContract({ status: 'FIRMADO' });
      const res = await terminate(contract._id);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.contract.termination.previousStatus).toBe('FIRMADO');
    });

    it('a contract with payments reported and not reviewed', async () => {
      const { contract, quotas } = await soldContract();
      await PaymentAttempt.create({
        ...scope(), contractId: contract._id, clientId: client._id, amount: 100000, banco: 'Nequi', paymentMethod: 'Transferencia',
        fechaPago: new Date(), status: 'PENDIENTE', appliedToQuotas: false, quotas: [{ quotaId: quotas[2]._id, amount: 100000 }],
      });
      const res = await terminate(contract._id);
      expect(res.statusCode).toBe(409);
      expect(res.body.message).toMatch(/pagos reportados/i);
      expect((await Contract.findById(contract._id)).status).toBe('ACTIVO');
      expect(await Quota.countDocuments({ contract: contract._id, status: 'anulada' })).toBe(0);
    });
  });

  describe('historical import (DESISTIMIENTOS sheet)', () => {
    it('creates a contract already terminated without touching the lot', async () => {
      counter += 1;
      const lot = await Lot.create({ ...scope(), lotNumber: `H${stamp}`, manzana: 'M2', area: 90, price: 9000000, status: 'vendido' });
      const contract = await importTerminatedContract({
        ...scope(),
        lotId: lot._id,
        clientId: client._id,
        contract: { totalValue: 9000000, contractDate: '2024-03-01', negotiation: 'Contado', observations: 'TIPO DE VENTA: directa' },
        termination: { type: 'desistimiento', date: '2025-01-15', reason: 'Desistimiento registrado en la matriz', refundAmount: 500000, retainedAmount: 0 },
        quotas: [
          { type: 'inicial', number: 1, value: 2000000, amountPaid: 2000000, dueDate: '2024-03-15' },
          { type: 'normal', number: 1, value: 1000000, amountPaid: 0, dueDate: '2024-04-15' },
        ],
      });
      expect(contract.status).toBe('TERMINADO');
      expect(contract.termination).toMatchObject({
        type: 'desistimiento', reason: 'Desistimiento registrado en la matriz', refundAmount: 500000, retainedAmount: 0,
        paidAmount: 2000000, historical: true, previousLotStatus: 'vendido', cancelledQuotas: 1,
      });
      expect(contract.planHistory.at(-1).kind).toBe('termination');
      expect((await Lot.findById(lot._id)).status).toBe('vendido');
      const quotas = await Quota.find({ contract: contract._id }).sort({ type: 1, number: 1 });
      expect(quotas.map((q) => q.status)).toEqual(['pagado', 'anulada']);
    });

    it('validates its data and the lot scope', async () => {
      const lot = await Lot.create({ ...scope(), lotNumber: `H2${stamp}`, manzana: 'M2', area: 90, price: 9000000, status: 'disponible' });
      await expect(importTerminatedContract({
        ...scope(), lotId: lot._id, clientId: client._id, contract: { totalValue: 1 }, termination: { type: 'desistimiento', date: '2025-01-15' },
      })).rejects.toThrow(/motivo/i);
      await expect(importTerminatedContract({
        tenantId: b.tenantId, companyId: b.companyId, lotId: lot._id, clientId: client._id, contract: { totalValue: 1 },
        termination: { type: 'desistimiento', date: '2025-01-15', reason: 'x' },
      })).rejects.toThrow(/lote no encontrado/i);
      expect(await Contract.countDocuments({ lot: lot._id })).toBe(0);
    });
  });
});
