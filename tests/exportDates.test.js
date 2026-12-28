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
import AuditLog from '../src/models/AuditLog.js';
import { parseExcelDate } from '../src/utils/date.js';

// The portfolio export writes real date cells, so export → import keeps every date (it used to write
// MM/DD/YYYY text, which the import reads day first). Every buyer here is made up.
const stamp = Date.now();
const password = 'Password123!';
const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'ESTADO DEL LOTE', 'VALOR TOTAL', 'CEDULA', 'NOMBRE',
  'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'CUOTA INICIAL 1', 'METODO DE PAGO', 'PAZ Y SALVO', 'FECHA PAZ Y SALVO'];
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const binary = (r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); };

describe('Portfolio export dates', () => {
  let org;
  const q = () => `companyId=${org.companyId}`;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@exportdates.test`, password, confirmPassword: password,
      tenantName: `Tenant exportdates ${stamp}`, companyName: `Company exportdates ${stamp}`,
    });
    const company = res.body.data.company;
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    const members = await User.find({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: members.map((m) => m.accountId) } });
    for (const Model of [PaymentAttempt, Quota, Contract, Client, Lot, AuditLog, UserCompany, User, Company]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  it('reads a date cell as its calendar day at noon in Bogotá, whatever the server time zone', () => {
    // A date cell comes from the sheet as local midnight of its day
    expect(parseExcelDate(new Date(2026, 3, 10)).toISOString()).toBe('2026-04-10T17:00:00.000Z');
    expect(parseExcelDate('10-04-26').toISOString()).toBe('2026-04-10T17:00:00.000Z');
  });

  it('exports real date cells that import back to the same days', async () => {
    const row = ['', 'Etapa F', 'C', '1', '13-02-25', 'Vendido', 12000000, `8${String(stamp).slice(-8)}`, 'Comprador Ficticio Fechas',
      4, '05-03-25', 1000000, 5, 2000000, 'Efectivo', 'PAZ Y SALVO', '20-11-25'];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, row]), 'INVENTARIO');
    const first = await auth(request(app).post(`/api/import/excel?${q()}`)).attach('file', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'cartera.xlsx');
    expect(first.statusCode).toBe(200);
    const contractOf = async () => Contract.findOne({ companyId: org.companyId, status: { $ne: 'TERMINADO' } });
    const before = await contractOf();
    expect([day(before.contractDate), day(before.startDate), day(before.pazYSalvo.date)]).toEqual(['2025-02-13', '2025-03-05', '2025-11-20']);

    const file = await auth(request(app).get(`/api/import/export?${q()}`)).buffer(true).parse(binary);
    expect(file.statusCode).toBe(200);
    const sheet = XLSX.read(file.body, { type: 'buffer' }).Sheets['Datos Exportados'];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
    const exported = rows.find((r) => r.ETAPA === 'Etapa F');
    // Shown day first and stored as dates (numbers), not as text
    expect(exported['FECHA CONTRATO (SELECCIONAR)']).toBe('13/02/2025');
    expect(exported['FECHA INICIO CUOTAS']).toBe('05/03/2025');
    expect(exported['FECHA PAZ Y SALVO']).toBe('20/11/2025');
    const headers = XLSX.utils.sheet_to_json(sheet, { header: 1 })[0];
    const cell = sheet[XLSX.utils.encode_cell({ r: 1, c: headers.indexOf('FECHA INICIO CUOTAS') })];
    expect(cell.t).toBe('n');

    const again = await auth(request(engine).post(`/api/import/excel?${q()}`)).attach('file', file.body, 'export-cobranza.xlsx');
    expect(again.statusCode).toBe(200);
    expect(again.body.errors).toEqual([]);
    const after = await contractOf();
    expect(String(after._id)).toBe(String(before._id));
    expect([day(after.contractDate), day(after.startDate), day(after.pazYSalvo.date)]).toEqual(['2025-02-13', '2025-03-05', '2025-11-20']);
  });
});
