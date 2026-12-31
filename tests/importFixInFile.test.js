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
import ImportSync from '../src/models/ImportSync.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import Quota from '../src/models/Quota.js';

// Correcting an import in the project's own spreadsheet (planes/2026-12-28-corregir-importacion-desde-excel.md):
// the list of what is left, and what the corrected file changes. Every person and number is made up.
const stamp = Date.now();
const password = 'Password123!';
const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'VALOR TOTAL', 'DOCUMENTO CLIENTE', 'NOMBRE', 'TELEFONO', 'CORREO', 'NUMERO DE CUOTAS', 'FECHA INICIO', 'VALOR CUOTA', 'DIA DE PAGO', 'CUOTA 1', 'CUOTA 2', 'CUOTA 3'];
const PEOPLE = ['Ana Prueba Rojas', 'Bruno Ensayo Mesa', 'Carla Ficticia Duarte', 'Darío Inventado Peña', 'Elena Supuesta Cano', 'Fabio Imaginario Luna', 'Gloria Simulada Vega', 'Hugo Postizo Marín',
  'Irene Muestra Solano', 'Jorge Ejemplo Quiroz', 'Karen Modelo Tovar', 'Luis Demo Barrera',
  'Luz Marina Prueba Ruiz', 'Luz Maria Prueba Ruiz', 'Mario Reserva Pinto', 'Nora Ensayo Lara'];
const unitRow = (n, change = {}) => {
  const d = {
    state: 'Vendido', total: 10000000, id: 71000000 + n * 1111, name: PEOPLE[n - 1], phone: 3105551000 + n, email: `fix${n}@example.test`, count: 10, start: '05/01/2026', quota: 1000000, day: 5,
    paid: [1000000, null, null], ...change,
  };
  return [1, 'F', n, d.state, d.total, d.id, d.name, d.phone, d.email, d.count, d.start, d.quota, d.day, ...d.paid];
};
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'MATRIZ');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const binary = (response, done) => {
  const chunks = [];
  response.on('data', (chunk) => chunks.push(chunk));
  response.on('end', () => done(null, Buffer.concat(chunks)));
};
const SHARED = 71990000;

// One mistake per unit
const WRONG = {
  1: { id: null }, // no cédula
  2: { id: null, start: null }, // no cédula and no start date
  3: { id: 71003339 }, // a digit of the cédula is wrong
  4: { id: SHARED }, // the cédula of 5, another person
  5: { id: SHARED },
  6: { phone: 12345 },
  7: {}, // same buyer in 7 and 8, with the same wrong cédula
  8: { name: PEOPLE[6], id: 71000000 + 7 * 1111, phone: 3105551007, email: 'fix7@example.test' },
  9: { name: PEOPLE[8], id: 71009998 }, // the same person as 10, typed twice
  10: { name: PEOPLE[8], id: 71009999, phone: 3105551009, email: 'fix9@example.test' },
  11: {},
  12: {},
  13: { id: 52700111 }, // 13 and 14: two people with almost the same name
  14: { id: 1030444222 },
  15: { state: 'Apartado', paid: [null, null, null] },
  16: { id: null },
};
const fileWith = (changes = {}) => Object.keys(WRONG).map(Number).map((n) => unitRow(n, { ...WRONG[n], ...changes[n] }));

describe('Correcting an import in the spreadsheet', () => {
  let org;
  let profile;
  let run = 0;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const url = (path, query = '') => `/api${path}?companyId=${org.companyId}${query}`;
  const send = (path, rows, { query = '', selection } = {}) => {
    const req = auth(request(app).post(url(path, query))).field('profile', JSON.stringify(profile));
    if (selection) req.field('selection', JSON.stringify(selection));
    return req.attach('file', book(rows), 'matriz.xlsx');
  };
  const prepare = async (rows) => (await send('/import/prepare', rows)).body.sync;
  const unitOf = (list, n) => list.units.find((u) => u.unit.endsWith(`Lote ${n}`));
  /** Uploads the file and applies the units named (every one without `only`) */
  const upload = async (rows, only) => {
    const diff = await prepare(rows);
    const units = diff.units.filter((u) => !only || only.some((n) => u.unit.endsWith(`Lote ${n}`))).map((u) => ({ key: u.key, token: u.token, decisions: {} }));
    const res = await send('/import/sync', rows, { selection: { mode: 'changes', units }, query: `&requestId=fix-${stamp}-${run++}` });
    expect(res.status).toBe(200);
    return { diff, ...res.body.sync };
  };
  const saleOf = async (n) => {
    const lot = await Lot.findOne({ companyId: org.companyId, lotNumber: String(n) }).lean();
    const contracts = await Contract.find({ companyId: org.companyId, lot: lot._id, status: { $ne: 'TERMINADO' } }).populate('client').lean();
    expect(contracts).toHaveLength(1);
    const [contract] = contracts;
    return { contract, client: contract.client, quotas: await Quota.find({ contract: contract._id }).sort({ number: 1 }).lean() };
  };
  const problemsOf = async () => {
    const res = await auth(request(app).get(url('/import-review/rows', '&limit=100')));
    return Object.fromEntries(res.body.data.map((row) => [Number(row.lot.match(/(\d+)$/)[1]), row.problems.map((p) => p.key)]));
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner fix', fullName: 'Owner fix', email: `owner.${stamp}@importfix.test`, password, confirmPassword: password, tenantName: `Tenant fix ${stamp}`, companyName: `Company fix ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
    const inspected = await auth(request(app).post(url('/import/inspect'))).attach('file', book(fileWith()), 'matriz.xlsx');
    const ref = (header) => ({ header, occurrence: 1, index: inspected.body.columns.find((c) => c.header === header).index });
    profile = {
      template: 'portfolio',
      sheet: { name: inspected.body.sheet, headerRow: inspected.body.headerRow },
      fields: {
        stage: ref('ETAPA'), block: ref('MANZANA'), unit: ref('LOTE'), unitState: ref('ESTADO'), totalValue: ref('VALOR TOTAL'), buyerId: ref('DOCUMENTO CLIENTE'), buyerName: ref('NOMBRE'),
        phone1: ref('TELEFONO'), email: ref('CORREO'), quotaCount: ref('NUMERO DE CUOTAS'), startDate: ref('FECHA INICIO'), quotaValue: ref('VALOR CUOTA'), paymentDay: ref('DIA DE PAGO'),
      },
      repeated: { quotas: { start: ref('CUOTA 1'), size: 1, count: 3, parts: { paid: 0 } } },
      notes: [],
      ignored: [],
    };
    expect((await auth(request(app).put(url('/import/profile'))).send(profile)).status).toBe(200);
    expect((await send('/import/prepared', fileWith(), { query: `&requestId=first-${stamp}` })).status).toBe(200);
  });
  afterAll(async () => {
    const own = { tenantId: org?.tenantId };
    for (const Model of [ImportSync, ImportIssue, ImportProfile, ImportSnapshot, AuditLog, PaymentAttempt, Quota, Client, Contract, Lot, Counter, UserCompany, User, Company]) await Model.deleteMany(own);
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ email: /importfix\.test$/ });
  });

  test('the list says the row and the column of the client\'s own file, without any buyer\'s data', async () => {
    const res = await auth(request(app).get(url('/import-review/todo'))).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/PENDIENTES/);
    const workbook = XLSX.read(res.body, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets['Datos por completar']);
    const of = (title) => rows.filter((row) => row.Problema === title).map((row) => [row['Fila en tu archivo'], row['Columna en tu archivo']]);
    expect(of('Sin cédula')).toEqual([[2, 'DOCUMENTO CLIENTE'], [3, 'DOCUMENTO CLIENTE'], [17, 'DOCUMENTO CLIENTE']]);
    expect(of('Sin celular válido')).toEqual([[7, 'TELEFONO']]);
    expect(of('Sin fecha de inicio de cuotas')).toEqual([[3, 'FECHA INICIO']]);
    expect(of('Una cédula con dos nombres').map(([row]) => row)).toEqual([5, 6]);
    expect(of('Mismo nombre y cédula casi igual').map(([row]) => row)).toEqual([10, 11]);
    const everything = JSON.stringify(workbook.SheetNames.map((name) => XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1 })));
    PEOPLE.forEach((name) => expect(everything).not.toContain(name));
    expect(everything).not.toMatch(/7100\d{4}|71990000|12345|SIN_CEDULA|@example/);
    expect((await request(app).get(url('/import-review/todo'))).status).toBe(401);
  });

  test('the rows to correct are downloaded whole with the filter of the list, and come back without a profile', async () => {
    const download = (query) => auth(request(app).get(url('/import-review/rows/file', query))).buffer(true).parse(binary);
    const res = await download('&level=critical');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/POR-CORREGIR/);
    const listed = (await auth(request(app).get(url('/import-review/rows', '&level=critical&limit=100')))).body.data;
    const workbook = XLSX.read(res.body, { type: 'buffer' });
    const sheet = workbook.Sheets['Filas por corregir'];
    const [header, ...rows] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
    const at = (title) => header.indexOf(title);
    const lots = rows.map((row) => Number(row[at('LOTE')])).sort((a, b) => a - b);
    expect(lots).toEqual(listed.map((row) => Number(row.lot.match(/(\d+)$/)[1])).sort((a, b) => a - b));
    expect(lots.length).toBeLessThan(Object.keys(WRONG).length);
    const six = rows.find((row) => Number(row[at('LOTE')]) === 6);
    expect(six[at('QUÉ CORREGIR')]).toMatch(/celular/);
    expect(six[at('FILA EN TU EXCEL')]).toBe(7);
    expect([six[at('NOMBRE')], six[at('CUOTA #1')], six[at('ESTADO DEL LOTE')]]).toEqual([PEOPLE[5], 1000000, 'Vendido']);
    expect(sheet[XLSX.utils.encode_cell({ r: rows.indexOf(six) + 1, c: at('FECHA INICIO CUOTAS') })].w).toBe('05/01/2026');

    // The wizard reads it as it is, and the profile of the client's own file stays
    const upload = async (cells) => {
      const back = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(back, cells, 'Filas por corregir');
      const buffer = XLSX.write(back, { type: 'buffer', bookType: 'xlsx' });
      const read = (await auth(request(app).post(url('/import/inspect'))).attach('file', buffer, 'filas.xlsx')).body;
      const { mapping, ...seen } = read.profile;
      if (!seen.matches) return { seen };
      const ref = (index) => { const c = read.columns.find((x) => x.index === index); return { header: c.header, occurrence: c.occurrence, index }; };
      const own = {
        template: 'portfolio', sheet: seen.sheet, values: [], notes: [], ignored: mapping.ignored.map(ref),
        fields: Object.fromEntries(Object.entries(mapping.fields).map(([key, index]) => [key, ref(index)])),
        repeated: Object.fromEntries(Object.entries(mapping.repeated).map(([key, block]) => [key, { ...block, start: ref(block.start) }])),
      };
      const call = (path, query = '') => auth(request(app).post(url(path, query))).field('profile', JSON.stringify(own));
      return { seen, sync: (await call('/import/prepare').attach('file', buffer, 'filas.xlsx')).body.sync, apply: (selection) => call('/import/sync', `&requestId=rows-${stamp}`).field('selection', JSON.stringify(selection)).attach('file', buffer, 'filas.xlsx') };
    };
    const untouched = await upload(sheet);
    expect(untouched.seen).toMatchObject({ matches: true, reviewRows: true });
    expect(untouched.sync.counts).toMatchObject({ new: 0, changed: 0, careful: 0, same: lots.length });

    // A file given out before the column of the document type existed is still read as it is
    const older = await upload(XLSX.utils.aoa_to_sheet([header, ...rows].map((row) => row.filter((_, i) => i !== at('TIPO DE DOCUMENTO')))));
    expect(at('TIPO DE DOCUMENTO')).toBeGreaterThan(0);
    expect(older.seen).toMatchObject({ matches: true, reviewRows: true });
    expect(older.sync.counts).toMatchObject({ new: 0, changed: 0, careful: 0, same: lots.length });

    // Corrected there, only that lot changes: the ones that are not in the file stay as they were
    const others = async () => JSON.stringify(await Promise.all([Contract, Quota, PaymentAttempt, Lot].map((Model) => Model.find({ companyId: org.companyId }).sort({ _id: 1 }).lean())));
    const before = await others();
    six[at('TELEFONO N1')] = 3105551006;
    const fixed = await upload(XLSX.utils.aoa_to_sheet([header, ...rows]));
    expect(fixed.sync.units).toHaveLength(1);
    const applied = await fixed.apply({ mode: 'changes', units: fixed.sync.units.map((u) => ({ key: u.key, token: u.token, decisions: {} })) });
    expect(applied.body.sync.counts).toMatchObject({ fields: 1, rows: 0, skipped: 0 });
    expect((await saleOf(6)).client.phone).toBe('3105551006');
    expect(await others()).toBe(before);
    expect((await problemsOf())[6] || []).not.toContain('no_phone');
    WRONG[6] = {};
    const own = (await auth(request(app).get(url('/import/profile')))).body.profile;
    expect(own).toMatchObject({ version: 1, sheet: { name: 'MATRIZ' } });

    // Without one of its columns it goes through the wizard like any other file
    expect((await upload(XLSX.utils.aoa_to_sheet([header, ...rows].map((row) => row.slice(0, -1))))).seen.matches).toBe(false);

    // A plan with a payment of Operix is corrected in its contract, and the file says so
    const { contract, client, quotas } = await saleOf(2);
    const attempt = await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: client._id, quotas: [{ quotaId: quotas[1]._id, amount: 1 }], amount: 1, banco: 'Banco de prueba', paymentMethod: 'Transferencia',
      fechaPago: new Date(), status: 'PENDIENTE',
    });
    const two = XLSX.read((await download('&problem=no_start_date')).body, { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json(two.Sheets['Filas por corregir']).map((row) => row['QUÉ CORREGIR'])).toEqual([expect.stringMatching(/1 pago registrado en Operix: el plan de pagos se corrige desde su contrato/)]);
    await PaymentAttempt.deleteOne({ _id: attempt._id });

    expect((await download('&q=nadie-con-este-nombre')).status).toBe(409);
    expect((await request(app).get(url('/import-review/rows/file'))).status).toBe(401);
    // Without the photo of the import there are no rows to give
    const photos = await ImportSnapshot.find({ companyId: org.companyId }).lean();
    await ImportSnapshot.deleteMany({ companyId: org.companyId });
    const without = await download('&level=critical');
    expect([without.status, JSON.parse(without.body).message]).toEqual([409, expect.stringMatching(/línea base/)]);
    await ImportSnapshot.insertMany(photos);
  });

  test('a cédula that was missing is written, and the same row corrects its plan', async () => {
    const file = fileWith({ 1: { id: 71001111 }, 2: { id: 71002222, start: '05/02/2026' } });
    const before = [await saleOf(1), await saleOf(2)];
    const { diff, counts } = await upload(file);
    expect(diff.counts).toMatchObject({ changed: 2, careful: 0 });
    expect(unitOf(diff, 1).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'clean', after: '71001111', operix: '' })]);
    expect(unitOf(diff, 2)).toMatchObject({ apply: 'row' });
    expect(counts).toMatchObject({ skipped: 0, pending: 0 });
    const [one, two] = [await saleOf(1), await saleOf(2)];
    expect(one.client).toMatchObject({ idNumber: '71001111', name: PEOPLE[0] });
    expect(String(one.client._id)).toBe(String(before[0].client._id));
    expect(two.client.idNumber).toBe('71002222');
    expect(String(two.contract._id)).toBe(String(before[1].contract._id));
    expect(two.contract.startDate.toISOString().slice(0, 10)).toBe('2026-02-05');
    expect(two.quotas[0]).toMatchObject({ amountPaid: 1000000, status: 'pagado' });
    const left = await problemsOf();
    expect(left[1] || []).not.toContain('no_id');
    expect(left[2] || []).not.toEqual(expect.arrayContaining(['no_id']));
    expect(left[2] || []).not.toEqual(expect.arrayContaining(['no_start_date']));
    expect((await prepare(file)).counts).toMatchObject({ changed: 0, careful: 0 });
    WRONG[1] = { id: 71001111 };
    WRONG[2] = { id: 71002222, start: '05/02/2026' };
  });

  test('a corrected cédula stays on the same buyer; one of another person is never guessed', async () => {
    const { client } = await saleOf(3);
    const taken = await prepare(fileWith({ 3: { id: 71001111 } }));
    expect(unitOf(taken, 3)).toMatchObject({ bucket: 'careful', changes: [expect.objectContaining({ id: 'buyerId', status: 'manual', note: expect.stringMatching(/ya es de otro comprador/) })] });
    const sold = await prepare(fileWith({ 3: { id: 71003333, name: 'Marta Distinta Osorio' } }));
    expect(unitOf(sold, 3).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'manual', note: expect.stringMatching(/cesión/) })]);
    const erased = await prepare(fileWith({ 3: { id: 71003333, name: null } }));
    expect(unitOf(erased, 3).changes[0]).toMatchObject({ id: 'buyerId', status: 'manual' });

    await upload(fileWith({ 3: { id: 71003333, phone: 3105559933 } }));
    const three = await saleOf(3);
    expect(three.client).toMatchObject({ idNumber: '71003333', phone: '3105559933' });
    expect(String(three.client._id)).toBe(String(client._id));
    WRONG[3] = { id: 71003333, phone: 3105559933 };
  });

  test('two people with one cédula: the corrected row gets its own buyer, with the data of the row', async () => {
    expect(String((await saleOf(4)).client._id)).toBe(String((await saleOf(5)).client._id));
    expect((await problemsOf())[4]).toContain('shared_id');
    await upload(fileWith({ 4: { id: 71004444 } }));
    const [four, five] = [await saleOf(4), await saleOf(5)];
    expect(four.client).toMatchObject({ idNumber: '71004444', name: PEOPLE[3], phone: '3105551004', email: 'fix4@example.test' });
    expect(five.client).toMatchObject({ idNumber: String(SHARED), name: PEOPLE[4] });
    expect(await PaymentAttempt.countDocuments({ contractId: four.contract._id, clientId: four.client._id })).toBe(1);
    expect((await problemsOf())[4] || []).not.toContain('shared_id');
    WRONG[4] = { id: 71004444 };
  });

  test('a buyer with two units: both rows correct the buyer, one row moves only its contract', async () => {
    const { client } = await saleOf(7);
    await Client.updateOne({ _id: client._id }, { $set: { address: 'Calle inventada 1', contactConsent: { status: 'baja' }, noticeExclusions: [{ notice: 'all', mode: 'both', reason: 'Lo pidió', at: new Date() }] } });
    await upload(fileWith({ 7: { id: 71077777 } }));
    const [seven, eight] = [await saleOf(7), await saleOf(8)];
    // The same person: what Operix knows of them goes along, their opt-out included
    expect(seven.client).toMatchObject({ idNumber: '71077777', address: 'Calle inventada 1', contactConsent: expect.objectContaining({ status: 'baja' }), noticeExclusions: [expect.objectContaining({ notice: 'all' })] });
    expect(eight.client.idNumber).toBe('71007777');
    WRONG[7] = { id: 71077777 };

    // The row that was left is corrected too: the two records become one
    await upload(fileWith({ 8: { id: 71077777 } }));
    expect(String((await saleOf(8)).client._id)).toBe(String((await saleOf(7)).client._id));
    expect(await Client.countDocuments({ companyId: org.companyId, idNumber: { $in: ['71007777', '71077777'] } })).toBe(1);
    WRONG[8].id = 71077777;

    // And both rows at once keep the record
    const { client: kept } = await saleOf(7);
    await upload(fileWith({ 7: { id: 71088888 }, 8: { id: 71088888 } }));
    expect(String((await saleOf(7)).client._id)).toBe(String(kept._id));
    expect((await saleOf(8)).client.idNumber).toBe('71088888');
    WRONG[7] = { id: 71088888 };
    WRONG[8].id = 71088888;
  });

  test('an opt-out follows a contract to the record the same person already had', async () => {
    const own = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: PEOPLE[6], idNumber: '71099990' });
    await upload(fileWith({ 7: { id: 71099990 } }));
    expect((await saleOf(7)).client).toMatchObject({ _id: own._id, contactConsent: expect.objectContaining({ status: 'baja' }), noticeExclusions: [expect.objectContaining({ notice: 'all' })] });
    expect((await saleOf(8)).client.idNumber).toBe('71088888');
    WRONG[7] = { id: 71099990 };
  });

  test('one person typed with two cédulas becomes one buyer', async () => {
    expect((await problemsOf())[9]).toContain('same_name');
    await upload(fileWith({ 9: { id: 71009999 } }));
    expect(String((await saleOf(9)).client._id)).toBe(String((await saleOf(10)).client._id));
    expect((await problemsOf())[9] || []).not.toContain('same_name');
    WRONG[9].id = 71009999;
  });

  test('an emptied cell clears nothing, not even with another change of the plan in its row', async () => {
    const start = (await saleOf(11)).contract.startDate;
    expect((await prepare(fileWith({ 11: { start: null } }))).counts).toMatchObject({ changed: 0, careful: 0 });
    const both = fileWith({ 11: { start: null, day: 15 } });
    expect(unitOf(await prepare(both), 11).changes).toEqual([expect.objectContaining({ id: 'paymentDay', status: 'manual', note: expect.stringMatching(/quedó sin fecha de inicio de cuotas/) })]);
    await upload(both);
    expect((await saleOf(11)).contract.startDate).toEqual(start);
    expect((await saleOf(11)).contract.paymentDay).toBe(5);
    // «Todo otra vez» does not clear it either
    expect((await prepare(both)).all.protected).toEqual(expect.arrayContaining([expect.objectContaining({ why: expect.stringMatching(/quedó sin fecha/) })]));
    await upload(fileWith({ 11: { day: 15 } }));
    expect((await saleOf(11)).contract).toMatchObject({ startDate: start, paymentDay: 15 });
  });

  test('two people with almost the same name are never joined', async () => {
    const people = [await saleOf(13), await saleOf(14)];
    const manual = expect.objectContaining({ id: 'buyerId', status: 'manual' });
    const swapped = await upload(fileWith({ 13: { id: 1030444222 }, 14: { id: 52700111 } }));
    expect([13, 14].map((n) => unitOf(swapped.diff, n).changes)).toEqual([[manual], [manual]]);
    const chain = await upload(fileWith({ 13: { id: 1030444222 }, 14: { id: 1030555333 } }), [13]);
    expect(unitOf(chain.diff, 13).changes).toEqual([manual]);
    expect([await saleOf(13), await saleOf(14)].map((s) => [String(s.client._id), s.client.idNumber])).toEqual(people.map((s) => [String(s.client._id), s.client.idNumber]));
  });

  test('two rows of one person that swap cédulas are left for the person to decide', async () => {
    // Same name and two records: the one that has the cédula is changing it too
    await Client.updateOne({ _id: (await saleOf(14)).client._id }, { $set: { name: PEOPLE[12] } });
    const diff = await prepare(fileWith({ 13: { id: 1030444222 }, 14: { id: 52700111, name: PEOPLE[12] } }));
    expect(unitOf(diff, 13).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'manual' })]);
    await Client.updateOne({ _id: (await saleOf(14)).client._id }, { $set: { name: PEOPLE[13] } });
  });

  test('an emptied phone, name or state never goes in with a change of the plan', async () => {
    const before = (await saleOf(12)).client;
    const file = fileWith({ 12: { phone: null, name: null, day: 15 }, 15: { state: null, day: 15 } });
    const { diff } = await upload(file);
    expect(unitOf(diff, 12).changes).toEqual([expect.objectContaining({ id: 'paymentDay', status: 'manual', note: expect.stringMatching(/quedó sin nombre, teléfonos/) })]);
    expect(unitOf(diff, 15).changes).toEqual([expect.objectContaining({ id: 'paymentDay', status: 'manual', note: expect.stringMatching(/quedó sin estado de la venta/) })]);
    expect((await saleOf(12)).client).toMatchObject({ name: before.name, phone: before.phone });
    const reserved = await saleOf(15);
    expect(reserved.contract.status).toBe('APARTADO');
    expect(reserved.quotas).toHaveLength(0);
  });

  test('a sale without cédula whose row names someone else keeps its buyer', async () => {
    const { client } = await saleOf(16);
    const { diff } = await upload(fileWith({ 16: { id: 71016666, name: 'Pedro Distinto Soto', phone: 3105550099 } }));
    expect(unitOf(diff, 16).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'manual' })]);
    expect((await saleOf(16)).client).toMatchObject({ _id: client._id, name: client.name, phone: client.phone });
  });

  test('a cédula that cannot be corrected leaves its unit pending and the others go in', async () => {
    const file = fileWith({ 5: { id: 71005555, phone: 3105558855 }, 11: { day: 15 }, 12: { phone: 3105558812 } });
    const diff = await prepare(file);
    // Between the review and the click, someone else gets that cédula
    const other = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Zoila Aparte Nieto', idNumber: '71005555' });
    const units = diff.units.map((u) => ({ key: u.key, token: u.token, decisions: {} }));
    const res = await send('/import/sync', file, { selection: { mode: 'changes', units }, query: `&requestId=fail-${stamp}` });
    expect(res.status).toBe(200);
    expect(res.body.sync.skipped).toEqual([expect.objectContaining({ row: 6 })]);
    expect((await saleOf(5)).client).toMatchObject({ idNumber: String(SHARED), phone: '3105551005' });
    expect((await saleOf(12)).client.phone).toBe('3105558812');
    await Client.deleteOne({ _id: other._id });
  });

  test('the portfolio downloaded from Operix comes back with only what was changed in it', async () => {
    // What was corrected in the panel is in the download, so it is not asked again
    await Client.updateOne({ _id: (await saleOf(6)).client._id }, { $set: { email: 'panel@importfix.test' } });
    const file = await auth(request(app).get(url('/import/export'))).buffer(true).parse(binary);
    expect(file.status).toBe(200);
    const workbook = XLSX.read(file.body, { type: 'buffer', cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const [header, ...rows] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
    const lot = header.findIndex((h) => String(h).trim() === 'LOTE');
    const address = header.findIndex((h) => /^direcci[oó]n$/i.test(String(h).trim()));
    rows.find((row) => String(row[lot]).endsWith('12'))[address] = 'Calle inventada 12';
    const back = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(back, XLSX.utils.aoa_to_sheet([header, ...rows], { cellDates: true }), 'Datos');
    const buffer = XLSX.write(back, { type: 'buffer', bookType: 'xlsx' });
    const read = (await auth(request(app).post(url('/import/inspect'))).attach('file', buffer, 'operix.xlsx')).body;
    const ref = (index) => { const c = read.columns.find((x) => x.index === index); return { header: c.header, occurrence: c.occurrence, index }; };
    const own = {
      ...profile,
      sheet: { name: read.sheet, headerRow: read.headerRow },
      fields: Object.fromEntries(Object.entries(read.suggestion.fields).map(([key, { index }]) => [key, ref(index)])),
      repeated: Object.fromEntries(Object.entries(read.suggestion.repeated).map(([key, { start, size, count, parts }]) => [key, { start: ref(start), size, count, parts }])),
    };
    const res = await auth(request(app).post(url('/import/prepare'))).field('profile', JSON.stringify(own)).attach('file', buffer, 'operix.xlsx');
    const applied = res.body.sync.units.flatMap((u) => u.changes.filter((c) => c.status !== 'match').map((c) => [u.row, c.id, c.status, c.after]));
    expect(applied).toEqual([[expect.any(Number), 'address', 'clean', 'Calle inventada 12']]);
  });

  test('a project with sales is not imported whole again; checking a file still works', async () => {
    const post = (query) => auth(request(app).post(url('/import/excel', query))).attach('file', book(fileWith()), { filename: 'matriz.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const refused = await post(`&requestId=whole-${stamp}`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/Emparejar columnas/);
    expect((await post('&dryRun=true')).status).toBe(200);
  });
});
