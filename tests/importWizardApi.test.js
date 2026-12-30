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
import Lot from '../src/models/Lot.js';
import AuditLog from '../src/models/AuditLog.js';
import ImportProfile from '../src/models/ImportProfile.js';
import ImportSnapshot from '../src/models/ImportSnapshot.js';
import Quota from '../src/models/Quota.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// Routes of the import wizard, step A (planes/2026-12-18-normalizacion-en-el-importador.md): the catalog,
// the first look at a file and the saved profile. Every person and number is made up.
const stamp = Date.now();
const password = 'Password123!';

const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'CONTRATOS', 'VALOR TOTAL', 'ASESOR', 'CEDULA', 'NOMBRE', 'CEDULA', 'TELEFONO N1',
  '$ CUOTA #1', 'FECHA DE PAGO', 'CUOTA #1', 'METODO DE PAGO', '$ CUOTA #2', 'FECHA DE PAGO', 'CUOTA #2', 'METODO DE PAGO', 'NOTA INTERNA'];
const row = (n) => [1, 'A', n, 'FIRMADO', 25000000, `Asesor ${n}`, 1020304050 + n, `Comprador Prueba ${n}`, 52345670 + n * 37, 3105550000 + n,
  850000, '05/02/2025', 850000, 'Efectivo', 850000, '05/03/2025', null, null, 'nota'];
const book = (head = HEAD, sheet = 'MATRIZ', units = [1, 2, 3, 4]) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...units.map((n) => row(n).slice(0, head.length))]), sheet);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

describe('Import wizard: columns, file and profile', () => {
  let org;
  const url = (path, query = '') => `/api/import${path}?companyId=${org.companyId}${query}`;
  const get = (path, token = org.token, query = '') => request(app).get(url(path, query)).set('Authorization', `Bearer ${token}`);
  const inspect = (file = book(), name = 'matriz.xlsx', query = '') => request(app).post(url('/inspect', query))
    .set('Authorization', `Bearer ${org.token}`).attach('file', file, name);
  const save = (body, token = org.token) => request(app).put(url('/profile')).set('Authorization', `Bearer ${token}`).send(body);
  const ref = (columns, header, occurrence = 1) => {
    const { index } = columns.find((c) => c.header === header && c.occurrence === occurrence);
    return { header, occurrence, index };
  };
  // The profile a person would save for the file above, from what /inspect answered
  const profileOf = ({ columns, sheet, headerRow, suggestion }) => ({
    template: 'portfolio',
    sheet: { name: sheet, headerRow },
    fields: {
      stage: ref(columns, 'ETAPA'), block: ref(columns, 'MANZANA'), unit: ref(columns, 'LOTE'), unitState: ref(columns, 'CONTRATOS'), totalValue: ref(columns, 'VALOR TOTAL'),
      advisorName: ref(columns, 'ASESOR'), advisorId: ref(columns, 'CEDULA', 1), buyerName: ref(columns, 'NOMBRE'), buyerId: ref(columns, 'CEDULA', 2), phone1: ref(columns, 'TELEFONO N1'),
    },
    repeated: { quotas: { ...suggestion.repeated.quotas, start: ref(columns, '$ CUOTA #1') } },
    notes: [ref(columns, 'NOTA INTERNA')],
    ignored: [],
  });

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner wizard', fullName: 'Owner wizard', email: `owner.${stamp}@importwizard.test`, password, confirmPassword: password,
      tenantName: `Tenant wizard ${stamp}`, companyName: `Company wizard ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
  });
  afterAll(async () => {
    const own = { tenantId: org?.tenantId };
    for (const Model of [ImportProfile, ImportSnapshot, AuditLog, Quota, Client, Contract, Lot, UserCompany, User, Company]) await Model.deleteMany(own);
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ email: /importwizard\.test$/ });
  });

  test('the catalog explains every column and keeps its search words to itself', async () => {
    const res = await get('/fields');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, template: 'portfolio', propertyType: 'lotes' });
    const phone = res.body.fields.find((f) => f.key === 'phone1');
    expect(phone).toMatchObject({ header: 'TELEFONO N1', group: 'buyer', requirement: 'sale', requirementLabel: 'Obligatoria en ventas' });
    expect(phone.ifMissing).toMatch(/crítico/);
    expect(phone.hints).toBeUndefined();
    expect(res.body.repeated.map((r) => r.key)).toEqual(['initialQuotas', 'quotas']);
    expect(res.body.groups.map((g) => g.key)).toContain('computed');
  });

  test('the catalog follows the kind of project', async () => {
    await Company.updateOne({ _id: org.companyId }, { propertyType: 'apartamentos' });
    const res = await get('/fields');
    await Company.updateOne({ _id: org.companyId }, { propertyType: 'lotes' });
    expect(res.body.propertyType).toBe('apartamentos');
    expect(res.body.fields.slice(0, 4).map((f) => f.header)).toEqual(['ETAPA', 'TORRE', 'PISO', 'APARTAMENTO']);
  });

  test('a file is read without touching the project', async () => {
    const res = await inspect();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, file: { name: 'matriz.xlsx' }, sheet: 'MATRIZ', headerRow: 1, rowsCount: 4, isOperixTemplate: false, profile: null });
    expect(res.body.columns).toHaveLength(HEAD.length);
    expect(res.body.suggestion.repeated.quotas).toMatchObject({ size: 4, count: 2, parts: { paid: 2, method: 3 } });
    expect(res.body.suggestion.fields.unit).toMatchObject({ confidence: 'high' });
    expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(0);
    expect(await Client.countDocuments({ companyId: org.companyId })).toBe(0);
    expect(await ImportProfile.countDocuments({ companyId: org.companyId })).toBe(0);
  });

  test('a CSV gets in by its extension; another kind of file does not', async () => {
    const csv = await inspect(Buffer.from('Etapa,Manzana,Lote,Cliente\n1,A,1,Ana Prueba\n1,A,2,Luis Ejemplo\n'), 'matriz.csv');
    expect(csv.status).toBe(200);
    expect(csv.body.columns.map((c) => c.header)).toEqual(['Etapa', 'Manzana', 'Lote', 'Cliente']);
    const pdf = await inspect(Buffer.from('%PDF-1.4'), 'matriz.pdf');
    expect(pdf.status).toBe(400);
    expect(pdf.body.message).toMatch(/Excel/);
    const none = await request(app).post(url('/inspect')).set('Authorization', `Bearer ${org.token}`);
    expect(none.status).toBe(400);
    const sheet = await inspect(book(), 'matriz.xlsx', `&sheet=${encodeURIComponent('No existe')}`);
    expect(sheet.status).toBe(400);
  });

  test('the profile is saved by versions and found again in the next file', async () => {
    expect((await get('/profile')).body).toEqual({ success: true, profile: null });
    const first = await inspect();
    const saved = await save(profileOf(first.body));
    expect(saved.status).toBe(200);
    expect(saved.body.profile).toMatchObject({ version: 1, sheet: { name: 'MATRIZ', headerRow: 1 }, savedBy: 'Owner wizard' });
    // The plan (number of quotas, start date, quota value) is not in this file: the profile says what it lacks
    expect(saved.body.profile.missingFields).toEqual(['quotaCount', 'startDate', 'quotaValue']);
    expect(saved.body.profile.fields.buyerId).toEqual({ header: 'CEDULA', occurrence: 2, index: 8 });

    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_PROFILE_SAVE' }).lean();
    expect(audit.details).toMatchObject({ version: 1, sheet: 'MATRIZ', fields: 10, paymentGroups: ['quotas'] });

    const again = await inspect();
    expect(again.body.profile).toMatchObject({ version: 1, matches: true, missing: [], added: [] });
    expect(again.body.profile.mapping.fields).toMatchObject({ unit: 2, advisorId: 6, buyerId: 8 });
    expect(again.body.profile.mapping.repeated.quotas).toEqual({ start: 10, size: 4, count: 2, parts: { paid: 2, method: 3 } });

    const second = await save({ ...profileOf(first.body), ignored: [], notes: [] });
    expect(second.body.profile.version).toBe(2);
    expect((await get('/profile')).body.profile.version).toBe(2);
    expect(await ImportProfile.countDocuments({ companyId: org.companyId })).toBe(2);
  });

  test('a file that changed says what moved, what is gone and what is new', async () => {
    await ImportProfile.deleteMany({ companyId: org.companyId });
    const first = await inspect();
    await save(profileOf(first.body));

    // A new column at the start: everything moves one place and is still found by its title
    const moved = await inspect(book(['No.', ...HEAD]));
    expect(moved.body.profile).toMatchObject({ matches: false, missing: [], added: ['No.'] });
    expect(moved.body.profile.mapping.fields).toMatchObject({ unit: 3, buyerId: 9 });
    expect(moved.body.profile.mapping.repeated.quotas.start).toBe(11);

    // A column the profile used was renamed
    const renamed = await inspect(book(HEAD.map((h) => (h === 'TELEFONO N1' ? 'CELULAR' : h))));
    expect(renamed.body.profile).toMatchObject({ matches: false, missing: ['TELEFONO N1'], added: ['CELULAR'] });
    expect(renamed.body.profile.mapping.fields.phone1).toBeUndefined();

    // One more quota at the end of the payments: the group grows by itself
    const longer = [...HEAD.slice(0, -1), '$ CUOTA #3', 'FECHA DE PAGO', 'CUOTA #3', 'METODO DE PAGO', 'NOTA INTERNA'];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([longer, ...[1, 2].map((n) => [...row(n).slice(0, -1), 850000, '05/04/2025', 850000, 'Efectivo', 'nota'])]), 'MATRIZ');
    const grown = await inspect(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    expect(grown.body.profile).toMatchObject({ matches: true, extended: ['quotas'] });
    expect(grown.body.profile.mapping.repeated.quotas.count).toBe(3);

    // The sheet of the profile is not in the file: it is read as a new file
    const other = await inspect(book(HEAD, 'OTRA HOJA'));
    expect(other.body).toMatchObject({ sheet: 'OTRA HOJA', profile: { matches: false, mapping: null } });
  });

  test('a profile that makes no sense is not saved', async () => {
    const { body } = await inspect();
    const good = profileOf(body);
    const count = () => ImportProfile.countDocuments({ companyId: org.companyId });
    const before = await count();
    const twice = await save({ ...good, fields: { ...good.fields, buyerName: good.fields.unit } });
    expect(twice.status).toBe(400);
    expect(twice.body.message).toMatch(/va en un solo lugar/);
    expect((await save({ ...good, fields: { ...good.fields, nope: good.fields.unit } })).status).toBe(400);
    // A column Operix does not read cannot be matched
    expect((await save({ ...good, fields: { ...good.fields, collected: ref(body.columns, 'NOTA INTERNA') }, notes: [] })).status).toBe(400);
    expect((await save({ ...good, repeated: { quotas: { ...good.repeated.quotas, parts: { paid: 7 } } } })).status).toBe(400);
    expect((await save({ ...good, sheet: { name: '' } })).status).toBe(400);
    expect((await save({ ...good, template: 'otra' })).status).toBe(400);
    expect(await count()).toBe(before);
  });

  test('only who can import gets in, and only in their own project', async () => {
    const member = async (role) => {
      const account = await UserAccount.create({ email: `${role}.${stamp}@importwizard.test`, passwordHash: password, fullName: `Miembro ${role}`, status: 'active' });
      const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role, status: 'active' });
      await UserCompany.create({ userId: user._id, companyId: org.companyId, tenantId: org.tenantId, role });
      return generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role, companies: [org.companyId] });
    };
    const agent = await member('agent');
    expect((await get('/fields', agent)).status).toBe(403);
    expect((await get('/profile', agent)).status).toBe(403);
    expect((await save({}, agent)).status).toBe(403);
    expect((await request(app).get(url('/fields'))).status).toBe(401);

    const other = await request(app).post('/api/auth/register').send({
      name: 'Owner other', fullName: 'Owner other', email: `other.${stamp}@importwizard.test`, password, confirmPassword: password,
      tenantName: `Tenant other ${stamp}`, companyName: `Company other ${stamp}`,
    });
    const stranger = other.body.data.accessToken;
    expect((await get('/profile', stranger)).status).toBe(404);
    for (const Model of [UserCompany, User, Company]) await Model.deleteMany({ tenantId: other.body.data.company.tenantId });
    await Tenant.deleteMany({ _id: other.body.data.company.tenantId });
  });

  // ---- step B: values, review and upload
  const prepared = (path, body, { file = book(), query = '', token = org.token } = {}) => request(app).post(url(path, query))
    .set('Authorization', `Bearer ${token}`).field('profile', JSON.stringify(body)).attach('file', file, 'matriz.xlsx');

  test('the saved profile remembers what each word means and how dates are written', async () => {
    // As a list: a word with a dot would be dropped as a key of a JSON body
    const body = {
      ...profileOf((await inspect()).body),
      values: [{ field: 'unitState', key: 'LIBRE/VENDIDO', to: 'Vendido' }, { field: 'unitState', key: 'n.a.', to: '' }],
      dates: { order: 'mdy' },
    };
    const saved = await save(body);
    expect(saved.status).toBe(200);
    expect(saved.body.profile).toMatchObject({ values: { unitState: { 'libre/vendido': 'Vendido', 'n.a.': '' } }, dates: { order: 'mdy' } });
    const again = await inspect();
    expect(again.body.profile).toMatchObject({ values: { unitState: { 'libre/vendido': 'Vendido', 'n.a.': '' } }, dates: { order: 'mdy' } });
    expect((await save({ ...body, values: { unitState: { firmado: 'Vendido' } } })).body.profile.values).toEqual({ unitState: { firmado: 'Vendido' } });
    expect((await save({ ...body, values: { unitState: { firmado: 'Regalado' } } })).status).toBe(400);
    expect((await save({ ...body, values: [{ field: 'unitState', key: 'x', to: 'Regalado' }] })).status).toBe(400);
    expect((await save({ ...body, values: { buyerName: { a: 'b' } } })).status).toBe(400);
    // A value may add a note to the sale: only to the notes or the legal process, and short
    const note = { field: 'unitState', key: 'LIBRE/VENDIDO', target: 'legal', text: '  Terminación   pendiente ' };
    const withNote = await save({ ...body, valueNotes: [note, { ...note, key: 'n.a.', text: '' }] });
    expect(withNote.body.profile.valueNotes).toEqual([{ field: 'unitState', key: 'libre/vendido', target: 'legal', text: 'Terminación pendiente' }]);
    expect((await get('/profile')).body.profile.valueNotes).toHaveLength(1);
    expect((await save({ ...body, valueNotes: [{ ...note, target: 'buyerName' }] })).status).toBe(400);
    expect((await save({ ...body, valueNotes: [{ ...note, field: 'buyerName' }] })).status).toBe(400);
    expect((await save({ ...body, valueNotes: [{ ...note, text: 'x'.repeat(201) }] })).status).toBe(400);
    expect((await save({ ...body, dates: { order: 'ymd' } })).status).toBe(400);
    await save(profileOf((await inspect()).body));
  });

  test('preparing a file answers what would be imported and writes nothing', async () => {
    const body = profileOf((await inspect()).body);
    const values = await prepared('/prepare', body, { query: '&only=values' });
    expect(values.status).toBe(200);
    expect(Object.keys(values.body).sort()).toEqual(['success', 'values']);
    expect(values.body.values.lists[0]).toMatchObject({ field: 'unitState', unresolved: 0 });
    expect(values.body.values.lists[0].values[0]).toMatchObject({ key: 'firmado', rows: 4, to: 'Vendido', source: 'known' });

    const res = await prepared('/prepare', body);
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ rowsRead: 4, rowsOut: 4, sales: 4, buyers: 4, payments: 4, collected: 3400000 });
    expect(res.body.cuadre.ok).toBe(true);
    expect(res.body.preview).toMatchObject({ total: 4 });
    expect(res.body.preview.rows[0].row).toBe(2);
    expect(res.body.import).toMatchObject({ ok: true, errors: [] });
    expect(res.body.import.summary).toMatchObject({ totalRows: 4, lotsCreated: 4, contractsCreated: 4, paymentsRegistered: 4 });
    expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(0);
    expect(await ImportSnapshot.countDocuments({ companyId: org.companyId })).toBe(0);
  });

  test('a sheet whose name ends in a space is read in every step, also with a profile saved without it', async () => {
    await ImportProfile.deleteMany({ companyId: org.companyId });
    const file = book(HEAD, 'MATRIZ DE PRUEBA ');
    const read = (await inspect(file)).body;
    expect(read.sheet).toBe('MATRIZ DE PRUEBA ');
    const body = profileOf(read);
    expect((await prepared('/prepare', body, { file })).body.result).toMatchObject({ rowsRead: 4, sales: 4 });
    expect((await save(body)).body.profile.sheet.name).toBe('MATRIZ DE PRUEBA ');
    expect((await inspect(file)).body.profile.matches).toBe(true);

    // The profiles saved before lost the space
    await ImportProfile.updateMany({ companyId: org.companyId }, { $set: { 'sheet.name': 'MATRIZ DE PRUEBA' } });
    expect((await inspect(file)).body).toMatchObject({ sheet: 'MATRIZ DE PRUEBA ', profile: { matches: true } });
    const old = await prepared('/prepare', { ...body, sheet: { ...body.sheet, name: 'MATRIZ DE PRUEBA' } }, { file });
    expect(old.status).toBe(200);
    // Another name is still another sheet
    const other = await prepared('/prepare', { ...body, sheet: { ...body.sheet, name: 'MATRIZ' } }, { file });
    expect([other.status, other.body.message]).toEqual([400, expect.stringMatching(/ya no está en el archivo/)]);
    await ImportProfile.deleteMany({ companyId: org.companyId });
    await save(profileOf((await inspect()).body));
  });

  test('a file that does not match what the request says is refused in plain words', async () => {
    const body = profileOf((await inspect()).body);
    const moved = await prepared('/prepare', body, { file: book(['No.', ...HEAD]) });
    expect(moved.status).toBe(400);
    expect(moved.body.message).toMatch(/ya no está donde se emparejó/);
    const { unit, ...withoutUnit } = body.fields;
    const missing = await prepared('/prepare', { ...body, fields: withoutUnit });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/Falta emparejar LOTE/);
    expect((await request(app).post(url('/prepare')).set('Authorization', `Bearer ${org.token}`).attach('file', book(), 'matriz.xlsx')).status).toBe(400);
    expect((await prepared('/prepare', body, { token: 'nope' })).status).toBe(401);
  });

  test('the normalized file downloads in the Operix template, named by project, use and day', async () => {
    const res = await prepared('/prepared/download', profileOf((await inspect()).body)).buffer(true).parse((response, done) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/filename="COMPANY-WIZARD-\d+-NORMALIZADO-\d{1,2}[a-z]{3}\.xlsx"/);
    const sheet = XLSX.read(res.body, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(sheet.Sheets[sheet.SheetNames[0]], { header: 1, defval: null });
    expect(rows[0].slice(1, 4)).toEqual(['ETAPA', 'MANZANA', 'LOTE']);
    expect(rows[1][0]).toBe(2);
    expect(rows).toHaveLength(5);
  });

  test('the prepared file is imported by the importer of always, and leaves the photo of each unit', async () => {
    const file = book(HEAD, 'MATRIZ', [1, 2, 3, 2]);
    const body = profileOf((await inspect(file)).body);
    const res = await prepared('/prepared', body, { file, query: `&requestId=wizard-${stamp}` });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, rows: { read: 4, sent: 3, leftOut: 1 } });
    expect(res.body.summary).toMatchObject({ lotsCreated: 3, contractsCreated: 3, paymentsRegistered: 3 });
    expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(3);
    const contract = await Contract.findOne({ companyId: org.companyId }).populate('client');
    expect(contract.observations).toBe('NOTA INTERNA: nota');
    expect(await Quota.countDocuments({ companyId: org.companyId, status: 'pagado' })).toBe(3);

    const photos = await ImportSnapshot.find({ companyId: org.companyId }).sort({ row: 1 }).lean();
    expect(photos.map((p) => p.row)).toEqual([2, 3, 4]);
    expect(photos[0]).toMatchObject({ file: 'matriz.xlsx', tenantId: expect.anything() });
    expect(Object.fromEntries(photos[0].cells)).toMatchObject({ LOTE: '1', 'ESTADO DEL LOTE': 'Vendido', 'CUOTA #1': 850000 });
    expect(photos[0].hash).toMatch(/^[0-9a-f]{40}$/);

    // The same request again answers the first import; a new one replaces the photos, never doubles them
    const repeated = await prepared('/prepared', body, { file, query: `&requestId=wizard-${stamp}` });
    expect(repeated.body.summary).toEqual(res.body.summary);
    // A project with data is never imported whole again from here: it is synchronized (tests/importSync.test.js)
    expect((await prepared('/prepared', body, { file, query: `&requestId=wizard-${stamp}-2` })).status).toBe(409);
    expect(await ImportSnapshot.countDocuments({ companyId: org.companyId })).toBe(3);
    const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'IMPORT_PORTFOLIO' }).sort({ createdAt: -1 }).lean();
    expect(audit.details).toMatchObject({ wizard: true, rowsRead: 4, rowsLeftOut: 1 });
  });

  test('the importer of the template leaves its photo too', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['ETAPA', 'MANZANA', 'LOTE', 'ESTADO DEL LOTE'], [9, 'Z', 1, 'Disponible'], [9, 'Z', 2, 'Disponible']]), 'Plantilla');
    const res = await request(engine).post(url('/excel')).set('Authorization', `Bearer ${org.token}`)
      .attach('file', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), { filename: 'plantilla.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    expect(res.status).toBe(200);
    const photos = await ImportSnapshot.find({ companyId: org.companyId, file: 'plantilla.xlsx' }).sort({ row: 1 }).lean();
    expect(photos.map((p) => p.row)).toEqual([2, 3]);
  });
});
