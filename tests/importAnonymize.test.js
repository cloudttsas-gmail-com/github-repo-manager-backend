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
import { parseChoices } from '../src/services/importAnonymize.service.js';

// The import wizard, step D (planes/2026-12-18-normalizacion-en-el-importador.md): the anonymized copy
// of a file, the search for real data in it and what a project takes. Every person and number is made up.
const stamp = Date.now();
const password = 'Password123!';

const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'VALOR TOTAL', 'ASESOR', 'CEDULA ASESOR', 'CEDULA', 'NOMBRE', 'TELEFONO', 'CORREO', 'DIRECCION', 'EXPEDIDA EN',
  'NUMERO DE CUOTAS', 'FECHA INICIO', 'VALOR CUOTA', 'DIA DE PAGO', 'OBSERVACIONES', 'CUOTA 1', 'METODO 1', 'CUOTA 2', 'METODO 2'];
const NAMES = ['Rosalba Quintanilla Ibarguen', 'Evaristo Monsalve Zuluaga', 'Leonor Bustamante Echeverri', 'Anselmo Villarraga Ospina', 'Custodia Benavides Arango', 'Rosalba Quintanilla Ibarguen'];
const person = (n) => ({
  id: n === 6 ? 71000001 : 71000000 + n, name: NAMES[n - 1], phone: n === 6 ? 3125550001 : 3125550000 + n, email: n === 6 ? 'rosalba.q@correo.test' : `persona${n}@correo.test`,
  address: `Carrera ${40 + n} # 10-${20 + n} Barrio Laureles`, place: 'Envigado',
});
const unitRow = (n, change = {}) => {
  const d = {
    stage: 1, state: 'Vendido', total: 30000000, advisor: n % 2 ? 'Marcelino Arbelaez Pulgarin' : 'Hortensia Cifuentes Lopera', advisorId: n % 2 ? 43000001 : 43000002,
    ...person(n), count: 10, start: '05/01/2025', quota: 1500000, day: 5, note: 'Tipo de venta: contado', paid: [1500000, 'Efectivo', null, null], ...change,
  };
  return [d.stage, 'A', n, d.state, d.total, d.advisor, d.advisorId, d.id, d.name, d.phone, d.email, d.address, d.place, d.count, d.start, d.quota, d.day, d.note, ...d.paid];
};
// Unit 6 is a second lot of the buyer of unit 1; unit 2 has a note that names another buyer and a phone
const DAY_1 = [
  unitRow(1), unitRow(2, { note: 'Llamar a Rosalba Quintanilla al 312 555 0001 | Tipo de venta: contado' }), unitRow(3), unitRow(4, { note: 'Paga la hermana' }),
  unitRow(5, { paid: [1500000, 'Consignó Evaristo Monsalve', null, null] }), unitRow(6),
];
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'MATRIZ');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
// A response with a spreadsheet, as rows of { title: value }
const binary = (res, callback) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};
const rowsOf = (buffer) => {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null });
};
const textOf = (rows) => JSON.stringify(rows).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

describe('Import wizard: the anonymized copy', () => {
  let org;
  let real;
  let profile;
  const register = async (label) => {
    const res = await request(app).post('/api/auth/register').send({
      name: `Owner ${label}`, fullName: `Owner ${label}`, email: `owner.${label}.${stamp}@importanon.test`, password, confirmPassword: password,
      tenantName: `Tenant ${label} ${stamp}`, companyName: `Company ${label} ${stamp}`,
    });
    return { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
  };
  const url = (path, query = '', to = org) => `/api/import${path}?companyId=${to.companyId}${query}`;
  const send = (path, rows, { query = '', choices, selection, to = org } = {}) => {
    const req = request(app).post(url(path, query, to)).set('Authorization', `Bearer ${to.token}`).field('profile', JSON.stringify(profile));
    if (choices) req.field('anonymize', JSON.stringify(choices));
    if (selection) req.field('selection', JSON.stringify(selection));
    return req.attach('file', book(rows), 'matriz.xlsx');
  };
  const download = (rows, options = {}) => send('/prepared/download', rows, { query: '&data=anonymized', ...options }).buffer().parse(binary);
  const status = async (to = org) => (await request(app).get(url('/anonymize', '', to)).set('Authorization', `Bearer ${to.token}`)).body;
  let run = 0;
  const requestId = () => `&requestId=anon-${stamp}-${run++}`;

  beforeAll(async () => {
    org = await register('copy');
    real = await register('real');
    const inspected = await request(app).post(url('/inspect')).set('Authorization', `Bearer ${org.token}`).attach('file', book(DAY_1), 'matriz.xlsx');
    const ref = (header) => ({ header, occurrence: 1, index: inspected.body.columns.find((c) => c.header === header).index });
    profile = {
      template: 'portfolio',
      sheet: { name: inspected.body.sheet, headerRow: inspected.body.headerRow },
      fields: {
        stage: ref('ETAPA'), block: ref('MANZANA'), unit: ref('LOTE'), unitState: ref('ESTADO'), totalValue: ref('VALOR TOTAL'), advisorName: ref('ASESOR'), advisorId: ref('CEDULA ASESOR'),
        buyerId: ref('CEDULA'), buyerName: ref('NOMBRE'), phone1: ref('TELEFONO'), email: ref('CORREO'), address: ref('DIRECCION'), idPlace: ref('EXPEDIDA EN'),
        quotaCount: ref('NUMERO DE CUOTAS'), startDate: ref('FECHA INICIO'), quotaValue: ref('VALOR CUOTA'), paymentDay: ref('DIA DE PAGO'), notes: ref('OBSERVACIONES'),
      },
      repeated: { quotas: { start: ref('CUOTA 1'), size: 2, count: 2, parts: { paid: 0, method: 1 } } },
      notes: [],
      ignored: [],
    };
  });
  afterAll(async () => {
    for (const { tenantId } of [org, real].filter(Boolean)) {
      for (const Model of [ImportState, ImportSync, ImportIssue, ImportProfile, ImportSnapshot, AuditLog, Quota, Client, Contract, Lot, Counter, UserCompany, User, Company]) {
        await Model.deleteMany({ tenantId });
      }
      await Tenant.deleteMany({ _id: tenantId });
    }
    await UserAccount.deleteMany({ email: /importanon\.test$/ });
  });

  test('the choices are checked, and whatever is missing takes its default', () => {
    expect(parseChoices(undefined)).toEqual({ names: 'invented', ids: 'invented', phones: 'invented', emails: 'invented', places: 'placeholder', advisors: 'invented', notes: 'categories' });
    expect(parseChoices('{"phones":"test","testPhone":"+57 312 555 0199"}').testPhone).toBe('3125550199');
    expect(() => parseChoices({ phones: 'test', testPhone: '12345' })).toThrow(/celular de pruebas/);
    expect(() => parseChoices({ emails: 'test' })).toThrow(/correo de pruebas/);
    expect(() => parseChoices({ names: 'whatever' })).toThrow(/no tiene esa opción/);
    expect(() => parseChoices('{not json')).toThrow(/no se pueden leer/);
  });

  test('an empty project takes either kind of data, and the options come with their defaults', async () => {
    const body = await status();
    expect(body.project).toEqual({ data: 'empty', canUploadAnonymized: true, reason: '', locked: false });
    expect(body.options.map((o) => o.key)).toEqual(['names', 'ids', 'phones', 'emails', 'places', 'advisors', 'notes']);
    expect(body.choices.names).toBe('invented');
    expect(body.canDownloadReal).toBe(true);
  });

  test('the preview says how much is replaced, shows a few rows and finds no real data', async () => {
    const res = await send('/anonymize/preview', DAY_1);
    expect(res.status).toBe(200);
    expect(res.body.verification).toMatchObject({ ok: true, found: 0, leaks: [] });
    expect(res.body.verification.checked).toBeGreaterThan(15);
    expect(res.body.counts).toMatchObject({ names: 6, ids: 6, phones: 6, emails: 6, places: 12, advisors: 12 });
    // The note that names a buyer and the one written by hand: two notes replaced
    expect(res.body.counts.notes).toBe(2);
    expect(res.body.people).toBe(5);
    const first = res.body.sample[0];
    expect(first.items.find((i) => i.column === 'NOMBRE')).toMatchObject({ before: NAMES[0] });
    expect(first.items.find((i) => i.column === 'NOMBRE').after).toMatch(/^\S+ (Prueba|Ejemplo|Demo|Ficticio|Muestra|Ensayo) \d{3}$/);
  });

  test('the copy keeps lots, amounts, dates and states, and no personal datum of the file', async () => {
    const res = await download(DAY_1);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/-PRUEBA-\d{1,2}[a-z]{3}\.xlsx"$/);
    const rows = rowsOf(res.body);
    expect(rows).toHaveLength(6);
    const text = textOf(rows);
    ['QUINTANILLA', 'MONSALVE', 'BUSTAMANTE', 'VILLARRAGA', 'BENAVIDES', 'ARBELAEZ', 'CIFUENTES', '7100000', '4300000', '312555', '5550001', 'CORREO.TEST', 'LAURELES', 'ENVIGADO', 'HERMANA']
      .forEach((secret) => expect(text).not.toContain(secret));
    rows.forEach((row, i) => {
      expect(row.LOTE).toBe(String(i + 1));
      expect(row['VALOR TOTAL']).toBe(30000000);
      expect(row['VALOR CUOTA']).toBe(1500000);
      expect(row['ESTADO DEL LOTE']).toBe('Vendido');
      expect(row['FECHA INICIO CUOTAS']).toBe('05/01/2025');
      expect(String(row.CEDULA)).toMatch(/^[1-9]\d{7}$/);
      expect(String(row['TELEFONO N1'])).toMatch(/^3[0-5]\d{8}$/);
      expect(row['CORREO ELECTRONICO']).toMatch(/^comprador\d{6}@ejemplo\.invalid$/);
      expect(row['LUGAR DE EXPEDICIÓN']).toBe('Ciudad de prueba');
      expect(row['DIRECCIÓN']).toMatch(/^Dirección de prueba \d+$/);
      expect(row.ASESOR).toMatch(/^Asesor /);
    });
    // The same buyer in two lots is the same invented person; the category of the client stays and the notes go
    expect(rows[5].NOMBRE).toBe(rows[0].NOMBRE);
    expect(rows[5].CEDULA).toBe(rows[0].CEDULA);
    expect(new Set(rows.map((r) => r.CEDULA)).size).toBe(5);
    expect(rows[0].OBSERVACIONES).toBe('Tipo de venta: contado');
    expect(rows[1].OBSERVACIONES).toMatch(/^Nota de prueba \d+ \| Tipo de venta: contado$/);
    expect(rows[3].OBSERVACIONES).toMatch(/^Nota de prueba \d+$/);
    const methods = Object.keys(rows[0]).filter((key) => /M[ÉE]TODO/i.test(key));
    expect(methods.length).toBeGreaterThan(0);
    expect(rows[0][methods[0]]).toBe('Efectivo');
    expect(rows[4][methods[0]]).toBeNull();

    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_FILE_DOWNLOAD' }).sort({ _id: -1 }).lean();
    expect(audit.details).toMatchObject({ data: 'anonymized', rows: 6, keptReal: [] });
    expect(JSON.stringify(audit.details)).not.toMatch(/Quintanilla|71000001/);
  });

  test('the same person gets the same invented data in every file of the project, and a datum that changes, changes', async () => {
    const first = rowsOf((await download(DAY_1)).body);
    const again = rowsOf((await download(DAY_1)).body);
    expect(again).toEqual(first);
    // The next day: a new buyer, and the buyer of unit 3 changed their phone
    const newcomer = unitRow(7, { id: 71000077, name: 'Fulgencio Restrepo Idarraga', phone: 3125550077, email: 'persona77@correo.test' });
    const next = rowsOf((await download([...DAY_1.slice(0, 2), unitRow(3, { phone: 3125559999 }), ...DAY_1.slice(3), newcomer])).body);
    [0, 1, 3, 4, 5].forEach((i) => expect(next[i]).toEqual(first[i]));
    expect(next[2]).toEqual({ ...first[2], 'TELEFONO N1': next[2]['TELEFONO N1'] });
    expect(next[2]['TELEFONO N1']).not.toBe(first[2]['TELEFONO N1']);
    expect(next[6].NOMBRE).not.toBe(first[0].NOMBRE);
    // Another project: other invented data for the same people
    const other = rowsOf((await download(DAY_1, { to: real })).body);
    expect(other[0].CEDULA).not.toBe(first[0].CEDULA);
    expect(other[0]['VALOR TOTAL']).toBe(first[0]['VALOR TOTAL']);
  });

  test('an invented datum never reads as a real one of the file', async () => {
    // Buyers named like the invented names, and IDs short enough to hide inside an invented phone
    const firsts = ['Ana', 'Luis', 'Carmen', 'Jorge', 'Paula', 'Andrés', 'Diana', 'Felipe', 'Laura', 'Mateo', 'Sofía', 'Camilo',
      'Lucía', 'Simón', 'Elena', 'Tomás', 'Marta', 'Julián', 'Irene', 'Samuel', 'Clara', 'Emilio', 'Nora', 'Pablo'];
    const rows = firsts.map((first, i) => unitRow(i + 1, {
      id: 1000000 + i * 37, name: `${first} Ejemplo Prueba Demo`, phone: 3105550100 + i, email: `otro${i}@correo.test`,
      address: `Calle ${i + 1} # ${i + 2}-${i + 10}`, advisor: `Asesor ${first} Ensayo`, advisorId: 2000000 + i,
    }));
    const res = await send('/anonymize/preview', rows);
    expect(res.body.verification).toMatchObject({ ok: true, found: 0 });
    expect(res.body.counts.names).toBe(24);
  });

  test('each kind of datum follows its choice', async () => {
    const choices = { names: 'initials', ids: 'keep', phones: 'test', testPhone: '3125550199', emails: 'empty', places: 'empty', advisors: 'keep', notes: 'empty' };
    const preview = await send('/anonymize/preview', DAY_1, { choices });
    expect(preview.body.kept).toEqual(['Cédulas', 'Asesores (nombre y cédula)']);
    expect(preview.body.verification.ok).toBe(true);
    const rows = rowsOf((await download(DAY_1, { choices })).body);
    expect(rows[0]).toMatchObject({
      NOMBRE: 'R. Q. I.', CEDULA: '71000001', 'TELEFONO N1': '3125550199', 'CORREO ELECTRONICO': null, 'DIRECCIÓN': null, 'LUGAR DE EXPEDICIÓN': null,
      ASESOR: 'Marcelino Arbelaez Pulgarin', OBSERVACIONES: null,
    });
    expect((await send('/anonymize/preview', DAY_1, { choices: { phones: 'test' } })).status).toBe(400);
  });

  test('a copy that still carries a real datum is not delivered, and the answer names the column and the rows', async () => {
    // The stage of unit 3 was written with the name of its buyer: a column nobody anonymizes
    const rows = [...DAY_1.slice(0, 2), unitRow(3, { stage: 'Etapa de Leonor Bustamante' }), ...DAY_1.slice(3)];
    const preview = await send('/anonymize/preview', rows);
    expect(preview.body.verification).toMatchObject({ ok: false, found: 1, leaks: [{ column: 'ETAPA', count: 1, rows: [4] }] });
    const res = await send('/prepared/download', rows, { query: '&data=anonymized' });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/todavía trae datos reales/);
    expect(res.body.data.verification.leaks[0]).toMatchObject({ column: 'ETAPA', rows: [4] });
    const upload = await send('/prepared', rows, { query: `&data=anonymized${requestId()}` });
    expect(upload.status).toBe(422);
    expect(await Contract.countDocuments({ companyId: org.companyId })).toBe(0);
  });

  test('a project with real buyers does not take anonymized data', async () => {
    const res = await send('/prepared', DAY_1, { query: requestId(), to: real });
    expect(res.status).toBe(200);
    expect(res.body.data).toBe('real');
    const body = await status(real);
    expect(body.project).toMatchObject({ data: 'real', canUploadAnonymized: false, locked: false });
    expect(body.project.reason).toMatch(/compradores reales/);
    const refused = await send('/sync', DAY_1, { query: `&data=anonymized${requestId()}`, to: real, selection: { mode: 'all', units: [] } });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/compradores reales/);
    expect(await Client.countDocuments({ companyId: real.companyId, name: NAMES[1] })).toBe(1);
    // Its anonymized copy can still be downloaded
    expect((await download(DAY_1, { to: real })).status).toBe(200);
  });

  test('anonymized data goes into an empty project, which from then on is a project of tests', async () => {
    const res = await send('/prepared', DAY_1, { query: `&data=anonymized${requestId()}` });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: 'anonymized', anonymized: { verification: { ok: true, found: 0 } } });
    const clients = await Client.find({ companyId: org.companyId }).lean();
    expect(clients).toHaveLength(5);
    const saved = textOf(clients.map(({ name, idNumber, phone, email, address }) => ({ name, idNumber, phone, email, address })));
    ['QUINTANILLA', 'MONSALVE', '7100000', '312555', 'CORREO.TEST', 'LAURELES'].forEach((secret) => expect(saved).not.toContain(secret));
    const photos = textOf(await ImportSnapshot.find({ companyId: org.companyId }).lean());
    ['QUINTANILLA', '71000001', 'LAURELES'].forEach((secret) => expect(photos).not.toContain(secret));
    const state = await ImportState.findOne({ companyId: org.companyId }).select('+key').lean();
    expect(state).toMatchObject({ data: 'anonymized', anonymize: { names: 'invented' } });
    expect(state.key).toMatch(/^[0-9a-f]{64}$/);
    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_PORTFOLIO' }).lean();
    expect(audit.details).toMatchObject({ wizard: true, data: 'anonymized' });
    const body = await status();
    expect(body.project).toMatchObject({ data: 'anonymized', canUploadAnonymized: true, locked: true });
    expect(JSON.stringify(body)).not.toContain(state.key);
  });

  test('the next real file of a project of tests is compared anonymized: only what changed shows', async () => {
    // The same file: nothing changed, although no option is sent
    const same = await send('/prepare', DAY_1);
    expect(same.body.anonymize).toMatchObject({ project: 'anonymized', locked: true, applied: true, verification: { ok: true } });
    expect(same.body.sync).toMatchObject({ mode: 'sync' });
    expect(same.body.sync.units).toHaveLength(0);
    expect(textOf(same.body.preview)).not.toContain('QUINTANILLA');
    // The buyer of unit 3 changed their phone
    const rows = [...DAY_1.slice(0, 2), unitRow(3, { phone: 3125559999 }), ...DAY_1.slice(3)];
    const changed = (await send('/prepare', rows)).body.sync;
    expect(changed.units).toHaveLength(1);
    expect(changed.units[0].changes.map((c) => c.label)).toEqual(['Teléfonos']);
    expect(textOf(changed)).not.toContain('312555');
    const selection = { mode: 'changes', units: changed.units.map((u) => ({ key: u.key, token: u.token, decisions: {} })) };
    const applied = await send('/sync', rows, { selection, query: requestId() });
    expect(applied.status).toBe(200);
    expect(applied.body.sync.counts.fields).toBe(1);
    expect((await ImportSync.findOne({ companyId: org.companyId }).sort({ at: -1 }).lean()).data).toBe('anonymized');
    expect(await Client.countDocuments({ companyId: org.companyId, phone: /9999/ })).toBe(0);
    // Real data is refused, and so are other choices: the ones of the project stay in force
    const asReal = await send('/prepare', rows, { query: '&data=real' });
    expect(asReal.status).toBe(409);
    expect(asReal.body.message).toMatch(/proyecto es de pruebas/);
    const others = (await send('/prepare', rows, { choices: { names: 'initials' } })).body.sync;
    expect(others.units).toHaveLength(0);
  });
});
