import 'dotenv/config';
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

// The full import (buyers, contracts, quotas): identity without repeated labels, and one approved
// payment with its receipt for each quota the file says was paid
const stamp = Date.now();
const password = 'Password123!';

const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'CONTRATOS', 'OTRO SI', 'NEGOCIACIÓN', 'VALOR TOTAL', 'VALOR M2', 'ASESOR', 'CEDULA', 'LUGAR DE EXPEDICIÓN', 'NOMBRE', 'DIRECCIÓN', 'CORREO ELECTRONICO', 'TELEFONO N1', 'TELEFONO N2', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'BONO', 'VALOR BONO', '# CUOTA INICIAL', 'CUOTA INICIAL 1', 'METODO DE PAGO', 'CUOTA INICIAL 2', 'METODO DE PAGO', 'CUOTA INICIAL 3', 'METODO DE PAGO', 'CUOTA INICIAL CONSOLIDADA', 'METODO DE PAGO'];
for (let j = 1; j <= 30; j++) HEAD.push(`CUOTA #${j}`, 'METODO DE PAGO');

// One buyer: initial quota paid by transfer, quotas 1-2 paid, quota 3 half paid, the rest pending
const sheet = () => {
  const row = ['', 'Etapa Imp', 'Mz A', 'Lote 5', '10-04-26', 200, 'FIRMADO', '', 'Crédito Directo', 36000000, 180000, '', `9${stamp}`.slice(0, 10), 'Medellín', 'Comprador Importado', 'Calle 1', 'imp@ejemplo.test', '3000000000', '', 12, '05-05-26', 2000000, 5, '', '', 1, 12000000, 'Transferencia', '', '', '', '', '', ''];
  for (let j = 1; j <= 30; j++) {
    const paid = j <= 2 ? 2000000 : j === 3 ? 1000000 : '';
    row.push(paid, paid ? (j === 1 ? 'Efectivo' : 'Transferencia') : '');
  }
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEAD, row]), 'Datos');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
};

describe('Full import: lot identity and payments of the paid quotas', () => {
  let org;
  const q = () => `companyId=${org.companyId}`;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const upload = () => auth(request(engine).post(`/api/import/excel?${q()}`)).attach('file', sheet(), 'cartera.xlsx');

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@importsales.test`, password, confirmPassword: password,
      tenantName: `Tenant import ${stamp}`, companyName: `Company import ${stamp}`,
    });
    const company = res.body.data.company;
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    await PaymentAttempt.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /importsales\.test$/ });
  });

  it('the template shows the block and lot without their label, and «Mz A» / «Lote 5» are stored as A and 5', async () => {
    const template = await request(app).get('/api/import/template?propertyType=lotes').buffer(true)
      .parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    const sample = XLSX.utils.sheet_to_json(XLSX.read(template.body, { type: 'buffer' }).Sheets['Plantilla Importación'], { header: 1 })[1];
    expect(sample[2]).toBe('A');
    expect(String(sample[3])).toBe('5');

    const res = await upload();
    expect(res.statusCode).toBe(200);
    const lot = await Lot.findOne({ companyId: org.companyId, stage: 'Etapa Imp' });
    expect(lot.manzana).toBe('A');
    expect(lot.lotNumber).toBe('5');
    expect(lot.nomenclature).toBe('Etapa Imp - Mz A - Lote 5');

    // Text dates are day first, like the template's sample row: «10-04-26» is 10 April 2026
    const contract = await Contract.findOne({ lot: lot._id });
    expect(contract.contractDate.toISOString().slice(0, 10)).toBe('2026-04-10');
    expect(contract.startDate.toISOString().slice(0, 10)).toBe('2026-05-05');
  });

  it('each paid quota becomes an approved payment with its receipt, listed in Pagos', async () => {
    const attempts = await PaymentAttempt.find({ companyId: org.companyId }).sort({ fechaPago: 1 });
    // Initial quota, quotas 1 and 2 (paid) and quota 3 (half paid)
    expect(attempts).toHaveLength(4);
    expect(attempts.every((a) => a.status === 'APROBADO' && a.source === 'import' && a.receiptNumber > 0)).toBe(true);
    expect(attempts.map((a) => a.amount)).toEqual([12000000, 2000000, 2000000, 1000000]);
    expect(attempts.map((a) => a.paymentMethod)).toEqual(['Transferencia', 'Efectivo', 'Transferencia', 'Transferencia']);
    expect(attempts[3].paymentType).toBe('PARCIAL');
    expect(new Set(attempts.map((a) => a.receiptNumber)).size).toBe(4);

    // The quota carries the same receipt and payment data the manual payment writes
    const quota1 = await Quota.findById(attempts[1].quotas[0].quotaId);
    expect(quota1.number).toBe(1);
    expect(quota1.receiptNumber).toBe(attempts[1].receiptNumber);
    expect(quota1.paymentMethod).toBe('Efectivo');
    expect(quota1.paymentDate.toISOString()).toBe(attempts[1].fechaPago.toISOString());

    // Pagos links each payment to its receipt PDF, which opens with the signed link
    const list = await auth(request(app).get(`/api/payments/all?${q()}&limit=20`));
    expect(list.statusCode).toBe(200);
    const rows = list.body.data.payments || list.body.data;
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => Boolean(r.receiptUrl))).toBe(true);
    const receiptPath = new URL(rows[0].receiptUrl).pathname + new URL(rows[0].receiptUrl).search;
    const pdf = await request(app).get(receiptPath);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('pdf');
    expect(JSON.stringify(list.body)).toContain('Comprador Importado');
  });

  it('importing the same file again replaces those payments and keeps their receipt numbers', async () => {
    const before = (await PaymentAttempt.find({ companyId: org.companyId })).map((a) => a.receiptNumber).sort();
    const res = await upload();
    expect(res.statusCode).toBe(200);
    expect(res.body.summary.paymentsRegistered).toBe(4);
    const after = await PaymentAttempt.find({ companyId: org.companyId });
    expect(after).toHaveLength(4);
    expect(after.map((a) => a.receiptNumber).sort()).toEqual(before);
    // Every payment points at a quota that still exists
    const quotaIds = after.flatMap((a) => a.quotas.map((x) => x.quotaId));
    expect(await Quota.countDocuments({ _id: { $in: quotaIds } })).toBe(4);
  });
});
