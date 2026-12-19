import 'dotenv/config';
import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Lot from '../src/models/Lot.js';
import AuditLog from '../src/models/AuditLog.js';
import Counter from '../src/models/Counter.js';
import ImportIssue from '../src/models/ImportIssue.js';
import ImportProfile from '../src/models/ImportProfile.js';
import ImportSnapshot from '../src/models/ImportSnapshot.js';
import ImportState from '../src/models/ImportState.js';
import ImportSync from '../src/models/ImportSync.js';
import Quota from '../src/models/Quota.js';

// The import wizard, step E (planes/2026-12-18-normalizacion-en-el-importador.md): the list of data to
// complete in the client's file and the portfolio of Operix in the client's own columns. Every person
// and number is made up.
const stamp = Date.now();
const password = 'Password123!';

// A file as a client keeps it: a banner above the titles, its own titles and a column Operix does not use
const BANNER = ['CARTERA DEL PROYECTO'];
const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'VALOR TOTAL', 'CEDULA', 'NOMBRE', 'TELEFONO', 'NUMERO DE CUOTAS', 'FECHA INICIO', 'VALOR CUOTA', 'ZONA',
  'OBSERVACIONES', 'CUOTA 1', 'METODO 1', 'CUOTA 2', 'METODO 2'];
const NAMES = ['Rosalba Quintanilla Ibarguen', 'Evaristo Monsalve Zuluaga', 'Leonor Bustamante Echeverri', 'Anselmo Villarraga Ospina'];
const unitRow = (n, change = {}) => {
  const d = {
    lot: n, state: 'VENDIDO', total: 30000000, id: 71000000 + n, name: NAMES[n - 1], phone: 3125550000 + n, count: 10, start: '05/01/2025', quota: 1500000,
    zone: 'Norte', note: '', paid: [1500000, 'Efectivo', null, null], ...change,
  };
  return [1, 'A', d.lot, d.state, d.total, d.id, d.name, d.phone, d.count, d.start, d.quota, d.zone, d.note, ...d.paid];
};
const free = (n) => [1, 'A', n, 'LIBRE', null, null, null, null, null, null, null, 'Sur', null, null, null, null, null];
// Lot 6 is reserved: a unit with a state and no sale. // The rows are not in the order of the units, as in a file that grew over the years
const GOOD = [[1, 'A', 6, 'APARTADO', null, null, null, null, null, null, null, 'Sur', null, null, null, null, null], unitRow(3), free(5), unitRow(1), unitRow(2, { note: 'Paga los 5' })];
// Row 4: no unit · row 5: a date that is not one · row 6: no value of the quota · row 7: lot 1 again · row 8: sold, no buyer
const WITH_PROBLEMS = [
  unitRow(1), unitRow(2, { lot: null }), unitRow(2, { start: '31/31/2025' }), unitRow(3, { quota: null }), unitRow(1, { id: 71000009, name: NAMES[3] }),
  [1, 'A', 6, 'VENDIDO', 30000000, null, null, null, null, null, null, 'Sur', null, null, null, null, null],
];
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([BANNER, HEAD, ...rows]), 'MATRIZ');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const binary = (res, callback) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};
const sheetsOf = (buffer) => {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return Object.fromEntries(wb.SheetNames.map((name) => [name, XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: null })]));
};
const flat = (value) => JSON.stringify(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

describe('Import wizard: what the client gets back', () => {
  let org;
  let empty;
  let profile;
  const register = async (label) => {
    const res = await request(app).post('/api/auth/register').send({
      name: `Owner ${label}`, fullName: `Owner ${label}`, email: `owner.${label}.${stamp}@importclose.test`, password, confirmPassword: password,
      tenantName: `Tenant ${label} ${stamp}`, companyName: `Proyecto Girasoles ${label}`,
    });
    return { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
  };
  const url = (path, query = '', to = org) => `/api/import${path}?companyId=${to.companyId}${query}`;
  const send = (path, file, { query = '', to = org, name = 'matriz.xlsx' } = {}) => request(app).post(url(path, query, to))
    .set('Authorization', `Bearer ${to.token}`).field('profile', JSON.stringify(profile)).attach('file', Buffer.isBuffer(file) ? file : book(file), name);
  const file = (path, rows, options) => send(path, rows, options).buffer().parse(binary);

  beforeAll(async () => {
    org = await register('close');
    empty = await register('empty');
    const inspected = await request(app).post(url('/inspect')).set('Authorization', `Bearer ${org.token}`).attach('file', book(GOOD), 'matriz.xlsx');
    const ref = (header) => ({ header, occurrence: 1, index: inspected.body.columns.find((c) => c.header === header).index });
    profile = {
      template: 'portfolio',
      sheet: { name: 'MATRIZ', headerRow: 2 },
      fields: {
        stage: ref('ETAPA'), block: ref('MANZANA'), unit: ref('LOTE'), unitState: ref('ESTADO'), totalValue: ref('VALOR TOTAL'), buyerId: ref('CEDULA'), buyerName: ref('NOMBRE'),
        phone1: ref('TELEFONO'), quotaCount: ref('NUMERO DE CUOTAS'), startDate: ref('FECHA INICIO'), quotaValue: ref('VALOR CUOTA'), notes: ref('OBSERVACIONES'),
      },
      repeated: { quotas: { start: ref('CUOTA 1'), size: 2, count: 2, parts: { paid: 0, method: 1 } } },
      notes: [ref('ZONA')],
      ignored: [],
      values: [{ field: 'unitState', key: 'libre', to: 'Disponible' }],
    };
  });
  afterAll(async () => {
    for (const { tenantId } of [org, empty].filter(Boolean)) {
      for (const Model of [ImportState, ImportSync, ImportIssue, ImportProfile, ImportSnapshot, AuditLog, Quota, Client, Contract, Lot, Counter, UserCompany, User, Company]) {
        await Model.deleteMany({ tenantId });
      }
      await Tenant.deleteMany({ _id: tenantId });
    }
    await UserAccount.deleteMany({ email: /importclose\.test$/ });
  });

  test('the list of data to complete names each problem with its row, unit and column, and no buyer', async () => {
    const res = await file('/prepared/todo', WITH_PROBLEMS, { query: '&format=xlsx' });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/PROYECTO-GIRASOLES-CLOSE-DATOS-POR-COMPLETAR-\d+[a-z]{3}\.xlsx/);
    const { Resumen: summary, 'Datos por completar': list } = sheetsOf(res.body);
    expect(summary[1][0]).toContain('hoja «MATRIZ»');
    const points = list.slice(1);
    expect(summary.find((line) => line[0] === 'Puntos pendientes')[1]).toBe(points.length);
    // First round: nothing to compare with
    expect(flat(summary)).not.toContain('CORREGIDOS');
    const of = (title) => points.filter((point) => point[3] === title);
    // The row of the client's file (the banner and the titles are rows 1 and 2) and the column by letter and title
    expect(of('Fila sin unidad').map((point) => point[4])).toEqual([4]);
    expect(of('Fecha que no se puede leer')[0].slice(4, 7)).toEqual([5, expect.stringContaining('Lote 2'), 'J · FECHA INICIO']);
    expect(of('Venta sin valor de la cuota')[0].slice(4, 7)).toEqual([6, expect.stringContaining('Lote 3'), 'K · VALOR CUOTA']);
    expect(of('Unidad repetida').map((point) => point[4])).toEqual([3, 7]);
    expect(of('Unidad vendida sin comprador').map((point) => point[4])).toEqual([8]);
    // The highest priority first, and every point says what to do
    expect(points[0][1]).toBe('Alta');
    expect(points.every((point) => point[8])).toBe(true);
    const text = flat([summary, list]);
    NAMES.forEach((name) => expect(text).not.toContain(name.split(' ')[1].toUpperCase()));
    expect(text).not.toMatch(/7100000\d/);
    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_FILE_DOWNLOAD' }).sort({ _id: -1 }).lean();
    expect(audit.details).toMatchObject({ data: 'todo', points: points.length });
  });

  test('the same list as a PDF', async () => {
    const res = await file('/prepared/todo', WITH_PROBLEMS);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/DATOS-POR-COMPLETAR-\d+[a-z]{3}\.pdf/);
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(res.body.length).toBeGreaterThan(3000);
    // A file with nothing to complete still gives its page
    const clean = await file('/prepared/todo', [unitRow(1)], { to: empty });
    expect(clean.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  test('the next list says how much was corrected and what is new', async () => {
    // Corrected: the date (and with it the sale without a start date) and the quota. New: lot 4 without the value of its quota
    const next = [...WITH_PROBLEMS];
    next[2] = unitRow(2);
    next[3] = unitRow(3);
    next.push(unitRow(4, { quota: null }));
    const figure = (summary, label) => summary.find((line) => line[0] === label)?.[1];
    const first = sheetsOf((await file('/prepared/todo', next, { query: '&format=xlsx', name: 'matriz-corregida.xlsx' })).body).Resumen;
    expect(figure(first, 'Corregidos desde la revisión anterior')).toBe(3);
    expect(figure(first, 'Nuevos')).toBe(1);
    // Asking again for the same file does not hide the progress
    const again = sheetsOf((await file('/prepared/todo', next, { query: '&format=xlsx', name: 'matriz-corregida.xlsx' })).body).Resumen;
    expect(figure(again, 'Corregidos desde la revisión anterior')).toBe(3);
    expect(figure(again, 'Nuevos')).toBe(1);
  });

  test('a project without units has nothing to export', async () => {
    const res = await send('/export/client', GOOD, { to: empty });
    expect(res.status).toBe(409);
  });

  test('the portfolio of Operix comes back in the columns, titles and words of the client', async () => {
    const imported = await send('/prepared', GOOD, { query: `&requestId=close-${stamp}` });
    expect(imported.status).toBe(200);
    expect(imported.body.summary.contractsCreated).toBe(3);
    // Operix moves on: a phone corrected in the panel and a payment the file has no column for
    const buyer = await Client.findOne({ tenantId: org.tenantId, idNumber: '71000001' });
    await Client.updateOne({ _id: buyer._id }, { $set: { phone: '3009998877', phones: ['3009998877'] } });
    const contract = await Contract.findOne({ tenantId: org.tenantId, client: buyer._id });
    await Quota.updateOne({ contract: contract._id, type: 'normal', number: 3 }, { $set: { status: 'pagado', amountPaid: 1500000 } });

    const res = await file('/export/client', GOOD);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/OPERIX-EN-TU-FORMATO-\d+[a-z]{3}\.xlsx/);
    const wb = XLSX.read(res.body, { type: 'buffer', cellDates: true });
    expect(wb.SheetNames).toEqual(['MATRIZ', 'Sobre este archivo']);
    const [banner, head, ...rows] = XLSX.utils.sheet_to_json(wb.Sheets.MATRIZ, { header: 1, defval: null });
    // The client's sheet as it keeps it: the banner, its titles in their columns and one row per unit
    expect(banner[0]).toBe('CARTERA DEL PROYECTO');
    expect(head).toEqual(HEAD);
    expect(rows).toHaveLength(5);
    const col = (title) => HEAD.indexOf(title);
    const lot1 = rows.find((row) => row[col('LOTE')] === '1' || row[col('LOTE')] === 1);
    expect(lot1[col('NOMBRE')]).toBe(NAMES[0]);
    expect(lot1[col('TELEFONO')]).toBe('3009998877');
    expect(lot1[col('VALOR TOTAL')]).toBe(30000000);
    expect(lot1[col('CUOTA 1')]).toBe(1500000);
    expect(lot1[col('METODO 1')]).toBe('Efectivo');
    expect(lot1[col('CUOTA 2')]).toBeNull();
    expect(lot1[col('FECHA INICIO')]).toBeInstanceOf(Date);
    // The words of the client's lists, not the ones of Operix
    expect(lot1[col('ESTADO')]).toBe('VENDIDO');
    const lot5 = rows.find((row) => String(row[col('LOTE')]) === '5');
    expect(lot5[col('ESTADO')]).toBe('LIBRE');
    expect(lot5[col('NOMBRE')]).toBeNull();
    // A reserved unit has no contract: its state is the one of the unit
    expect(rows.find((row) => String(row[col('LOTE')]) === '6')[col('ESTADO')]).toBe('APARTADO');
    // A column kept in the notes goes back to its own column, and the note to OBSERVACIONES
    const lot2 = rows.find((row) => String(row[col('LOTE')]) === '2');
    expect(lot2[col('ZONA')]).toBe('Norte');
    expect(lot2[col('OBSERVACIONES')]).toBe('Paga los 5');
    // What does not fit is said, not dropped in silence
    const about = flat(XLSX.utils.sheet_to_json(wb.Sheets['Sobre este archivo'], { header: 1, defval: null }));
    expect(about).toContain('1 PAGOS POR $ 1.500.000');
    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_FILE_DOWNLOAD' }).sort({ _id: -1 }).lean();
    expect(audit.details).toMatchObject({ data: 'export', units: 5, sales: 3, paymentsLeftOut: 1 });
  });

  test('the exported file reads back as what Operix has', async () => {
    const exported = (await file('/export/client', GOOD)).body;
    const res = await send('/prepare', exported, { name: 'operix-en-tu-formato.xlsx' });
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ units: 5, sales: 3 });
    // Nothing to apply: the phone changed in Operix is already in the file, and no unit comes back different
    const changed = res.body.sync.units.flatMap((unit) => unit.changes.map((change) => change.label));
    expect(changed).toEqual([]);
    expect(res.body.sync.counts).toMatchObject({ new: 0, changed: 0, careful: 0, gone: 0 });
    // Only the payment the client's format has no column for is still missing in it
    expect(res.body.sync.behind.map((item) => [item.label, item.operix])).toEqual([['Cuota 3', '$ 1.500.000']]);
  });
});
