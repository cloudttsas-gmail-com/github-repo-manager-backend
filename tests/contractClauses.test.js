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
const { importTerminatedContract } = await import('../src/services/contractTermination.service.js');
const { evaluateRefundAlerts, addMonths, refundStatus } = await import('../src/services/contractRefund.service.js');
const { resolveContractClauses, terminationProposal } = await import('../src/services/contractClauses.service.js');
const { loadStatement } = await import('../src/services/statementSummary.service.js');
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

jest.setTimeout(30000);

const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@clauses.test`;
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);
const isoDay = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const auth = (token) => ({ Authorization: `Bearer ${token}` });
// Marbella's clauses, entered as the project's settings (never hardcoded in the API)
const MARBELLA = { withdrawalPenaltyPercent: 20, penaltyClausePercent: 20, refundTermMonths: 24, refundAlertDaysBefore: 30, lotTransferFeePercent: 6 };

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Tenant clauses ${name} ${stamp}`, companyName: `Company clauses ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role, key = role) => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set(auth(owner.token))
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${key}`, email: email(key), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(key), password });
  const account = await UserAccount.findOne({ email: email(key) });
  const user = await User.findOne({ tenantId: owner.tenantId, accountId: account._id });
  return { token: login.body.data.accessToken, userId: String(user._id) };
};

describe('Contract clauses per project', () => {
  let a;
  let b;
  let gerente;
  let jefe;
  let contador;
  let vendedor;
  let client;
  let counter = 0;
  const scope = () => ({ tenantId: a.tenantId, companyId: a.companyId });
  const setClauses = (values) => Company.updateOne({ _id: a.companyId }, values ? { contractClauses: values } : { $unset: { contractClauses: 1 } });

  const freeLot = async (extra = {}) => {
    counter += 1;
    return Lot.create({ ...scope(), lotNumber: `C${stamp}-${counter}`, manzana: 'M2', area: 100, price: 12000000, status: 'disponible', ...extra });
  };

  /** Contract of 10.000.000: initial 3.000.000 paid, ordinary 1 with 500.000 paid, 2 to 4 pending (1.750.000 each). Paid: 3.500.000. */
  const soldContract = async ({ sellerId, legalFollowUp } = {}) => {
    const lot = await freeLot({ status: 'vendido', sellerId });
    const contract = await Contract.create({
      ...scope(), client: client._id, lot: lot._id, totalValue: 10000000, contractDate: daysFromNow(-120), status: 'ACTIVO', sellerId,
      ...(legalFollowUp ? { legalFollowUp } : {}),
    });
    const quotas = await Quota.insertMany([
      { ...scope(), contract: contract._id, type: 'inicial', number: 1, value: 3000000, amountPaid: 3000000, status: 'pagado', dueDate: daysFromNow(-90), receiptNumber: 21 },
      { ...scope(), contract: contract._id, type: 'normal', number: 1, value: 1750000, amountPaid: 500000, status: 'mora', dueDate: daysFromNow(-30) },
      { ...scope(), contract: contract._id, type: 'normal', number: 2, value: 1750000, status: 'pendiente', dueDate: daysFromNow(5) },
      { ...scope(), contract: contract._id, type: 'normal', number: 3, value: 1750000, status: 'pendiente', dueDate: daysFromNow(35) },
      { ...scope(), contract: contract._id, type: 'normal', number: 4, value: 1750000, status: 'pendiente', dueDate: daysFromNow(65) },
    ]);
    const payment = await PaymentAttempt.create({
      ...scope(), contractId: contract._id, clientId: client._id, amount: 3500000, banco: 'Bancolombia', paymentMethod: 'Transferencia',
      fechaPago: daysFromNow(-30), status: 'APROBADO', appliedToQuotas: true, receiptNumber: 21,
      quotas: [{ quotaId: quotas[0]._id, amount: 3000000 }, { quotaId: quotas[1]._id, amount: 500000 }],
    });
    return { lot, contract, quotas, payment };
  };

  const terminate = (contractId, body = {}, token = a.token) => request(app)
    .post(`/api/contracts/${contractId}/terminate?companyId=${a.companyId}`)
    .set(auth(token))
    .send({ type: 'desistimiento', date: isoDay(new Date()), reason: 'El comprador desiste', ...body });
  const transfer = (contractId, body = {}, token = a.token) => request(app)
    .post(`/api/contracts/${contractId}/transfer-lot?companyId=${a.companyId}`)
    .set(auth(token))
    .send({ reason: 'El comprador prefiere un lote esquinero', ...body });
  const payRefund = (contractId, body = {}, token = a.token) => request(app)
    .post(`/api/contracts/${contractId}/refund-payments?companyId=${a.companyId}`)
    .set(auth(token))
    .send({ date: isoDay(new Date()), method: 'transferencia', ...body });
  const reload = (id) => Contract.findById(id).lean();

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    gerente = await createMember(a, 'gerente');
    jefe = await createMember(a, 'jefe_cartera');
    contador = await createMember(a, 'contador');
    vendedor = await createMember(a, 'vendedor');
    client = await Client.create({ ...scope(), name: 'Comprador Cláusulas', idNumber: `CL${stamp}`, phone: '3001234567' });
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
    await UserAccount.deleteMany({ email: /clauses\.test$/ });
  });

  beforeEach(() => setClauses(null));

  describe('settings', () => {
    it('nothing applies by default: 0 %, no refund term, alert 30 days before', async () => {
      const resolved = resolveContractClauses({});
      expect(resolved).toMatchObject({ withdrawalPenaltyPercent: 0, penaltyClausePercent: 0, refundTermMonths: null, refundAlertDaysBefore: 30, lotTransferFeePercent: 0 });
      expect(Object.values(resolved.set).every((v) => v === false)).toBe(true);
      const res = await request(app).get(`/api/contract-clauses/settings?companyId=${a.companyId}`).set(auth(a.token));
      expect(res.statusCode).toBe(200);
      expect(res.body.data.clauses).toEqual({ withdrawalPenaltyPercent: null, penaltyClausePercent: null, refundTermMonths: null, refundAlertDaysBefore: null, lotTransferFeePercent: null });
    });

    it('project configuration (CONFIG_TENANT, gerente included) edits them; others get 403; bad values are refused', async () => {
      const put = (body, token = a.token) => request(app).put(`/api/contract-clauses/settings?companyId=${a.companyId}`).set(auth(token)).send(body);
      expect((await request(app).get(`/api/contract-clauses/settings?companyId=${a.companyId}`).set(auth(jefe.token))).statusCode).toBe(403);
      expect((await put(MARBELLA, vendedor.token)).statusCode).toBe(403);
      expect((await put({ withdrawalPenaltyPercent: 101 })).statusCode).toBe(400);
      expect((await put({ refundTermMonths: 2.5 })).statusCode).toBe(400);
      expect((await put({ lotTransferFeePercent: 'x' })).statusCode).toBe(400);

      const ok = await put(MARBELLA, gerente.token);
      expect(ok.statusCode).toBe(200);
      expect(ok.body.data.clauses).toEqual(MARBELLA);
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'UPDATE_CONTRACT_CLAUSES' })).toBe(1);
      // Empty = «no aplica»
      const cleared = await put({ lotTransferFeePercent: '' });
      expect(cleared.body.data.clauses.lotTransferFeePercent).toBeNull();
      expect(cleared.body.data.clauses.withdrawalPenaltyPercent).toBe(20);
    });
  });

  describe('termination with the project clauses', () => {
    it('without clauses the amounts are as typed (no reason needed), as before', async () => {
      const { contract } = await soldContract();
      const res = await terminate(contract._id, { refundAmount: 1000000, retainedAmount: 2500000 });
      expect(res.statusCode).toBe(200);
      const saved = await reload(contract._id);
      expect(saved.termination).toMatchObject({ refundAmount: 1000000, retainedAmount: 2500000 });
      expect(saved.termination.proposedRetainedAmount).toBeUndefined();
    });

    it('desistimiento: retained = 20 % of the contract value, never more than paid; refund = paid − retained', async () => {
      await setClauses(MARBELLA);
      const preview = await soldContract();
      const clauses = await request(app).get(`/api/contracts/${preview.contract._id}/clauses?companyId=${a.companyId}`).set(auth(a.token));
      expect(clauses.statusCode).toBe(200);
      expect(clauses.body.data.termination.desistimiento).toMatchObject({ percent: 20, retainedAmount: 2000000, refundAmount: 1500000, applies: true });
      expect(clauses.body.data.termination.mutuo_acuerdo).toMatchObject({ retainedAmount: 0, refundAmount: 3500000 });
      expect(clauses.body.data.transfer).toMatchObject({ percent: 6, fee: 600000 });
      expect((await request(app).get(`/api/contracts/${preview.contract._id}/clauses?companyId=${a.companyId}`).set(auth(jefe.token))).statusCode).toBe(403);

      // Without amounts the proposal is taken
      const res = await terminate(preview.contract._id);
      expect(res.statusCode).toBe(200);
      const saved = await reload(preview.contract._id);
      expect(saved.termination).toMatchObject({
        retainedAmount: 2000000, refundAmount: 1500000, proposedRetainedAmount: 2000000, proposedRefundAmount: 1500000,
        retentionPercent: 20, retentionBase: 10000000, paidAmount: 3500000,
      });
      expect(saved.termination.adjustmentReason).toBeUndefined();

      // Paid less than the penalty: everything is kept, nothing returned
      expect(terminationProposal({ type: 'incumplimiento', contract: { totalValue: 10000000 }, paidAmount: 1200000, clauses: resolveContractClauses({ contractClauses: MARBELLA }) }))
        .toMatchObject({ retainedAmount: 1200000, refundAmount: 0 });
    });

    it('other amounts need a reason; proposed and final are both kept', async () => {
      await setClauses(MARBELLA);
      const { contract } = await soldContract();
      const noReason = await terminate(contract._id, { type: 'incumplimiento', retainedAmount: 1000000, refundAmount: 2500000 });
      expect(noReason.statusCode).toBe(400);
      expect(noReason.body.message).toMatch(/motivo del ajuste/);
      const ok = await terminate(contract._id, { type: 'incumplimiento', retainedAmount: 1000000, refundAmount: 2500000, adjustmentReason: 'Acuerdo con gerencia' });
      expect(ok.statusCode).toBe(200);
      const saved = await reload(contract._id);
      expect(saved.termination).toMatchObject({
        type: 'incumplimiento', retainedAmount: 1000000, refundAmount: 2500000,
        proposedRetainedAmount: 2000000, proposedRefundAmount: 1500000, adjustmentReason: 'Acuerdo con gerencia',
      });
      const audit = await AuditLog.findOne({ tenantId: a.tenantId, action: 'TERMINATE_CONTRACT', targetId: contract._id }).lean();
      expect(audit.details).toMatchObject({ proposedRetainedAmount: 2000000, adjustmentReason: 'Acuerdo con gerencia' });
    });

    it('fallecimiento del comprador: nothing retained, all to the heirs, with their data', async () => {
      await setClauses(MARBELLA);
      const { contract } = await soldContract();
      const res = await terminate(contract._id, { type: 'fallecimiento', reason: 'Falleció el comprador', heirsNote: 'Sucesión: hija mayor, notaría 3' });
      expect(res.statusCode).toBe(200);
      const saved = await reload(contract._id);
      expect(saved.termination).toMatchObject({ type: 'fallecimiento', retainedAmount: 0, refundAmount: 3500000, heirsNote: 'Sucesión: hija mayor, notaría 3' });
      expect((await terminate((await soldContract()).contract._id, { type: 'otro' })).statusCode).toBe(400);
    });

    it('DESISTIMIENTOS import: the file amounts stay exact; the proposal is only stored next to them', async () => {
      await setClauses(MARBELLA);
      const lot = await freeLot();
      const created = await importTerminatedContract({
        ...scope(), lotId: lot._id, clientId: client._id,
        contract: { totalValue: 10000000, contractDate: isoDay(daysFromNow(-400)) },
        termination: { type: 'desistimiento', date: isoDay(daysFromNow(-100)), reason: 'Histórico', refundAmount: 123456.7, retainedAmount: 0 },
        quotas: [{ type: 'inicial', number: 1, value: 3000000, amountPaid: 3000000, dueDate: isoDay(daysFromNow(-380)) }],
      });
      const saved = await reload(created._id);
      expect(saved.termination).toMatchObject({ refundAmount: 123456.7, retainedAmount: 0, proposedRetainedAmount: 2000000, proposedRefundAmount: 1000000 });
      // Its refund is tracked from the termination date
      expect(saved.termination.refund).toMatchObject({ amount: 123456.7, startFrom: 'termination', termMonths: 24, paidAmount: 0 });
      expect(isoDay(saved.termination.refund.deadline)).toBe(isoDay(addMonths(saved.termination.date, 24)));
    });
  });

  describe('refund tracking', () => {
    it('deadline = «Comunicación de incumplimiento enviada» + the project term; without it, from the termination', async () => {
      await setClauses(MARBELLA);
      const sentAt = new Date('2026-01-31T17:00:00Z');
      const withLetter = await soldContract({
        legalFollowUp: { stage: 'terminacion_pendiente', history: [{ stage: 'para_requerimiento', at: daysFromNow(-300) }, { stage: 'requerimiento_enviado', at: sentAt }, { stage: 'terminacion_pendiente', at: daysFromNow(-10) }] },
      });
      expect((await terminate(withLetter.contract._id, { type: 'incumplimiento' })).statusCode).toBe(200);
      const refund = (await reload(withLetter.contract._id)).termination.refund;
      expect(refund).toMatchObject({ amount: 1500000, startFrom: 'communication', termMonths: 24, paidAmount: 0 });
      expect(isoDay(refund.startDate)).toBe('2026-01-31');
      expect(isoDay(refund.deadline)).toBe('2028-01-31');
      expect(isoDay(addMonths(new Date('2026-01-31T17:00:00Z'), 1))).toBe('2026-02-28');

      const plain = await soldContract();
      expect((await terminate(plain.contract._id)).statusCode).toBe(200);
      const plainRefund = (await reload(plain.contract._id)).termination.refund;
      expect(plainRefund.startFrom).toBe('termination');
      expect(isoDay(plainRefund.deadline)).toBe(isoDay(addMonths(new Date(), 24)));

      // No term configured: tracked without a deadline
      await setClauses({ ...MARBELLA, refundTermMonths: null });
      const noTerm = await soldContract();
      await terminate(noTerm.contract._id);
      const noTermRefund = (await reload(noTerm.contract._id)).termination.refund;
      expect(noTermRefund.amount).toBe(1500000);
      expect(noTermRefund.deadline).toBeUndefined();
    });

    it('records refund payments with date, amount, method and support; balance and state; no more than owed', async () => {
      await setClauses(MARBELLA);
      const { contract } = await soldContract();
      await terminate(contract._id);
      expect((await payRefund(contract._id, { amount: 500000 }, vendedor.token)).statusCode).toBe(403);
      expect((await payRefund(contract._id, { amount: 0 })).statusCode).toBe(400);
      expect((await payRefund(contract._id, { amount: 2000000 })).statusCode).toBe(400);
      expect((await payRefund(contract._id, { amount: 1000, method: 'bitcoin' })).statusCode).toBe(400);
      expect((await payRefund(contract._id, { amount: 1000, date: isoDay(daysFromNow(2)) })).statusCode).toBe(400);

      const first = await request(app).post(`/api/contracts/${contract._id}/refund-payments?companyId=${a.companyId}`)
        .set(auth(contador.token))
        .field('date', isoDay(new Date())).field('amount', '500000').field('method', 'transferencia').field('note', 'Primer abono')
        .attach('document', Buffer.from('%PDF-1.4 test'), { filename: 'soporte.pdf', contentType: 'application/pdf' });
      expect(first.statusCode).toBe(201);
      expect(first.body.data.refund).toMatchObject({ amount: 1500000, paidAmount: 500000, balance: 1000000, status: 'parcial' });
      expect(first.body.data.payment).toMatchObject({ amount: 500000, method: 'transferencia', documentUrl: 'https://files.test/contracts/test.pdf' });

      const last = await payRefund(contract._id, { amount: 1000000, method: 'cheque' }, gerente.token);
      expect(last.statusCode).toBe(201);
      expect(last.body.data.refund).toMatchObject({ paidAmount: 1500000, balance: 0, status: 'devuelto' });
      expect((await payRefund(contract._id, { amount: 1 })).statusCode).toBe(400);
      const saved = await reload(contract._id);
      expect(saved.termination.refund.payments).toHaveLength(2);
      expect(saved.termination.refund.settledAt).toBeTruthy();
      expect(saved.planHistory.filter((h) => h.kind === 'refund_payment')).toHaveLength(2);
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'RECORD_REFUND_PAYMENT', targetId: contract._id })).toBe(2);

      // A contract in force has no refund
      const open = await soldContract();
      expect((await payRefund(open.contract._id, { amount: 1000 })).statusCode).toBe(400);
    });

    it('corrects a refund payment (date, amount, method, note, support) with a reason; never more than owed', async () => {
      await setClauses(MARBELLA);
      const { contract } = await soldContract();
      await terminate(contract._id);
      const first = await payRefund(contract._id, { amount: 500000, note: 'Primer abono' });
      const second = await payRefund(contract._id, { amount: 400000 });
      const paymentId = first.body.data.payment._id;
      const edit = (body, token = a.token, id = paymentId) => request(app)
        .patch(`/api/contracts/${contract._id}/refund-payments/${id}?companyId=${a.companyId}`)
        .set(auth(token)).send(body);

      expect((await edit({ amount: 600000, reason: 'Valor mal escrito' }, vendedor.token)).statusCode).toBe(403);
      expect((await edit({ amount: 600000 })).statusCode).toBe(400); // no reason
      expect((await edit({ amount: 0, reason: 'x' })).statusCode).toBe(400);
      // 1.200.000 + 400.000 > 1.500.000 owed
      expect((await edit({ amount: 1200000, reason: 'x' })).statusCode).toBe(400);
      expect((await edit({ date: isoDay(daysFromNow(2)), reason: 'x' })).statusCode).toBe(400);
      expect((await edit({ method: 'bitcoin', reason: 'x' })).statusCode).toBe(400);
      expect((await edit({ reason: 'Nada cambia', amount: 500000 })).statusCode).toBe(400);
      expect((await edit({ amount: 1, reason: 'x' }, a.token, '64b000000000000000000000')).statusCode).toBe(404);

      const ok = await request(app).patch(`/api/contracts/${contract._id}/refund-payments/${paymentId}?companyId=${a.companyId}`)
        .set(auth(jefe.token))
        .field('amount', '1100000').field('method', 'consignacion').field('note', 'Corregido').field('reason', 'El valor real fue 1.100.000')
        .attach('document', Buffer.from('\x89PNG test'), { filename: 'soporte.png', contentType: 'image/png' });
      expect(ok.statusCode).toBe(200);
      expect(ok.body.data.refund).toMatchObject({ paidAmount: 1500000, balance: 0, status: 'devuelto' });
      expect(ok.body.data.payment).toMatchObject({ amount: 1100000, method: 'consignacion', note: 'Corregido', documentUrl: 'https://files.test/contracts/test.pdf' });
      let saved = await reload(contract._id);
      expect(saved.termination.refund.settledAt).toBeTruthy();
      const corrected = saved.termination.refund.payments.find((x) => String(x._id) === paymentId);
      expect(corrected.corrections).toHaveLength(1);
      expect(corrected.corrections[0]).toMatchObject({ reason: 'El valor real fue 1.100.000', before: { amount: 500000, method: 'transferencia', note: 'Primer abono' } });
      const audit = await AuditLog.findOne({ tenantId: a.tenantId, action: 'UPDATE_REFUND_PAYMENT', targetId: contract._id }).lean();
      expect(audit.details).toMatchObject({ reason: 'El valor real fue 1.100.000', before: { amount: 500000 }, after: { amount: 1100000 }, paidAfter: 1500000 });

      // Back down: no longer settled; the support can be removed
      const down = await edit({ amount: 300000, removeDocument: 'true', reason: 'Se devolvió menos' });
      expect(down.statusCode).toBe(200);
      expect(down.body.data.refund).toMatchObject({ paidAmount: 700000, balance: 800000, status: 'parcial' });
      expect(down.body.data.payment.documentUrl).toBeUndefined();
      saved = await reload(contract._id);
      expect(saved.termination.refund.settledAt).toBeUndefined();
      expect(saved.planHistory.filter((h) => h.kind === 'refund_payment')).toHaveLength(4);
      expect(second.statusCode).toBe(201);

      // Images are accepted when recording too; other files are not
      const img = await request(app).post(`/api/contracts/${contract._id}/refund-payments?companyId=${a.companyId}`)
        .set(auth(a.token))
        .field('date', isoDay(new Date())).field('amount', '1000').field('method', 'efectivo')
        .attach('document', Buffer.from('jpg'), { filename: 'foto.jpg', contentType: 'image/jpeg' });
      expect(img.statusCode).toBe(201);
      const txt = await request(app).post(`/api/contracts/${contract._id}/refund-payments?companyId=${a.companyId}`)
        .set(auth(a.token))
        .field('date', isoDay(new Date())).field('amount', '1000').field('method', 'efectivo')
        .attach('document', Buffer.from('hola'), { filename: 'nota.txt', contentType: 'text/plain' });
      expect(txt.statusCode).toBe(400);
    });

    it('voids a refund payment with a reason: kept in the history as «Anulado», out of the paid total', async () => {
      await setClauses(MARBELLA);
      const { contract } = await soldContract();
      await terminate(contract._id);
      const first = await payRefund(contract._id, { amount: 1000000 });
      await payRefund(contract._id, { amount: 500000 });
      const paymentId = first.body.data.payment._id;
      const voidIt = (body, token = a.token) => request(app)
        .post(`/api/contracts/${contract._id}/refund-payments/${paymentId}/void?companyId=${a.companyId}`)
        .set(auth(token)).send(body);

      expect((await voidIt({ reason: 'Duplicado' }, vendedor.token)).statusCode).toBe(403);
      expect((await voidIt({})).statusCode).toBe(400);
      const res = await voidIt({ reason: 'El cheque fue devuelto por el banco' }, contador.token);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.refund).toMatchObject({ paidAmount: 500000, balance: 1000000, status: 'parcial' });
      expect(res.body.data.payment).toMatchObject({ voidReason: 'El cheque fue devuelto por el banco' });
      expect(res.body.data.payment.voidedAt).toBeTruthy();
      expect((await voidIt({ reason: 'Otra vez' })).statusCode).toBe(400);

      const saved = await reload(contract._id);
      expect(saved.termination.refund.payments).toHaveLength(2);
      expect(saved.termination.refund.settledAt).toBeUndefined();
      // A voided payment cannot be edited; the balance it freed can be paid again
      const edit = await request(app).patch(`/api/contracts/${contract._id}/refund-payments/${paymentId}?companyId=${a.companyId}`)
        .set(auth(a.token)).send({ amount: 10, reason: 'x' });
      expect(edit.statusCode).toBe(400);
      expect((await payRefund(contract._id, { amount: 1000000 })).body.data.refund).toMatchObject({ paidAmount: 1500000, status: 'devuelto' });
      const audit = await AuditLog.findOne({ tenantId: a.tenantId, action: 'VOID_REFUND_PAYMENT', targetId: contract._id }).lean();
      expect(audit.details).toMatchObject({ reason: 'El cheque fue devuelto por el banco', before: { amount: 1000000 }, paidAfter: 500000 });
    });

    it('lists refunds by state (pendiente, parcial, devuelto, vencido); sellers only see theirs', async () => {
      await setClauses(MARBELLA);
      await Contract.updateMany({ ...scope(), status: 'TERMINADO' }, { $unset: { 'termination.refund': 1 } });
      const pending = await soldContract({ sellerId: vendedor.userId });
      await terminate(pending.contract._id);
      const overdue = await soldContract();
      await terminate(overdue.contract._id);
      await Contract.updateOne({ _id: overdue.contract._id }, { 'termination.refund.deadline': daysFromNow(-1) });
      const partial = await soldContract();
      await terminate(partial.contract._id);
      await payRefund(partial.contract._id, { amount: 100000 });

      const list = await request(app).get(`/api/contracts/refunds?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(list.statusCode).toBe(200);
      expect(list.body.counts).toMatchObject({ pendiente: 1, parcial: 1, vencido: 1, open: 3 });
      expect(list.body.data[0]._id).toBe(String(overdue.contract._id));
      expect(list.body.data[0].refund).toMatchObject({ status: 'vencido', statusLabel: 'Vencido' });
      const onlyOverdue = await request(app).get(`/api/contracts/refunds?companyId=${a.companyId}&status=vencido`).set(auth(jefe.token));
      expect(onlyOverdue.body.data.map((r) => r._id)).toEqual([String(overdue.contract._id)]);
      const mine = await request(app).get(`/api/contracts/refunds?companyId=${a.companyId}`).set(auth(vendedor.token));
      expect(mine.statusCode).toBe(200);
      expect(mine.body.data.map((r) => r._id)).toEqual([String(pending.contract._id)]);

      expect(refundStatus({ amount: 100, paidAmount: 0, deadline: daysFromNow(-1) })).toBe('vencido');
      expect(refundStatus({ amount: 100, paidAmount: 100, deadline: daysFromNow(-1) })).toBe('devuelto');
      expect(refundStatus({ amount: 100, paidAmount: 0 })).toBe('pendiente');

      // The client record carries the refund state
      const record = await request(app).get(`/api/clients/${client._id}?companyId=${a.companyId}`).set(auth(a.token));
      const row = record.body.data.contracts.find((c) => c._id === String(overdue.contract._id));
      expect(row.refund).toMatchObject({ status: 'vencido', balance: 1500000 });
    });

    it('alerts the alarm recipients once N days before and once when overdue, in Pendientes until they open the list', async () => {
      await setClauses(MARBELLA);
      await Company.updateOne({ _id: a.companyId }, { legalRequirementRecipients: { roles: ['jefe_cartera', 'vendedor'], perRole: {} } });
      await Contract.updateMany({ ...scope(), status: 'TERMINADO' }, { $unset: { 'termination.refund': 1 } });
      const soon = await soldContract();
      await terminate(soon.contract._id);
      await Contract.updateOne({ _id: soon.contract._id }, { 'termination.refund.deadline': daysFromNow(20) });
      const late = await soldContract({ sellerId: vendedor.userId });
      await terminate(late.contract._id);
      await Contract.updateOne({ _id: late.contract._id }, { 'termination.refund.deadline': daysFromNow(-3) });
      const far = await soldContract();
      await terminate(far.contract._id);

      const company = await Company.findById(a.companyId);
      const first = await evaluateRefundAlerts({ company });
      expect(first).toEqual({ upcoming: 1, overdue: 1 });
      const again = await evaluateRefundAlerts({ company });
      expect(again).toEqual({ upcoming: 0, overdue: 0 });

      const soonAlerts = (await reload(soon.contract._id)).termination.refund.alerts;
      // The seller only hears about their own sale
      expect(soonAlerts.map((x) => String(x.userId))).toEqual([jefe.userId]);
      expect(soonAlerts[0].kind).toBe('upcoming');
      const lateAlerts = (await reload(late.contract._id)).termination.refund.alerts;
      expect(lateAlerts.map((x) => String(x.userId)).sort()).toEqual([jefe.userId, vendedor.userId].sort());
      expect((await reload(far.contract._id)).termination.refund.alerts).toBeUndefined();

      const pending = await request(app).get(`/api/dashboard/pending?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(pending.body.data.items.find((i) => i.key === 'refund_alerts')).toMatchObject({ count: 2 });
      await request(app).post(`/api/contracts/refunds/seen?companyId=${a.companyId}`).set(auth(jefe.token));
      const after = await request(app).get(`/api/dashboard/pending?companyId=${a.companyId}`).set(auth(jefe.token));
      expect(after.body.data.items.find((i) => i.key === 'refund_alerts')).toMatchObject({ count: 0 });

      // Once it passes, the upcoming one is followed by the overdue one
      await Contract.updateOne({ _id: soon.contract._id }, { 'termination.refund.deadline': daysFromNow(-1) });
      expect(await evaluateRefundAlerts({ company })).toEqual({ upcoming: 0, overdue: 1 });
      await Company.updateOne({ _id: a.companyId }, { $unset: { legalRequirementRecipients: 1 } });
    });
  });

  describe('lot transfer', () => {
    it('moves the contract to an available lot with its quotas and payments; the fee is a charge the buyer owes', async () => {
      await setClauses(MARBELLA);
      const { contract, lot: oldLot, quotas, payment } = await soldContract({ sellerId: vendedor.userId });
      const target = await freeLot();

      expect((await transfer(contract._id, { targetLotId: target._id }, jefe.token)).statusCode).toBe(403);
      expect((await transfer(contract._id, { targetLotId: oldLot._id })).statusCode).toBe(400);
      expect((await transfer(contract._id, { targetLotId: target._id, reason: '' })).statusCode).toBe(400);
      expect((await transfer(contract._id, { targetLotId: target._id, fee: 100000 })).statusCode).toBe(400);
      const sold = await freeLot({ status: 'vendido' });
      expect((await transfer(contract._id, { targetLotId: sold._id })).statusCode).toBe(409);
      const otherProject = await Lot.create({ tenantId: b.tenantId, companyId: b.companyId, lotNumber: 'X1', status: 'disponible' });
      expect((await transfer(contract._id, { targetLotId: otherProject._id })).statusCode).toBe(404);

      const res = await transfer(contract._id, { targetLotId: target._id, date: isoDay(new Date()) });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.transfer).toMatchObject({ proposedFee: 600000, fee: 600000, feePercent: 6, previousTotalValue: 10000000, newTotalValue: 10600000 });

      const saved = await reload(contract._id);
      expect(String(saved.lot)).toBe(String(target._id));
      expect(saved.totalValue).toBe(10600000);
      expect(saved.chargesTotal).toBe(600000);
      expect(saved.lotTransfers).toHaveLength(1);
      expect(saved.planHistory.at(-1).kind).toBe('lot_transfer');
      // Quotas and payments stay with the contract
      expect(await Quota.countDocuments({ contract: contract._id, _id: { $in: quotas.map((q) => q._id) } })).toBe(5);
      expect(String((await PaymentAttempt.findById(payment._id)).contractId)).toBe(String(contract._id));
      const fee = await Quota.findOne({ contract: contract._id, concept: 'lot_transfer_fee' }).lean();
      expect(fee).toMatchObject({ value: 600000, type: 'normal', number: 5, status: 'pendiente' });
      expect(isoDay(fee.dueDate)).toBe(isoDay(daysFromNow(30)));

      // Lots: the old one is available with the contract in its history; the new one is sold to the same seller
      const [freed, taken] = await Promise.all([Lot.findById(oldLot._id).lean(), Lot.findById(target._id).lean()]);
      expect(freed.status).toBe('disponible');
      expect(freed.sellerId).toBeUndefined();
      expect(taken.status).toBe('vendido');
      expect(String(taken.sellerId)).toBe(vendedor.userId);
      const lotRecord = await request(app).get(`/api/lots/${oldLot._id}?companyId=${a.companyId}`).set(auth(a.token));
      expect(lotRecord.body.data.transferredContracts).toHaveLength(1);
      expect(lotRecord.body.data.transferredContracts[0]).toMatchObject({ _id: String(contract._id), fee: 600000 });

      // The statement shows the charge with its own name and the balance includes it
      const { summary } = await loadStatement({ _id: contract._id, ...scope() });
      expect(summary.quotas.find((q) => q.concept === 'lot_transfer_fee').label).toBe('Gastos administrativos por traslado de lote');
      expect(summary.balance).toBe(10600000 - 3500000);
      expect(await AuditLog.countDocuments({ tenantId: a.tenantId, action: 'TRANSFER_CONTRACT_LOT', targetId: contract._id })).toBe(1);

      // A second transfer: the fee base leaves the first charge out
      const proposal = await request(app).get(`/api/contracts/${contract._id}/clauses?companyId=${a.companyId}`).set(auth(a.token));
      expect(proposal.body.data.transfer).toMatchObject({ base: 10000000, fee: 600000 });
    });

    it('fee overridden with a reason; a new price spreads over the unpaid quotas only when asked', async () => {
      await setClauses(MARBELLA);
      const first = await soldContract();
      const lotA = await freeLot();
      const res = await transfer(first.contract._id, {
        targetLotId: lotA._id, fee: 0, feeAdjustmentReason: 'Gerencia lo exonera', newTotalValue: 10600000, recomputeQuotas: true,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.warnings).toEqual([]);
      const saved = await reload(first.contract._id);
      expect(saved.totalValue).toBe(10600000);
      expect(saved.chargesTotal).toBeUndefined();
      expect(saved.lotTransfers[0]).toMatchObject({ fee: 0, proposedFee: 600000, feeAdjustmentReason: 'Gerencia lo exonera', recomputedQuotas: 3 });
      // Ordinary 2, 3 and 4 (nothing paid) take 200.000 each; ordinary 1 (partly paid) does not change
      const values = (await Quota.find({ contract: first.contract._id, type: 'normal' }).sort({ number: 1 }).lean()).map((q) => q.value);
      expect(values).toEqual([1750000, 1950000, 1950000, 1950000]);
      expect(await Quota.countDocuments({ contract: first.contract._id, concept: 'lot_transfer_fee' })).toBe(0);

      const second = await soldContract();
      const lotB = await freeLot();
      const plainRes = await transfer(second.contract._id, { targetLotId: lotB._id, newTotalValue: 9000000 });
      expect(plainRes.statusCode).toBe(200);
      expect(plainRes.body.data.warnings[0]).toMatch(/Reestructura/);
      expect((await reload(second.contract._id)).totalValue).toBe(9600000);
    });

    it('a terminated contract cannot be transferred; without the clause the fee is free to type', async () => {
      const { contract } = await soldContract();
      const target = await freeLot();
      const noClause = await transfer(contract._id, { targetLotId: target._id, fee: 250000 });
      expect(noClause.statusCode).toBe(200);
      expect(noClause.body.data.transfer).toMatchObject({ fee: 250000, proposedFee: 0 });

      const ended = await soldContract();
      await terminate(ended.contract._id, { refundAmount: 0, retainedAmount: 0 });
      expect((await transfer(ended.contract._id, { targetLotId: (await freeLot())._id })).statusCode).toBe(400);
    });
  });
});
