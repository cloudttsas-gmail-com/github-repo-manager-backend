import 'dotenv/config';
import request from 'supertest';
import mongoose from 'mongoose';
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
import DataMigration, { DataMigrationChange } from '../src/models/DataMigration.js';
import ImportIssue from '../src/models/ImportIssue.js';
import ImportProfile from '../src/models/ImportProfile.js';
import ImportSnapshot from '../src/models/ImportSnapshot.js';
import ImportSync from '../src/models/ImportSync.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import Quota from '../src/models/Quota.js';
import { CONTRACT_FIELDS } from '../src/services/contractDocs/fields.js';
import { DOCUMENT_TYPE_MIGRATION, previewDocumentTypes, runDocumentTypeMigration } from '../src/services/documentTypeMigration.service.js';
import { evaluateImportReview } from '../src/services/importReviewChecks.service.js';

// Every person and number is made up
const stamp = Date.now();
const tail = String(stamp).slice(-6);
const password = 'Password123!';
const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'VALOR TOTAL', 'TIPO DOC', 'CEDULA', 'NOMBRE', 'TELEFONO', 'NUMERO DE CUOTAS', 'FECHA INICIO', 'VALOR CUOTA', 'DIA DE PAGO', 'CUOTA 1', 'CUOTA 2'];
const unitRow = (n, id, type = null) => [1, 'D', n, 'Vendido', 2000000, type, id, `Comprador Documento ${n}`, 3105550000 + n, 2, '05/01/2025', 1000000, 5, 1000000, null];

describe('Document type of the buyer', () => {
  let org;
  let profile;
  let run = 0;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const url = (path, query = '') => `/api${path}?companyId=${org.companyId}${query}`;
  const book = (rows, head = HEAD) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...rows]), 'MATRIZ');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  const send = (path, rows, { query = '', selection } = {}) => {
    const req = auth(request(app).post(url(path, query))).field('profile', JSON.stringify(profile));
    if (selection) req.field('selection', JSON.stringify(selection));
    return req.attach('file', book(rows), 'matriz.xlsx');
  };
  const applyAll = async (rows) => {
    const diff = (await send('/import/prepare', rows)).body.sync;
    const res = await send('/import/sync', rows, { selection: { mode: 'changes', units: diff.units.map((u) => ({ key: u.key, token: u.token, decisions: {} })) }, query: `&requestId=doc-${stamp}-${run++}` });
    expect(res.status).toBe(200);
    return diff;
  };
  const buyerOf = async (n) => {
    const lot = await Lot.findOne({ companyId: org.companyId, lotNumber: String(n) }).lean();
    const contracts = await Contract.find({ companyId: org.companyId, lot: lot._id }).populate('client').lean();
    expect(contracts).toHaveLength(1);
    return contracts[0].client;
  };
  const create = (body) => auth(request(app).post(url('/clients'))).send({ name: 'Persona Panel', phone: '3001112233', ...body });

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner doc', fullName: 'Owner doc', email: `owner.${stamp}@doctypes.test`, password, confirmPassword: password, tenantName: `Tenant doc ${stamp}`, companyName: `Company doc ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), slug: res.body.data.company.slug, token: res.body.data.accessToken };
    org.slug ||= (await Company.findById(org.companyId).lean()).slug;
  });
  afterAll(async () => {
    const own = { tenantId: org?.tenantId };
    const accounts = await User.distinct('accountId', own);
    for (const Model of [ImportSync, ImportIssue, ImportProfile, ImportSnapshot, AuditLog, PaymentAttempt, Quota, Client, Contract, Lot, Counter, UserCompany, User, Company, DataMigrationChange]) await Model.deleteMany(own);
    await DataMigration.deleteMany({ _id: DOCUMENT_TYPE_MIGRATION });
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ _id: { $in: accounts } });
  });

  test('the panel keeps the type and a clean number, and refuses a cédula with letters', async () => {
    const wrong = await create({ documentType: 'CC', idNumber: `P${tail}1` });
    expect([wrong.status, wrong.body.message]).toEqual([400, expect.stringMatching(/letras/)]);
    const passport = await create({ documentType: 'PASAPORTE', idNumber: ` p${tail} 1 ` });
    expect(passport.body.data).toMatchObject({ documentType: 'PASAPORTE', idNumber: `P${tail}1` });
    expect((await create({ idNumber: `p${tail}1` })).body.message).toMatch(/Ya existe/);
    // An app that does not send the type yet
    const plain = (await create({ idNumber: `52.${tail}` })).body.data;
    expect(plain).toMatchObject({ documentType: 'CC', idNumber: `52${tail}` });

    const edit = (id, body) => auth(request(app).put(url(`/clients/${id}`))).send({ name: 'Persona Panel', phone: '3001112233', ...body });
    expect((await edit(plain._id, { documentType: 'CE', idNumber: `52${tail}` })).body.data).toMatchObject({ documentType: 'CE', idNumber: `52${tail}` });
    expect((await edit(plain._id, { idNumber: `53${tail}` })).body.data).toMatchObject({ documentType: 'CE', idNumber: `53${tail}` });
    expect((await edit(plain._id, { documentType: 'CC', idNumber: `X${tail}` })).status).toBe(400);
    expect((await edit(new mongoose.Types.ObjectId(), { idNumber: '1' })).status).toBe(404);

    const found = await auth(request(app).get(url('/clients', `&search=${encodeURIComponent(`p ${tail}1`)}`)));
    expect(found.body.data.clients.map((c) => [c.documentType, c.idNumber])).toEqual([['PASAPORTE', `P${tail}1`]]);
  });

  test('the buyers from before get their type and a clean number once, and keep how they sign in', async () => {
    const base = { tenantId: new mongoose.Types.ObjectId(org.tenantId), companyId: new mongoose.Types.ObjectId(org.companyId), name: 'Persona Vieja' };
    const old = { passport: `Q${tail}7 PASAPORTE`, plain: `61${tail}`, dots: `62.${tail.slice(0, 3)}.${tail.slice(3)}`, twin: `Q${tail}8 PASAPORTE`, clean: `Q${tail}8`, none: `SIN_CEDULA_${tail}`, note: `63${tail} de Bogotá`, stopped: `Q${tail}9 PASAPORTE` };
    const { insertedIds } = await Client.collection.insertMany(Object.values(old).map((idNumber) => ({ ...base, idNumber })));
    const ids = Object.fromEntries(Object.keys(old).map((key, i) => [key, insertedIds[i]]));
    const account = await UserAccount.create({ email: `q${stamp}@portal.com`, passwordHash: password, fullName: 'Persona Vieja', documentoIdentidad: old.passport });
    await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'cliente', clientId: ids.passport });

    // The first password of a buyer is their document, saved as it was written then
    const first = await UserAccount.create({ email: `d${stamp}@portal.com`, passwordHash: old.dots, fullName: 'Persona Vieja', documentoIdentidad: old.dots });
    await User.create({ accountId: first._id, tenantId: org.tenantId, role: 'cliente', clientId: ids.dots });
    // A run that stopped after changing the account and before the buyer
    const halfway = await UserAccount.create({ email: `h${stamp}@portal.com`, passwordHash: password, fullName: 'Persona Vieja', documentoIdentidad: `Q${tail}9` });
    await User.create({ accountId: halfway._id, tenantId: org.tenantId, role: 'cliente', clientId: ids.stopped });

    const preview = await previewDocumentTypes();
    expect((await Client.findById(ids.passport).lean()).idNumber).toBe(old.passport);
    await DataMigration.deleteMany({ _id: DOCUMENT_TYPE_MIGRATION });
    const logs = [];
    const [one, two] = await Promise.all([runDocumentTypeMigration({ log: (line) => logs.push(line) }), runDocumentTypeMigration({ log: (line) => logs.push(line) })]);
    // Two processes that start together: only one runs it
    expect([one, two].filter(Boolean)).toHaveLength(1);
    expect(one || two).toMatchObject({ numbersCleaned: preview.numbersCleaned, numbersTaken: preview.numbersTaken, types: preview.types });
    expect(logs.join()).not.toContain(tail);

    const now = async (key) => { const { documentType, idNumber } = await Client.findById(ids[key]).lean(); return [documentType, idNumber]; };
    expect(await now('passport')).toEqual(['PASAPORTE', `Q${tail}7`]);
    expect(await now('plain')).toEqual(['CC', `61${tail}`]);
    expect(await now('dots')).toEqual(['CC', `62${tail}`]);
    // Two records of one passport are not joined
    expect(await now('twin')).toEqual(['PASAPORTE', old.twin]);
    expect(await now('clean')).toEqual(['PASAPORTE', `Q${tail}8`]);
    expect(await now('stopped')).toEqual(['PASAPORTE', `Q${tail}9`]);
    expect(await now('note')).toEqual([undefined, old.note]);
    expect((one || two).unclear).toBeGreaterThan(0);
    expect(await now('none')).toEqual([undefined, old.none]);
    const changes = await DataMigrationChange.find({ tenantId: org.tenantId }).sort({ from: 1 }).lean();
    expect(changes.map(({ from, to }) => [from, to]).sort()).toEqual([[old.dots, `62${tail}`], [old.passport, `Q${tail}7`], [old.stopped, `Q${tail}9`]].sort());
    expect(await runDocumentTypeMigration()).toBeNull();

    // The portal takes the passport as people write it, with the password they had
    for (const typed of [`Q${tail}7`, `q${tail}7`, ` q ${tail}7`]) {
      // 403: the password is right and it is a buyer, who signs in at the portal. A wrong one gets 401
      expect((await request(app).post('/api/auth/login').send({ email: typed, password })).status).toBe(403);
    }
    const enter = async (email, pass) => (await request(app).post('/api/auth/login').send({ email, password: pass })).status;
    expect([await enter(`62${tail}`, `62${tail}`), await enter(old.dots, old.dots), await enter(`62${tail}`, `62${tail}0`), await enter(`q${tail}7`, `Q${tail}7`)]).toEqual([403, 403, 401, 401]);
    // Two accounts with one document written in two ways: each one opens with its own password
    const other = await UserAccount.create({ email: `o${stamp}@portal.com`, passwordHash: 'Another123!', fullName: 'Otra', documentoIdentidad: old.dots });
    await User.create({ accountId: other._id, tenantId: org.tenantId, role: 'cliente', clientId: ids.plain });
    expect([await enter(old.dots, 'Another123!'), await enter(old.dots, `62${tail}`), await enter(old.dots, 'nope')]).toEqual([403, 403, 401]);

    // A change of phone never makes the two records of one number equal
    const phoneOnly = await auth(request(app).put(url(`/clients/${ids.twin}`))).send({ name: 'Persona Vieja', phone: '3009998877', documentType: 'PASAPORTE', idNumber: old.twin });
    expect([phoneOnly.status, phoneOnly.body.data.idNumber]).toEqual([200, old.twin]);
    expect((await auth(request(app).put(url(`/clients/${ids.twin}`))).send({ name: 'Persona Vieja', idNumber: `Q${tail}8` })).body.message).toMatch(/Ya existe/);
    const link = await request(app).get(`/api/public/${org.slug}/client/${encodeURIComponent(`q${tail}7`)}`);
    expect(link.status).toBe(200);
  });

  test('a file reads the type from its column, from the number or by the rule', async () => {
    const rows = [unitRow(1, `R${tail}1 PASAPORTE`), unitRow(2, `71${tail}`), unitRow(3, `72${tail}`, 'C.E.'), unitRow(4, `r${tail}4`), unitRow(5, `733${tail}`)];
    const inspected = await auth(request(app).post(url('/import/inspect'))).attach('file', book(rows), 'matriz.xlsx');
    const ref = (header) => ({ header, occurrence: 1, index: inspected.body.columns.find((c) => c.header === header).index });
    expect(inspected.body.suggestion.fields.documentType.index).toBe(ref('TIPO DOC').index);
    expect(inspected.body.suggestion.fields.buyerId.index).toBe(ref('CEDULA').index);
    profile = {
      template: 'portfolio', sheet: { name: inspected.body.sheet, headerRow: inspected.body.headerRow }, notes: [], ignored: [],
      fields: {
        stage: ref('ETAPA'), block: ref('MANZANA'), unit: ref('LOTE'), unitState: ref('ESTADO'), totalValue: ref('VALOR TOTAL'), documentType: ref('TIPO DOC'), buyerId: ref('CEDULA'), buyerName: ref('NOMBRE'),
        phone1: ref('TELEFONO'), quotaCount: ref('NUMERO DE CUOTAS'), startDate: ref('FECHA INICIO'), quotaValue: ref('VALOR CUOTA'), paymentDay: ref('DIA DE PAGO'),
      },
      repeated: { quotas: { start: ref('CUOTA 1'), size: 1, count: 2, parts: { paid: 0 } } },
    };
    expect((await send('/import/prepared', rows, { query: `&requestId=doc-first-${stamp}` })).status).toBe(200);
    const read = async (n) => { const { documentType, idNumber } = await buyerOf(n); return [documentType, idNumber]; };
    expect(await Promise.all([1, 2, 3, 4, 5].map(read))).toEqual([['PASAPORTE', `R${tail}1`], ['CC', `71${tail}`], ['CE', `72${tail}`], ['PASAPORTE', `R${tail}4`], ['CC', `733${tail}`]]);

    // The same file, and the same numbers written clean, have nothing to change
    expect((await send('/import/prepare', rows)).body.sync.counts).toMatchObject({ changed: 0, careful: 0, same: 5 });
    const clean = [unitRow(1, `R${tail}1`), rows[1], unitRow(3, `72${tail}`), ...rows.slice(3)];
    expect((await send('/import/prepare', clean)).body.sync.counts).toMatchObject({ changed: 0, careful: 0, same: 5 });

    // The type of a cédula of 9 digits is asked for, and never holds the notices
    const company = await Company.findById(org.companyId);
    const review = await evaluateImportReview({ _id: company._id, tenantId: company.tenantId, importReview: { pausedAt: new Date() } });
    const flagged = [...review.values()].filter((row) => row.problems.some((p) => p.key === 'document_type'));
    expect(flagged.map((row) => [row.idNumber, row.held])).toEqual([[`733${tail}`, false]]);

    // «Está bien así» settles it
    const { contractId } = flagged[0];
    await Company.updateOne({ _id: company._id }, { $set: { 'importReview.pausedAt': new Date() } });
    expect((await auth(request(app).post(url('/import-review/marks'))).send({ contractId, problem: 'document_type', note: 'Es su cédula' })).status).toBe(200);
    const settled = await evaluateImportReview({ _id: company._id, tenantId: company.tenantId, importReview: { pausedAt: new Date() } });
    expect(settled.get(contractId).problems.find((p) => p.key === 'document_type').mark.note).toBe('Es su cédula');

    // A type written later is one change; without the column it stays
    const typed = [...rows.slice(0, 4), unitRow(5, `733${tail}`, 'Pasaporte')];
    const diff = await applyAll(typed);
    expect(diff.units.flatMap((u) => u.changes)).toEqual([expect.objectContaining({ id: 'documentType', status: 'clean', before: 'Cédula de ciudadanía', after: 'Pasaporte' })]);
    expect(await read(5)).toEqual(['PASAPORTE', `733${tail}`]);
    expect((await send('/import/prepare', rows)).body.sync.counts).toMatchObject({ changed: 0, careful: 0, same: 5 });

    // A corrected number takes its type with it
    await applyAll([rows[0], unitRow(2, `s${tail}2`), rows[2], rows[3], typed[4]]);
    expect(await read(2)).toEqual(['PASAPORTE', `S${tail}2`]);

    // A type chosen in Operix stays when the file corrects the number without saying the type
    const fixed = [rows[0], unitRow(2, `s${tail}2`), unitRow(3, `74${tail}`), rows[3], typed[4]];
    await applyAll(fixed);
    expect(await read(3)).toEqual(['CE', `74${tail}`]);

    // Two records of one number, each with its lot: a row changes the contract of its own lot, never adds one
    const [a, b] = [await buyerOf(2), await buyerOf(5)];
    await Client.collection.updateOne({ _id: a._id }, { $set: { idNumber: `75${tail}`, documentType: 'CC' } });
    await Client.collection.updateOne({ _id: b._id }, { $set: { idNumber: `75.${tail}`, documentType: 'CC' } });
    const twins = [fixed[0], unitRow(2, `75${tail}`), fixed[2], fixed[3], [...unitRow(5, `75${tail}`).slice(0, 4), 3000000, ...unitRow(5, `75${tail}`).slice(5)]];
    await applyAll(twins);
    expect([(await buyerOf(2)).idNumber, (await buyerOf(5)).idNumber]).toEqual([`75${tail}`, `75.${tail}`]);
    await Client.collection.updateOne({ _id: b._id }, { $set: { idNumber: `733${tail}`, documentType: 'PASAPORTE' } });

    const file = await auth(request(app).get(url('/import/export'))).buffer(true).parse((res, done) => { const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => done(null, Buffer.concat(parts))); });
    if (file.status === 200) {
      const workbook = XLSX.read(file.body, { type: 'buffer' });
      const out = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
      expect(out.map((r) => r['TIPO DE DOCUMENTO']).slice(0, 5)).toEqual(['Pasaporte', 'Cédula de ciudadanía', 'Cédula de extranjería', 'Pasaporte', 'Pasaporte']);
    } else expect(file.status).toBe(200);
  });

  test('a contract names the document each buyer has', () => {
    const value = (key, buyers) => CONTRACT_FIELDS.find((f) => f.key === key).resolve({ buyers });
    const buyers = [{ name: 'Ana Uno', documentType: 'PASAPORTE', idNumber: 'X1' }, { name: 'Luis Dos', documentType: 'CE', idNumber: '22' }, { name: 'Eva Tres', idNumber: '33' }];
    expect(value('compradores_identificacion', buyers)).toBe(
      'ANA UNO, mayor de edad, identificado (a) con pasaporte No. X1; y LUIS DOS, mayor de edad, identificado (a) con cédula de extranjería No. 22; y EVA TRES, mayor de edad, identificado (a) con cédula de ciudadanía No. 33',
    );
    expect(value('comprador_tipo_documento', buyers)).toBe('pasaporte');
  });
});
