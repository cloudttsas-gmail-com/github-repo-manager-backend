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
import { diffUnit, readSyncRow } from '../src/services/importSyncDiff.service.js';

// The import wizard, step C (planes/2026-12-18-normalizacion-en-el-importador.md, «Convivencia»): a
// project that already has data is compared with its last import, and only what changed in the
// spreadsheet is applied. Every person and number is made up.
const stamp = Date.now();
const password = 'Password123!';

const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'VALOR TOTAL', 'CEDULA', 'NOMBRE', 'TELEFONO', 'CORREO', 'NUMERO DE CUOTAS', 'FECHA INICIO', 'VALOR CUOTA', 'DIA DE PAGO',
  'OBSERVACIONES', 'CUOTA 1', 'CUOTA 2', 'CUOTA 3'];
const unitRow = (n, change = {}) => {
  const d = {
    state: 'Vendido', total: 20000000, id: 70000000 + n, name: `Comprador Sync ${n}`, phone: 3105550000 + n, email: `sync${n}@example.test`, count: 10, start: '05/01/2025',
    quota: 1000000, day: 5, note: null, paid: [1000000, null, null], ...change,
  };
  return [1, 'S', n, d.state, d.total, d.id, d.name, d.phone, d.email, d.count, d.start, d.quota, d.day, d.note, ...d.paid];
};
const free = (n) => unitRow(n, { state: 'Disponible', id: null, name: null, phone: null, email: null, count: null, start: null, quota: null, day: null, paid: [null, null, null] });
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'MATRIZ');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const DAY_1 = [unitRow(1), unitRow(2), unitRow(3), unitRow(4), free(5)];

describe('Import wizard: synchronizing a project with its spreadsheet', () => {
  let org;
  let profile;
  const url = (path, query = '') => `/api/import${path}?companyId=${org.companyId}${query}`;
  const send = (path, rows, { query = '', selection, name = 'matriz.xlsx' } = {}) => {
    const req = request(app).post(url(path, query)).set('Authorization', `Bearer ${org.token}`).field('profile', JSON.stringify(profile));
    if (selection) req.field('selection', JSON.stringify(selection));
    return req.attach('file', book(rows), name);
  };
  const prepare = async (rows) => (await send('/prepare', rows)).body.sync;
  const pick = (sync, { decisions = {}, only } = {}) => ({
    mode: 'changes',
    units: sync.units.filter((u) => !only || only.includes(u.unit)).map((u) => ({ key: u.key, token: u.token, decisions: decisions[u.unit] || {} })),
  });
  let run = 0;
  const sync = (rows, selection) => send('/sync', rows, { selection, query: `&requestId=sync-${stamp}-${run++}` });
  const unitOf = (list, n) => list.units.find((u) => u.unit.endsWith(`Lote ${n}`));
  const saleOf = async (n) => {
    const lot = await Lot.findOne({ companyId: org.companyId, lotNumber: String(n) }).lean();
    const contract = await Contract.findOne({ companyId: org.companyId, lot: lot._id, status: { $ne: 'TERMINADO' } }).populate('client').lean();
    const quotas = contract ? await Quota.find({ contract: contract._id }).sort({ type: 1, number: 1 }).lean() : [];
    return { lot, contract, quotas };
  };
  // A payment registered in Operix on a quota, as the panel leaves it
  const payInOperix = async (n, number) => {
    const { contract, quotas } = await saleOf(n);
    const quota = quotas.find((q) => q.type === 'normal' && q.number === number);
    await Quota.updateOne({ _id: quota._id }, { $set: { amountPaid: quota.value, status: 'pagado', paymentMethod: 'Transferencia' } });
    await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: contract._id, clientId: contract.client._id, quotas: [{ quotaId: quota._id, amount: quota.value }],
      amount: quota.value, banco: 'Banco de prueba', paymentMethod: 'Transferencia', fechaPago: new Date(), status: 'APROBADO', appliedToQuotas: true,
    });
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner sync', fullName: 'Owner sync', email: `owner.${stamp}@importsync.test`, password, confirmPassword: password,
      tenantName: `Tenant sync ${stamp}`, companyName: `Company sync ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
    const inspected = await request(app).post(url('/inspect')).set('Authorization', `Bearer ${org.token}`).attach('file', book(DAY_1), 'matriz.xlsx');
    const ref = (header) => ({ header, occurrence: 1, index: inspected.body.columns.find((c) => c.header === header).index });
    profile = {
      template: 'portfolio',
      sheet: { name: inspected.body.sheet, headerRow: inspected.body.headerRow },
      fields: {
        stage: ref('ETAPA'), block: ref('MANZANA'), unit: ref('LOTE'), unitState: ref('ESTADO'), totalValue: ref('VALOR TOTAL'), buyerId: ref('CEDULA'), buyerName: ref('NOMBRE'),
        phone1: ref('TELEFONO'), email: ref('CORREO'), quotaCount: ref('NUMERO DE CUOTAS'), startDate: ref('FECHA INICIO'), quotaValue: ref('VALOR CUOTA'), paymentDay: ref('DIA DE PAGO'),
        notes: ref('OBSERVACIONES'),
      },
      repeated: { quotas: { start: ref('CUOTA 1'), size: 1, count: 3, parts: { paid: 0 } } },
      notes: [],
      ignored: [],
    };
  });
  afterAll(async () => {
    const own = { tenantId: org?.tenantId };
    for (const Model of [ImportSync, ImportIssue, ImportProfile, ImportSnapshot, AuditLog, PaymentAttempt, Quota, Client, Contract, Lot, Counter, UserCompany, User, Company]) {
      await Model.deleteMany(own);
    }
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ email: /importsync\.test$/ });
  });

  test('the first file is imported whole, and from then on the project is synchronized', async () => {
    const before = await send('/prepare', DAY_1);
    expect(before.status).toBe(200);
    expect(before.body.sync).toEqual({ mode: 'first' });
    expect((await request(app).get(url('/sync')).set('Authorization', `Bearer ${org.token}`)).body).toMatchObject({ mode: 'first', base: null, last: null });
    expect((await sync(DAY_1, { mode: 'all', units: [] })).status).toBe(409);

    const first = await send('/prepared', DAY_1, { query: `&requestId=first-${stamp}` });
    expect(first.status).toBe(200);
    expect(first.body.summary).toMatchObject({ lotsCreated: 5, contractsCreated: 4, paymentsRegistered: 4 });
    const status = await request(app).get(url('/sync')).set('Authorization', `Bearer ${org.token}`);
    expect(status.body).toMatchObject({ mode: 'sync', sales: 4, base: { file: 'matriz.xlsx', units: 5 } });
  });

  test('the same file again has nothing to apply, and is never imported whole by accident', async () => {
    const same = await prepare(DAY_1);
    expect(same).toMatchObject({ mode: 'sync', counts: { new: 0, changed: 0, careful: 0, same: 5, gone: 0, behind: 0 }, units: [] });
    expect(same.base).toMatchObject({ file: 'matriz.xlsx', units: 5 });
    const again = await send('/prepared', DAY_1, { query: `&requestId=again-${stamp}` });
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/ya tiene datos/);
    expect((await sync(DAY_1, { mode: 'changes', units: [] })).status).toBe(400);
    expect((await send('/sync', DAY_1)).status).toBe(400);
    // Written another way, the same value is not a change
    const rewritten = [unitRow(1, { name: 'COMPRADOR  SYNC 1', phone: '310 555 0001', email: 'SYNC1@example.test', start: '2025-01-05' }), ...DAY_1.slice(1)];
    expect((await prepare(rewritten)).counts).toMatchObject({ changed: 0, careful: 0, same: 5 });
  });

  const DAY_2 = [
    unitRow(1, { phone: 3209990001 }), // a datum of the buyer
    unitRow(2, { paid: [1000000, 1000000, null] }), // a new payment
    unitRow(3, { day: 15 }), // the plan
    unitRow(4), // nothing
    unitRow(5, { paid: [1000000, null, null] }), // a new sale on a free unit
    unitRow(6), // a new unit
  ];

  test('what changed in the spreadsheet is told apart from what changed in Operix', async () => {
    // Meanwhile, in Operix: a corrected e-mail and a payment registered in the panel
    const { contract: sale1 } = await saleOf(1);
    await Client.updateOne({ _id: sale1.client._id }, { $set: { email: 'corregido@example.test' } });
    await payInOperix(4, 2);

    const diff = await prepare(DAY_2);
    expect(diff.counts).toMatchObject({ new: 2, changed: 3, careful: 0, same: 1, gone: 0, behind: 2 });
    expect(unitOf(diff, 1)).toMatchObject({ bucket: 'changed', apply: 'parts', tags: ['buyer'], row: 2 });
    expect(unitOf(diff, 1).changes).toEqual([expect.objectContaining({ id: 'phone1', status: 'clean', before: '3105550001', after: '3209990001' })]);
    expect(unitOf(diff, 2)).toMatchObject({ bucket: 'changed', apply: 'parts', tags: ['payments'] });
    expect(unitOf(diff, 2).changes).toEqual([expect.objectContaining({ id: 'pay:normal:2', label: 'Cuota 2', status: 'clean', before: '', after: '$ 1.000.000' })]);
    expect(unitOf(diff, 3)).toMatchObject({ bucket: 'changed', apply: 'row', tags: ['plan'] });
    expect(unitOf(diff, 3).changes).toEqual([expect.objectContaining({ id: 'paymentDay', before: '5', after: '15' })]);
    expect(unitOf(diff, 5)).toMatchObject({ bucket: 'new', apply: 'row', tags: ['sale'], changes: [] });
    expect(unitOf(diff, 6)).toMatchObject({ bucket: 'new', apply: 'row', tags: ['sale'] });
    expect(unitOf(diff, 4)).toBeUndefined();
    // What Operix has and the spreadsheet does not, with the title of the client's own column
    expect(diff.behind).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, label: 'Correo', column: 'CORREO', matrix: 'sync1@example.test', operix: 'corregido@example.test' }),
      expect.objectContaining({ row: 5, label: 'Cuota 2', column: 'CUOTA 2', matrix: '', operix: '$ 1.000.000' }),
    ]));
    // «Todo otra vez» would never touch the sale with a payment of its own, and says what it would overwrite
    expect(diff.all).toMatchObject({ rows: 5, protectedCount: 1, overwrites: 1 });
    expect(diff.all.protected[0]).toMatchObject({ row: 5, why: 'Tiene 1 pago registrado en Operix' });
    expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(5);
  });

  test('applying it changes only that: a field, a payment on its quota, or the row of a sale nobody touched', async () => {
    const diff = await prepare(DAY_2);
    const res = await sync(DAY_2, pick(diff));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Sincronización terminada' });
    expect(res.body.sync).toMatchObject({ mode: 'sync', counts: { fields: 1, payments: 1, rows: 3, skipped: 0, pending: 0, same: 1 }, skipped: [] });
    expect(res.body.sync.importer.summary).toMatchObject({ lotsCreated: 1, contractsCreated: 2 });

    // Unit 1: the phone changed, the e-mail corrected in Operix stays
    const one = await saleOf(1);
    expect(one.contract.client).toMatchObject({ phones: ['3209990001'], phone: '3209990001', email: 'corregido@example.test' });
    // Unit 2: the payment is on the quota that already existed, as an imported payment with its receipt
    const two = await saleOf(2);
    expect(two.quotas).toHaveLength(10);
    expect(two.quotas[1]).toMatchObject({ number: 2, amountPaid: 1000000, status: 'pagado', paymentMethod: 'Importado', paymentObservations: 'Pago importado desde Excel' });
    expect(two.quotas[1].receiptNumber).toBeGreaterThan(0);
    expect(two.quotas[1].receiptUrl).toBeTruthy();
    expect(String(two.quotas[1].paymentDate)).toBe(String(two.quotas[1].dueDate));
    const attempts = await PaymentAttempt.find({ contractId: two.contract._id }).sort({ createdAt: 1 }).lean();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ source: 'import', status: 'APROBADO', amount: 1000000, paymentType: 'TOTAL', receiptNumber: two.quotas[1].receiptNumber });
    expect(String(attempts[1].quotas[0].quotaId)).toBe(String(two.quotas[1]._id));
    // Unit 3: the plan changed and the sale had nothing of its own, so its row went through the importer
    const three = await saleOf(3);
    expect(three.contract.paymentDay).toBe(15);
    expect(three.quotas).toHaveLength(10);
    // Unit 4 was not in the selection: its payment of Operix is still there
    const four = await saleOf(4);
    expect(four.quotas[1]).toMatchObject({ amountPaid: 1000000, paymentMethod: 'Transferencia' });
    // Units 5 and 6: a new sale and a new unit
    expect((await saleOf(5)).contract.client.idNumber).toBe('70000005');
    expect((await saleOf(6)).quotas).toHaveLength(10);

    // The photo moved to the new file, and the synchronization left its record
    expect(await ImportSnapshot.countDocuments({ companyId: org.companyId })).toBe(6);
    const record = await ImportSync.findOne({ companyId: org.companyId }).sort({ at: -1 }).lean();
    expect(record).toMatchObject({ mode: 'sync', file: 'matriz.xlsx', counts: { fields: 1, payments: 1, rows: 3 } });
    expect(record.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Teléfonos', before: '3105550001', after: '3209990001', result: 'applied' }),
      expect.objectContaining({ label: 'Cuota 2', after: '$ 1.000.000', result: 'applied' }),
      expect.objectContaining({ label: 'Venta nueva', result: 'applied' }),
    ]));
    expect(await AuditLog.countDocuments({ tenantId: org.tenantId, action: 'IMPORT_SYNC' })).toBe(1);
    const status = await request(app).get(url('/sync')).set('Authorization', `Bearer ${org.token}`);
    expect(status.body.last).toMatchObject({ mode: 'sync', file: 'matriz.xlsx', by: 'Owner sync' });

    // The same file again: nothing left to apply, and the same request never applies twice
    expect((await prepare(DAY_2)).counts).toMatchObject({ new: 0, changed: 0, careful: 0, same: 6 });
    expect(await PaymentAttempt.countDocuments({ contractId: two.contract._id })).toBe(2);
  });

  const DAY_3 = [
    unitRow(1, { phone: 3001112222 }), // changed in the spreadsheet and in Operix
    free(2), // the sale is gone from the spreadsheet
    unitRow(3, { day: 15, id: 79999999, name: 'Beatriz Otra Persona' }), // another buyer
    unitRow(4, { day: 20, paid: [1000000, 1000000, 1000000] }), // the plan (the sale has a payment of Operix), the payment Operix already has and a new one
    unitRow(5, { paid: [1000000, null, null], note: 'Llamar en enero' }),
    // unit 6 is not in the file any more
  ];

  test('what cannot be applied safely is explained, never guessed', async () => {
    const { contract: sale1 } = await saleOf(1);
    await Client.updateOne({ _id: sale1.client._id }, { $set: { phones: ['3157770000'], phone: '3157770000' } });

    const diff = await prepare(DAY_3);
    expect(diff.counts).toMatchObject({ new: 0, changed: 1, careful: 4, same: 0, gone: 1 });
    expect(diff.gone).toEqual([expect.objectContaining({ row: 7, file: 'matriz.xlsx' })]);
    // Unit 1: the three differ → a conflict the person settles
    expect(unitOf(diff, 1).changes).toEqual([expect.objectContaining({
      id: 'phone1', status: 'conflict', before: '3209990001', after: '3001112222', operix: '3157770000', canUseFile: true,
    })]);
    // Unit 2: Operix never ends a contract on its own
    expect(unitOf(diff, 2)).toMatchObject({ bucket: 'careful', apply: null });
    expect(unitOf(diff, 2).changes[0]).toMatchObject({ id: 'saleGone', status: 'manual', note: expect.stringMatching(/termina el contrato/) });
    // Unit 3: another cédula with another name is another buyer, not a correction
    expect(unitOf(diff, 3).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'manual', before: '70000003', after: '79999999', operix: '70000003' })]);
    // Unit 4: the plan cannot be rebuilt (it has a payment of Operix), the new payment can be registered
    const four = unitOf(diff, 4);
    expect(four).toMatchObject({ bucket: 'careful', apply: 'parts' });
    expect(four.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'paymentDay', status: 'manual', note: expect.stringMatching(/1 pago registrado en Operix/), canUseFile: false }),
      expect.objectContaining({ id: 'pay:normal:2', status: 'match' }),
      expect.objectContaining({ id: 'pay:normal:3', status: 'clean' }),
    ]));
    expect(unitOf(diff, 5)).toMatchObject({ bucket: 'changed', apply: 'parts', tags: ['contract'] });
  });

  test('a conflict is settled by the person, what stays pending comes back, and a stale preview is not applied', async () => {
    const diff = await prepare(DAY_3);
    // Someone changes unit 5 in Operix after the preview
    const { contract: sale5 } = await saleOf(5);
    await Contract.updateOne({ _id: sale5._id }, { $set: { observations: 'Nota escrita en Operix' } });

    const res = await sync(DAY_3, pick(diff, { decisions: { [unitOf(diff, 1).unit]: { phone1: 'matrix' }, [unitOf(diff, 2).unit]: { saleGone: 'operix' } } }));
    expect(res.status).toBe(200);
    // Three units come back next time: another cédula, a plan with a payment made in Operix, and the stale one
    expect(res.body.sync.counts).toMatchObject({ fields: 1, payments: 1, rows: 0, kept: 1, skipped: 1, pending: 3 });
    expect(res.body.sync.skipped).toEqual([expect.objectContaining({ row: 6, why: expect.stringMatching(/Cambió en Operix mientras lo revisabas/) })]);
    expect((await saleOf(1)).contract.client.phones).toEqual(['3001112222']);
    expect((await saleOf(5)).contract.observations).toBe('Nota escrita en Operix');
    const four = await saleOf(4);
    expect(four.contract.paymentDay).toBe(5);
    expect(four.quotas[2]).toMatchObject({ number: 3, amountPaid: 1000000, status: 'pagado', paymentMethod: 'Importado' });
    expect(four.quotas[1]).toMatchObject({ amountPaid: 1000000, paymentMethod: 'Transferencia' });
    expect(await PaymentAttempt.countDocuments({ contractId: four.contract._id })).toBe(3);
    // The contract of unit 2 is still in force: the decision was to leave Operix as it is
    expect((await saleOf(2)).contract).toBeTruthy();

    const next = await prepare(DAY_3);
    // Decided or applied: not asked again. Left for later: here again
    expect(unitOf(next, 1)).toBeUndefined();
    expect(unitOf(next, 2)).toBeUndefined();
    expect(unitOf(next, 3).changes).toEqual([expect.objectContaining({ id: 'buyerId', status: 'manual' })]);
    expect(unitOf(next, 4).changes).toEqual([expect.objectContaining({ id: 'paymentDay', status: 'manual' })]);
    expect(unitOf(next, 5).changes).toEqual([expect.objectContaining({ id: 'notes', status: 'conflict', after: 'Llamar en enero', operix: 'Nota escrita en Operix' })]);
    const record = await ImportSync.findOne({ companyId: org.companyId }).sort({ at: -1 }).lean();
    expect(record.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Teléfonos', operix: '3157770000', result: 'applied' }),
      expect.objectContaining({ label: 'Venta', result: 'kept' }),
      expect.objectContaining({ label: 'Día de pago', result: 'manual' }),
    ]));
  });

  test('«Lo que le falta a tu Excel» downloads what Operix has and the spreadsheet does not', async () => {
    const res = await send('/sync/behind', DAY_3).buffer(true).parse((response, done) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/lo-que-le-falta-a-tu-excel\.xlsx/);
    const sheet = XLSX.read(res.body, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(sheet.Sheets[sheet.SheetNames[0]], { header: 1, defval: '' });
    expect(rows[0]).toEqual(['Unidad', 'Fila en tu archivo', 'Dato', 'Columna en tu archivo', 'En tu archivo', 'En Operix']);
    expect(rows).toEqual(expect.arrayContaining([expect.arrayContaining(['Correo', 'CORREO', 'sync1@example.test', 'corregido@example.test'])]));
  });

  test('«Todo otra vez» imports every row again, except the sales Operix protects', async () => {
    const res = await sync(DAY_2, { mode: 'all', units: [] });
    expect(res.status).toBe(200);
    expect(res.body.sync).toMatchObject({ mode: 'all', counts: { protected: 1, rows: 5 } });
    // Unit 4 has payments of its own in Operix: it is the only one left as it is
    expect(res.body.sync.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ row: 5, why: expect.stringMatching(/pago registrado en Operix/) })]));
    const four = await saleOf(4);
    expect(four.quotas[1]).toMatchObject({ amountPaid: 1000000, paymentMethod: 'Transferencia' });
    expect(await PaymentAttempt.countDocuments({ contractId: four.contract._id, source: { $ne: 'import' } })).toBe(1);
    // Unit 1 went through the importer: the e-mail of the file is back, as the warning said
    expect((await saleOf(1)).contract.client.email).toBe('sync1@example.test');
  });

  test('a project imported before the photos existed keeps a base first, and nothing is written', async () => {
    await ImportSnapshot.deleteMany({ companyId: org.companyId });
    const before = await prepare(DAY_2);
    expect(before).toMatchObject({ mode: 'baseline', sales: 6 });
    expect(before.all.protectedCount).toBeGreaterThan(0);
    expect((await sync(DAY_2, { mode: 'changes', units: [{ key: 'x', token: 'y' }] })).status).toBe(409);
    expect((await send('/prepared', DAY_2, { query: `&requestId=base-${stamp}` })).status).toBe(409);
    expect((await send('/sync/behind', DAY_2)).status).toBe(409);

    const contracts = await Contract.find({ companyId: org.companyId }).select('updatedAt').lean();
    const res = await send('/sync/baseline', DAY_2);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, units: 6 });
    expect(await ImportSnapshot.countDocuments({ companyId: org.companyId })).toBe(6);
    expect((await Contract.find({ companyId: org.companyId }).select('updatedAt').lean()).map((c) => String(c.updatedAt))).toEqual(contracts.map((c) => String(c.updatedAt)));
    expect(await AuditLog.countDocuments({ tenantId: org.tenantId, action: 'IMPORT_BASELINE' })).toBe(1);
    // Once it has a base it is a synchronization like any other, and the base is not replaced
    expect((await prepare(DAY_2)).mode).toBe('sync');
    expect((await send('/sync/baseline', DAY_2)).status).toBe(409);
  });

  test('a lot finished in «Revisión de datos» does not count as the base of the project', async () => {
    const photo = await ImportSnapshot.findOne({ companyId: org.companyId, row: 3 }).lean();
    await Promise.all([ImportSync.deleteMany({ companyId: org.companyId }), ImportSnapshot.deleteMany({ companyId: org.companyId, _id: { $ne: photo._id } })]);
    // One photo that is not of a fixed lot is an import: the project has a base
    expect((await prepare(DAY_2)).mode).toBe('sync');
    await ImportIssue.create({
      tenantId: org.tenantId, companyId: org.companyId, key: `fixed-${stamp}`, kind: 'sold_without_buyer', message: 'Sin comprador', file: photo.file, row: photo.row, status: 'resolved',
    });
    expect(await prepare(DAY_2)).toMatchObject({ mode: 'baseline', sales: 6 });
    expect((await send('/sync/baseline', DAY_2)).status).toBe(200);
    expect(await ImportSnapshot.countDocuments({ companyId: org.companyId })).toBe(6);
    expect((await ImportSnapshot.findById(photo._id).lean()).importedAt).toEqual(photo.importedAt);
    expect((await prepare(DAY_2)).mode).toBe('sync');
  });

  test('a row that the importer would not match to its sale is never imported whole', () => {
    const raw = (change) => ({
      ETAPA: 1, MANZANA: 'S', LOTE: 9, 'ESTADO DEL LOTE': 'Vendido', CEDULA: 70000009, NOMBRE: 'Comprador Sync 9', 'DIA DE PAGO': 5, 'CUOTA #1': 1000000, ...change,
    });
    const sale = {
      contract: { _id: 'c', status: 'FIRMADO', paymentDay: 5, importedAt: new Date() },
      client: { _id: 'k', idNumber: '70000009', name: 'Comprador Sync 9' },
      quotas: new Map([['normal:1', { type: 'normal', number: 1, value: 1000000, amountPaid: 1000000, status: 'pagado' }]]),
      movements: [],
    };
    const operix = { lot: { _id: 'l', status: 'vendido' }, sales: [sale] };
    const base = readSyncRow(raw(), 'lotes', 2);
    // The plan changed and nothing else: the row goes through the importer
    expect(diffUnit(readSyncRow(raw({ 'DIA DE PAGO': 15 }), 'lotes', 2), base, operix)).toMatchObject({ apply: 'row', protect: null });
    // The same change in a row that lost its cédula: the importer would create another buyer and another contract
    const lost = diffUnit(readSyncRow(raw({ CEDULA: null, 'DIA DE PAGO': 15 }), 'lotes', 2), base, operix);
    expect(lost).toMatchObject({ apply: null, protect: expect.stringMatching(/comprador/) });
    expect(lost.changes).toEqual([expect.objectContaining({ id: 'paymentDay', status: 'manual', note: expect.stringMatching(/misma cédula/) })]);
    // An emptied cell never clears what Operix has
    expect(diffUnit(readSyncRow(raw({ NOMBRE: null }), 'lotes', 2), base, operix).changes).toEqual([]);
  });

  test('only who can import synchronizes, and only in their own project', async () => {
    const anonymous = await request(app).post(url('/sync')).field('profile', JSON.stringify(profile)).field('selection', '{"mode":"all"}').attach('file', book(DAY_2), 'matriz.xlsx');
    expect(anonymous.status).toBe(401);
    expect((await request(app).get(url('/sync'))).status).toBe(401);
  });
});
