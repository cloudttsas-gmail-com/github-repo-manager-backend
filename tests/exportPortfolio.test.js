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

// «Exportar Datos (DB)» gives every quota of the longest plan and the state each unit has in Operix, so
// importing the file again loses no payment and frees no lot. Every buyer here is made up.
const stamp = Date.now();
const password = 'Password123!';
const COUNT = 36;
const QUOTA = 500000;
const PAID = [1, 30, 31, 36];
const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'ESTADO DEL LOTE', 'VALOR TOTAL', 'CEDULA', 'NOMBRE',
  'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', ...Array.from({ length: COUNT }, (_, i) => [`CUOTA #${i + 1}`, 'METODO DE PAGO']).flat()];
const binary = (r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); };

describe('Portfolio export: every quota and the state of each unit', () => {
  let org;
  const q = () => `companyId=${org.companyId}`;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const lotOf = (lotNumber) => Lot.findOne({ companyId: org.companyId, lotNumber }).lean();
  const download = async () => {
    const file = await auth(request(app).get(`/api/import/export?${q()}`)).buffer(true).parse(binary);
    expect(file.statusCode).toBe(200);
    const rows = XLSX.utils.sheet_to_json(XLSX.read(file.body, { type: 'buffer' }).Sheets['Datos Exportados'], { defval: '' });
    return { body: file.body, rowOf: (lotNumber) => rows.find((r) => String(r.LOTE) === lotNumber) };
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@exportportfolio.test`, password, confirmPassword: password,
      tenantName: `Tenant exportportfolio ${stamp}`, companyName: `Company exportportfolio ${stamp}`,
    });
    const company = res.body.data.company;
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };

    const sale = ['', 'Etapa P', 'A', '1', '13-01-23', 'Vendido', COUNT * QUOTA, `8${String(stamp).slice(-8)}`, 'Comprador Ficticio Largo', COUNT, '05-02-23', QUOTA, 5,
      ...Array.from({ length: COUNT }, (_, i) => (PAID.includes(i + 1) ? [QUOTA, 'Efectivo'] : ['', ''])).flat()];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, sale]), 'INVENTARIO');
    const first = await auth(request(app).post(`/api/import/excel?${q()}`)).attach('file', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'cartera.xlsx');
    expect(first.statusCode).toBe(200);
    expect(first.body.errors).toEqual([]);

    // Units held in the panel, without a contract
    const own = { tenantId: org.tenantId, companyId: org.companyId };
    const holder = await Client.create({ ...own, name: 'Interesada Ficticia', idNumber: `7${String(stamp).slice(-8)}` });
    const base = { ...own, stage: 'Etapa P', manzana: 'A', propertyType: 'lotes', area: 100, price: 20000000 };
    const unit = (lotNumber, more) => Lot.create({ ...base, lotNumber, nomenclature: `P-A-${lotNumber}`, ...more });
    await unit('2', { status: 'apartado', reservedAt: new Date(), reservationBy: holder._id, reservationDetails: 'Vuelve el lunes' });
    await unit('3', { status: 'separado', reservedAt: new Date() });
    await unit('4', { status: 'vendido' });
    await unit('5', { status: 'disponible' });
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

  it('has a column for every quota of the longest plan', async () => {
    const row = (await download()).rowOf('1');
    PAID.forEach((n) => expect([n, row[`CUOTA #${n}`]]).toEqual([n, QUOTA]));
    expect(row[`CUOTA #${COUNT - 1}`]).toBe('');
    const inColumns = Object.entries(row).filter(([title]) => /^CUOTA #\d+$/.test(title)).reduce((sum, [, paid]) => sum + (Number(paid) || 0), 0);
    expect(inColumns).toBe(row.RECAUDADO);
  });

  it('says the state each unit has in Operix, with or without a contract', async () => {
    const { rowOf } = await download();
    expect(['1', '2', '3', '4', '5'].map((n) => rowOf(n).CONTRATOS)).toEqual(['FIRMADO', 'APARTADO', 'APARTADO', 'FIRMADO', 'DISPONIBLE']);
    expect(rowOf('2')).toMatchObject({ NOMBRE: 'Interesada Ficticia', OBSERVACIONES: 'Vuelve el lunes' });
  });

  it('is compressed, so a big project stays under what the import accepts', async () => {
    const { body } = await download();
    // Method of the first entry of the zip: 8 is deflate, 0 is stored
    expect(body.readUInt16LE(8)).toBe(8);
  });

  it('imports back without losing payments or freeing a held unit', async () => {
    const { body } = await download();
    const again = await auth(request(engine).post(`/api/import/excel?${q()}`)).attach('file', body, 'export-cobranza.xlsx');
    expect(again.statusCode).toBe(200);
    expect(again.body.errors).toEqual([]);
    const contract = await Contract.findOne({ companyId: org.companyId, lot: (await lotOf('1'))._id });
    const paid = await Quota.find({ contract: contract._id, type: 'normal', amountPaid: { $gt: 0 } }).sort({ number: 1 });
    expect(paid.map((quota) => quota.number)).toEqual(PAID);
    const states = await Promise.all(['2', '3', '4', '5'].map(lotOf));
    expect(states.map((lot) => lot.status)).toEqual(['apartado', 'apartado', 'vendido', 'disponible']);
  });
});
