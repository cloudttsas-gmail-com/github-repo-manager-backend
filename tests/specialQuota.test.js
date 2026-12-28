import request from 'supertest';
import mongoose from 'mongoose';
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

// The contract fixes the value of its quotas: Operix never spreads a difference among them. A contract
// of 39 quotas of 773,000 and one special quota of 812,932 (the case of a Marbella contract) keeps
// every other quota at 773,000, whatever the import or a new plan does.
// The schedule endpoints use transactions: run this suite against a replica set.
const stamp = Date.now();
const password = 'Password123!';
const QUOTA = 773000;
const SPECIAL = 812932;
const COUNT = 40;
const TOTAL = (COUNT - 1) * QUOTA + SPECIAL; // 30,959,932
const PAID = 11; // quotas 1-10 paid 773,000; quota 11 (the last one paid) 812,932
const monthsFromNow = (n) => { const d = new Date(); d.setMonth(d.getMonth() + n); return d; };

describe('A special quota keeps the value of the contract in every other quota', () => {
  let owner;
  let scope;
  let client;

  const auth = (req) => req.set('Authorization', `Bearer ${owner.token}`);
  const generate = (body) => auth(request(app).post(`/api/payment-schedule/generate?companyId=${owner.companyId}`)).send(body);

  // The contract as the import left it: every quota at 773,000 (the plan is 39,932 short) and
  // quota 11 paid with 812,932
  const importedContract = async () => {
    const contract = await Contract.create({
      ...scope, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: TOTAL, installmentsCount: COUNT, installmentValue: QUOTA,
    });
    const docs = [];
    for (let n = 1; n <= COUNT; n++) {
      const paid = n < PAID ? QUOTA : n === PAID ? SPECIAL : 0;
      docs.push({
        ...scope, contract: contract._id, number: n, type: 'normal', value: QUOTA,
        amountPaid: paid, status: paid ? 'pagado' : 'pendiente', dueDate: monthsFromNow(n - PAID),
      });
    }
    await Quota.insertMany(docs);
    return contract;
  };

  const planBody = (contractId, extra = {}) => ({
    contractId, totalValue: TOTAL, installmentsCount: COUNT, installmentValue: QUOTA, reason: 'Cuota especial del contrato', ...extra,
  });
  const valuesOf = async (contractId) => (await Quota.find({ contract: contractId }).sort({ number: 1 }).lean());

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner special', fullName: 'Owner special', email: `owner.${stamp}@special.test`,
      password, confirmPassword: password,
      tenantName: `Tenant special ${stamp}`, companyName: `Company special ${stamp}`,
    });
    owner = { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
    scope = { tenantId: owner.tenantId, companyId: owner.companyId };
    client = await Client.create({ ...scope, name: 'Special Buyer', idNumber: `S${stamp}`, phone: '3000000000' });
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
    await UserAccount.deleteMany({ email: /special\.test$/ });
  });

  it('the quota paid with 812,932 becomes the special quota and every other quota stays at 773,000', async () => {
    const contract = await importedContract();
    const res = await generate(planBody(contract._id, { specialQuota: { type: 'normal', number: PAID } }));
    expect(res.statusCode).toBe(200);

    const quotas = await valuesOf(contract._id);
    expect(quotas).toHaveLength(COUNT);
    const special = quotas.find((q) => q.number === PAID);
    expect(special).toMatchObject({ value: SPECIAL, amountPaid: SPECIAL, status: 'pagado', special: true });
    const others = quotas.filter((q) => q.number !== PAID);
    expect(others.every((q) => q.value === QUOTA && !q.special)).toBe(true);
    expect(quotas.reduce((sum, q) => sum + q.value, 0)).toBe(TOTAL);
    expect(await Contract.findById(contract._id).lean()).toMatchObject({ totalValue: TOTAL, installmentValue: QUOTA });
  });

  it('without a special quota the difference is not spread: the plan is refused and nothing changes', async () => {
    const contract = await importedContract();
    const res = await generate(planBody(contract._id));
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/cuota especial/i);
    expect((await valuesOf(contract._id)).every((q) => q.value === QUOTA)).toBe(true);
  });

  it('the user may choose the last quota as the special one', async () => {
    const contract = await importedContract();
    const res = await generate(planBody(contract._id, { specialQuota: { type: 'normal', number: COUNT } }));
    expect(res.statusCode).toBe(200);
    const quotas = await valuesOf(contract._id);
    expect(quotas.find((q) => q.number === COUNT)).toMatchObject({ value: QUOTA + (SPECIAL - QUOTA), special: true });
    expect(quotas.filter((q) => q.number !== COUNT).every((q) => q.value === QUOTA)).toBe(true);
  });

  it('a special quota can never be worth less than what it already received', async () => {
    const contract = await importedContract();
    // 39,932 less in quota 5 would leave it below the 773,000 it received
    const res = await generate(planBody(contract._id, { totalValue: TOTAL - 2 * (SPECIAL - QUOTA), specialQuota: { type: 'normal', number: 5 } }));
    expect(res.statusCode).toBe(400);
    expect((await valuesOf(contract._id)).every((q) => q.value === QUOTA)).toBe(true);
  });

  it('a special quota that is not in the plan is refused', async () => {
    const contract = await importedContract();
    const res = await generate(planBody(contract._id, { specialQuota: { type: 'normal', number: COUNT + 5 } }));
    expect(res.statusCode).toBe(400);
    expect((await valuesOf(contract._id)).every((q) => q.value === QUOTA)).toBe(true);
  });

  describe('the import', () => {
    const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'CONTRATOS', 'NEGOCIACIÓN', 'VALOR TOTAL', 'CEDULA', 'NOMBRE', 'TELEFONO N1', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO'];
    for (let j = 1; j <= COUNT; j++) HEAD.push(`CUOTA #${j}`, 'METODO DE PAGO');

    const sheet = (lot, paidSpecial) => {
      const row = ['', 'Etapa Esp', 'Mz E', lot, '10-01-25', 200, 'FIRMADO', 'Crédito Directo', TOTAL, `8${stamp}${lot}`.slice(0, 11), 'Comprador Especial', '3000000001', COUNT, '05-02-25', QUOTA, 5];
      for (let j = 1; j <= COUNT; j++) {
        const paid = j < PAID ? QUOTA : j === PAID ? paidSpecial : '';
        row.push(paid, paid ? 'Transferencia' : '');
      }
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEAD, row]), 'Datos');
      return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
    };
    const upload = (file) => auth(request(engine).post(`/api/import/excel?companyId=${owner.companyId}`)).attach('file', file, 'cartera.xlsx');
    const quotasOfLot = async (lotNumber) => {
      const lot = await Lot.findOne({ companyId: owner.companyId, stage: 'Etapa Esp', lotNumber });
      const contract = await Contract.findOne({ lot: lot._id });
      return valuesOf(contract._id);
    };

    it('a paid quota that is exactly what the plan lacks is the special quota; the others keep 773,000', async () => {
      const res = await upload(sheet('7', SPECIAL));
      expect(res.statusCode).toBe(200);
      const quotas = await quotasOfLot('7');
      expect(quotas).toHaveLength(COUNT);
      expect(quotas.find((q) => q.number === PAID)).toMatchObject({ value: SPECIAL, amountPaid: SPECIAL, special: true });
      expect(quotas.filter((q) => q.number !== PAID).every((q) => q.value === QUOTA && !q.special)).toBe(true);
      expect(quotas.reduce((sum, q) => sum + q.value, 0)).toBe(TOTAL);
    });

    it('a payment that does not match what the plan lacks changes no quota value', async () => {
      const res = await upload(sheet('8', SPECIAL + 5000));
      expect(res.statusCode).toBe(200);
      const quotas = await quotasOfLot('8');
      expect(quotas.every((q) => q.value === QUOTA && !q.special)).toBe(true);
      // What it received above its value is a credit on the next quota, as a payment in the app
      expect(quotas.find((q) => q.number === PAID)).toMatchObject({ amountPaid: QUOTA, status: 'pagado' });
      expect(quotas.find((q) => q.number === PAID + 1).amountPaid).toBe(SPECIAL + 5000 - QUOTA);
    });
  });
});
