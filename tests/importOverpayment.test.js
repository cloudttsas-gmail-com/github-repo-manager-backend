import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import engine from './helpers/importEngine.js';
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
import { portfolioExportTable } from '../src/controllers/import.controller.js';
import { diffUnit, readSyncRow } from '../src/services/importSyncDiff.service.js';

// The contract fixes the value of its quotas. A quota that the portfolio says was paid above its value
// (e.g. 830,000 on a quota of 733,000) keeps its value: the excess is a credit to the next unpaid
// quotas, as a payment registered in the app does (applyPaymentToQuotas), and what is left once the
// contract is paid stays written on the payment (unappliedAmount). The total paid never changes.
const stamp = Date.now();
const password = 'Password123!';
const QUOTA = 733000;
const COUNT = 40;
const TOTAL = COUNT * QUOTA; // 29,320,000

describe('The import carries what a quota received above its value to the next quotas', () => {
  let owner;
  const auth = (req) => req.set('Authorization', `Bearer ${owner.token}`);

  const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'CONTRATOS', 'NEGOCIACIÓN', 'VALOR TOTAL', 'CEDULA', 'NOMBRE', 'TELEFONO N1', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO'];
  for (let j = 1; j <= COUNT; j++) HEAD.push(`CUOTA #${j}`, 'METODO DE PAGO');

  /** One row per lot: `paid` maps quota number → amount the matrix says was paid */
  const rowOf = (lot, paid, { total = TOTAL, quota = QUOTA } = {}) => {
    const row = ['', 'Etapa Exc', 'Mz X', lot, '10-01-25', 200, 'FIRMADO', 'Crédito Directo', total, `7${stamp}${lot}`.slice(0, 11), `Comprador Excedente ${lot}`, '3000000002', COUNT, '05-02-25', quota, 5];
    for (let j = 1; j <= COUNT; j++) row.push(paid[j] || '', paid[j] ? 'Transferencia' : '');
    return row;
  };
  const book = (...rows) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'Datos');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  const upload = (file) => auth(request(engine).post(`/api/import/excel?companyId=${owner.companyId}`)).attach('file', file, 'cartera.xlsx');
  const saleOf = async (lotNumber) => {
    const lot = await Lot.findOne({ companyId: owner.companyId, stage: 'Etapa Exc', lotNumber });
    const contract = await Contract.findOne({ lot: lot._id }).lean();
    const quotas = await Quota.find({ contract: contract._id }).sort({ type: 1, number: 1 }).lean();
    const payments = await PaymentAttempt.find({ contractId: contract._id, source: 'import' }).lean();
    return { contract, quotas, payments, byNumber: (n) => quotas.find((q) => q.type === 'normal' && q.number === n) };
  };
  const paidUpTo = (n, extra = {}) => ({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, QUOTA])), ...extra });
  const sum = (list, f) => list.reduce((acc, x) => acc + (f(x) || 0), 0);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner excess', fullName: 'Owner excess', email: `owner.${stamp}@excess.test`,
      password, confirmPassword: password,
      tenantName: `Tenant excess ${stamp}`, companyName: `Company excess ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
  });

  afterAll(async () => {
    const tenantId = owner?.tenantId;
    await PaymentAttempt.deleteMany({ tenantId });
    await Quota.deleteMany({ tenantId });
    await Contract.deleteMany({ tenantId });
    await Lot.deleteMany({ tenantId });
    await Client.deleteMany({ tenantId });
    await UserCompany.deleteMany({ tenantId });
    await User.deleteMany({ tenantId });
    await Company.deleteMany({ tenantId });
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ email: /excess\.test$/ });
  });

  it('quota 8 paid with 830,000 and quota 12 with 900,000: no value changes, the excess is a credit on the next unpaid quota', async () => {
    const paid = paidUpTo(12, { 8: 830000, 12: 900000 });
    const res = await upload(book(rowOf('1', paid)));
    expect(res.statusCode).toBe(200);

    const { quotas, payments, byNumber } = await saleOf('1');
    expect(quotas).toHaveLength(COUNT);
    expect(quotas.every((q) => q.value === QUOTA && !q.special)).toBe(true);
    expect(byNumber(8)).toMatchObject({ value: QUOTA, amountPaid: QUOTA, status: 'pagado' });
    expect(byNumber(12)).toMatchObject({ value: QUOTA, amountPaid: QUOTA, status: 'pagado' });
    // 97,000 + 167,000 on quota 13, the first one without payment
    expect(byNumber(13)).toMatchObject({ amountPaid: 97000 + 167000, status: 'pendiente' });
    expect(byNumber(13).paymentObservations).toMatch(/excedente de la cuota #12/); // the last credit, as in the app
    expect(byNumber(14).amountPaid).toBe(0);
    // The total paid is what the matrix says, and every quota owes at most its value
    expect(sum(quotas, (q) => q.amountPaid)).toBe(sum(Object.values(paid), (v) => v));
    expect(quotas.every((q) => q.amountPaid <= q.value)).toBe(true);

    // One payment per paid cell, for what the cell says, split among the quotas it paid
    expect(payments).toHaveLength(12);
    const of8 = payments.find((p) => String(p.quotas[0].quotaId) === String(byNumber(8)._id));
    expect(of8.amount).toBe(830000);
    expect(of8.quotas.map((q) => [String(q.quotaId), q.amount])).toEqual([[String(byNumber(8)._id), QUOTA], [String(byNumber(13)._id), 97000]]);
    expect(of8.unappliedAmount || 0).toBe(0);
    expect(sum(payments, (p) => p.amount)).toBe(sum(Object.values(paid), (v) => v));
  });

  it('an excess first completes a quota paid in part', async () => {
    const res = await upload(book(rowOf('2', paidUpTo(7, { 8: 830000, 9: 400000 }))));
    expect(res.statusCode).toBe(200);
    const { byNumber } = await saleOf('2');
    expect(byNumber(8)).toMatchObject({ amountPaid: QUOTA, status: 'pagado' });
    expect(byNumber(9)).toMatchObject({ amountPaid: 497000, status: 'pendiente' });
    expect(byNumber(10).amountPaid).toBe(0);
  });

  it('a quota paid with the balance of the whole contract leaves every quota paid and keeps what is left over', async () => {
    const LEFT = 50000;
    const prepaid = TOTAL - 3 * QUOTA + LEFT;
    const res = await upload(book(rowOf('3', paidUpTo(3, { 4: prepaid }))));
    expect(res.statusCode).toBe(200);

    const { quotas, payments, byNumber } = await saleOf('3');
    expect(quotas).toHaveLength(COUNT);
    expect(quotas.every((q) => q.value === QUOTA && q.amountPaid === QUOTA && q.status === 'pagado')).toBe(true);
    const of4 = payments.find((p) => String(p.quotas[0].quotaId) === String(byNumber(4)._id));
    expect(of4.amount).toBe(prepaid);
    expect(of4.quotas).toHaveLength(COUNT - 3);
    expect(of4.unappliedAmount).toBe(LEFT);
    expect(sum(payments, (p) => p.amount)).toBe(TOTAL + LEFT);

    // The export keeps the leftover: what was collected is still what the matrix said
    const table = await portfolioExportTable({ tenantId: owner.tenantId, companyId: owner.companyId }, { regularColumns: 'all' });
    const lot = await Lot.findOne({ companyId: owner.companyId, stage: 'Etapa Exc', lotNumber: '3' });
    const row = table.rows[table.lots.findIndex((l) => String(l?._id) === String(lot._id))];
    expect(row[table.headers.indexOf('RECAUDADO')]).toBe(TOTAL + LEFT);
  });

  describe('the special quota comes first', () => {
    const SPECIAL = 812932;
    const PLAN = 773000;
    const PLAN_TOTAL = (COUNT - 1) * PLAN + SPECIAL;
    const plan = { total: PLAN_TOTAL, quota: PLAN };
    const paidPlan = (n, extra) => ({ ...Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, PLAN])), ...extra });

    it('the one quota paid with exactly what the plan lacks is the special quota; another excess is a credit', async () => {
      const res = await upload(book(rowOf('4', paidPlan(10, { 5: SPECIAL, 9: 900000 }), plan)));
      expect(res.statusCode).toBe(200);
      const { quotas, byNumber } = await saleOf('4');
      expect(byNumber(5)).toMatchObject({ value: SPECIAL, amountPaid: SPECIAL, special: true, status: 'pagado' });
      expect(byNumber(9)).toMatchObject({ value: PLAN, amountPaid: PLAN, status: 'pagado' });
      expect(quotas.filter((q) => q.number !== 5).every((q) => q.value === PLAN && !q.special)).toBe(true);
      expect(byNumber(11).amountPaid).toBe(900000 - PLAN);
      expect(sum(quotas, (q) => q.value)).toBe(PLAN_TOTAL);
    });

    it('two quotas that both match are not a special quota: both excesses are credits', async () => {
      const res = await upload(book(rowOf('5', paidPlan(10, { 5: SPECIAL, 9: SPECIAL }), plan)));
      expect(res.statusCode).toBe(200);
      const { quotas, byNumber } = await saleOf('5');
      expect(quotas.every((q) => q.value === PLAN && !q.special)).toBe(true);
      expect(byNumber(5).amountPaid).toBe(PLAN);
      expect(byNumber(9).amountPaid).toBe(PLAN);
      expect(byNumber(11).amountPaid).toBe(2 * (SPECIAL - PLAN));
    });
  });

  it('the synchronization reads the same matrix as nothing changed', async () => {
    const raw = (change = {}) => ({
      ETAPA: 1, MANZANA: 'S', LOTE: 9, 'ESTADO DEL LOTE': 'Vendido', CEDULA: 70000009, NOMBRE: 'Comprador Sync 9', 'DIA DE PAGO': 5,
      'CUOTA #1': QUOTA, 'CUOTA #2': 830000, ...change,
    });
    const quota = (number, amountPaid) => ({ _id: `q${number}`, type: 'normal', number, value: QUOTA, amountPaid, status: amountPaid >= QUOTA ? 'pagado' : 'pendiente' });
    // As the import left it: quota 2 at its value and 97,000 on quota 3
    const sale = {
      contract: { _id: 'c', status: 'FIRMADO', paymentDay: 5, importedAt: new Date() },
      client: { _id: 'k', idNumber: '70000009', name: 'Comprador Sync 9' },
      quotas: new Map([[1, QUOTA], [2, QUOTA], [3, 97000], [4, 0]].map(([n, p]) => [`normal:${n}`, quota(n, p)])),
      movements: [],
    };
    const operix = { lot: { _id: 'l', status: 'vendido' }, sales: [sale] };
    const base = readSyncRow(raw(), 'lotes', 2);
    expect(diffUnit(readSyncRow(raw(), 'lotes', 2), base, operix).changes).toEqual([]);
    expect(diffUnit(readSyncRow(raw(), 'lotes', 2), base, operix).ahead || []).toEqual([]);
    // The matrix now says quota 2 was paid with 900,000: 70,000 more on quota 3, as a payment
    const more = diffUnit(readSyncRow(raw({ 'CUOTA #2': 900000 }), 'lotes', 2), base, operix);
    expect(more.changes).toEqual([expect.objectContaining({ slot: 'normal:3', status: 'clean', payment: expect.objectContaining({ quotaId: 'q3', amount: 70000, expected: 97000 }) })]);
  });
});
