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
import ImportProfile from '../src/models/ImportProfile.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// Routes of the import wizard, step A (planes/2026-12-18-normalizacion-en-el-importador.md): the catalog,
// the first look at a file and the saved profile. Every person and number is made up.
const stamp = Date.now();
const password = 'Password123!';

const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'CONTRATOS', 'VALOR TOTAL', 'ASESOR', 'CEDULA', 'NOMBRE', 'CEDULA', 'TELEFONO N1',
  '$ CUOTA #1', 'FECHA DE PAGO', 'CUOTA #1', 'METODO DE PAGO', '$ CUOTA #2', 'FECHA DE PAGO', 'CUOTA #2', 'METODO DE PAGO', 'NOTA INTERNA'];
const row = (n) => [1, 'A', n, 'FIRMADO', 25000000, `Asesor ${n}`, 1020304050 + n, `Comprador Prueba ${n}`, 52345670 + n * 37, 3105550000 + n,
  850000, '05/02/2025', 850000, 'Efectivo', 850000, '05/03/2025', null, null, 'nota'];
const book = (head = HEAD, sheet = 'MATRIZ') => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...[1, 2, 3, 4].map((n) => row(n).slice(0, head.length))]), sheet);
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
    for (const Model of [ImportProfile, AuditLog, Client, Contract, Lot, UserCompany, User, Company]) await Model.deleteMany(own);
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
});
