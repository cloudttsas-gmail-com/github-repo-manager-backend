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
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import AuditLog from '../src/models/AuditLog.js';
import { parseNumStringWithLocalization } from '../src/utils/math.js';

// Full import v2 (planes/2026-12-11-importacion-marbella-terminaciones-asesores.md, part 2): ESTADO DEL
// LOTE, CONTRATO FIRMADO, initial quotas without a limit, paz y salvo, exact values, advisors by cédula,
// the DESISTIMIENTOS sheet and «Validar sin importar». Every buyer and advisor here is made up.
const stamp = Date.now();
const password = 'Password123!';
const doc = (n) => `7${String(stamp).slice(-7)}${n}`;

const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'ESTADO DEL LOTE', 'CONTRATOS', 'CONTRATO', 'CONTRATO FIRMADO',
  'NEGOCIACIÓN', 'PRECIO LOTE', 'VALOR TOTAL', 'ASESOR', 'CEDULA ASESOR', 'CEDULA', 'NOMBRE', 'TELEFONO N1', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS',
  'VALOR CUOTA', 'DIA DE PAGO', '# CUOTA INICIAL'];
for (let j = 1; j <= 5; j++) HEAD.push(`CUOTA INICIAL ${j}`, 'METODO DE PAGO');
HEAD.push('CUOTA INICIAL CONSOLIDADA', 'METODO DE PAGO');
for (let j = 1; j <= 6; j++) HEAD.push(`CUOTA #${j}`, 'METODO DE PAGO');
HEAD.push('PAZ Y SALVO', 'FECHA PAZ Y SALVO', 'OBSERVACIONES');

/** One row from named values; quotas as { initial: [[value, method]…], normal: [[value, method]…] }. */
const makeRow = (v, head = HEAD) => {
  const row = head.map(() => '');
  const set = (name, value, nth = 0) => {
    let seen = -1;
    const idx = head.findIndex((h) => h === name && (seen += 1) === nth);
    if (idx >= 0) row[idx] = value;
  };
  Object.entries(v).forEach(([k, value]) => { if (!['initial', 'normal'].includes(k)) set(k, value); });
  (v.initial || []).forEach(([value, method], i) => {
    const idx = head.indexOf(`CUOTA INICIAL ${i + 1}`);
    row[idx] = value;
    row[idx + 1] = method || '';
  });
  (v.normal || []).forEach(([value, method], i) => {
    const idx = head.indexOf(`CUOTA #${i + 1}`);
    row[idx] = value;
    row[idx + 1] = method || '';
  });
  return row;
};

const book = (rows, terminated) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'INVENTARIO');
  if (terminated) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(terminated), 'Desistimientos');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

const base = (n, extra = {}) => ({
  ETAPA: 'Etapa V2', MANZANA: 'B', LOTE: String(n), 'FECHA CONTRATO (SELECCIONAR)': '10-01-25', 'AREA TOTAL': 120.5,
  NEGOCIACIÓN: 'Crédito directo', CEDULA: doc(n), NOMBRE: `Comprador Ficticio ${n}`, 'TELEFONO N1': '3000000000',
  'NUMERO DE CUOTAS ': 6, 'FECHA INICIO CUOTAS': '05-03-25', 'VALOR CUOTA': 1234567.89, 'DIA DE PAGO': 5,
  ...extra,
});

describe('Full import v2', () => {
  let org;
  const q = () => `companyId=${org.companyId}`;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const upload = (buffer, query = '') => auth(request(app).post(`/api/import/excel?${q()}${query}`)).attach('file', buffer, 'cartera.xlsx');
  const lotOf = (n) => Lot.findOne({ companyId: org.companyId, stage: 'Etapa V2', lotNumber: String(n) });
  const contractOf = async (n, status) => {
    const lot = await lotOf(n);
    return Contract.findOne({ lot: lot._id, ...(status ? { status } : { status: { $ne: 'TERMINADO' } }) });
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@importv2.test`, password, confirmPassword: password,
      tenantName: `Tenant importv2 ${stamp}`, companyName: `Company importv2 ${stamp}`,
    });
    const company = res.body.data.company;
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    const members = await User.find({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: members.map((m) => m.accountId) } });
    await PaymentAttempt.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /importv2\.test$/ });
  });

  it('reads numbers exactly: numeric cells pass through and text uses the Colombian separators', () => {
    expect(parseNumStringWithLocalization(29999999.4)).toBe(29999999.4);
    expect(parseNumStringWithLocalization('29.999.999,4')).toBe(29999999.4);
    expect(parseNumStringWithLocalization('29999999.4')).toBe(29999999.4);
    expect(parseNumStringWithLocalization('$ 1.250.000')).toBe(1250000);
    expect(parseNumStringWithLocalization('1,250,000')).toBe(1250000);
    expect(parseNumStringWithLocalization('1.250')).toBe(1250);
    expect(parseNumStringWithLocalization('12,5')).toBe(12.5);
    expect(parseNumStringWithLocalization('100 m2')).toBe(100);
    expect(parseNumStringWithLocalization('')).toBe(0);
    expect(parseNumStringWithLocalization('abc')).toBe(0);
  });

  describe('main sheet', () => {
    let advisorMember;
    let res;

    beforeAll(async () => {
      // An advisor already on the team with a cédula: the import links it
      const account = await UserAccount.create({ email: `asesor.${stamp}@importv2.test`, passwordHash: password, fullName: 'Asesora Existente' });
      advisorMember = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'vendedor', documentNumber: doc(90) });

      const rows = [
        // 1: Vendido, wins over CONTRATOS; CONTRATO (singular, Si/No) is not a state; exact values; 5 initial quotas
        makeRow(base(1, {
          'ESTADO DEL LOTE': 'vendido', CONTRATOS: 'DISPONIBLE', CONTRATO: 'No', 'CONTRATO FIRMADO': 'Si', 'PRECIO LOTE': 30000000.6, 'VALOR TOTAL': 29999999.4,
          ASESOR: 'Asesora Existente', 'CEDULA ASESOR': doc(90), '# CUOTA INICIAL': 5,
          'PAZ Y SALVO': 'PAZ Y SALVO', 'FECHA PAZ Y SALVO': '20-11-25',
          initial: [[1000000.5, 'Efectivo'], [1000000, 'Transferencia'], [1000000, 'Consignación'], [500000.25, 'Efectivo'], [250000, 'Nequi']],
          normal: [[1234567.89, 'Transferencia'], [600000, 'Efectivo']],
        })),
        // 2: Apartado with a new advisor (cédula with dots) that the import creates without access
        makeRow(base(2, { 'ESTADO DEL LOTE': 'Apartado', 'CONTRATO FIRMADO': 'No', 'VALOR TOTAL': 20000000, ASESOR: 'Asesor Nuevo', 'CEDULA ASESOR': `${doc(91).slice(0, 2)}.${doc(91).slice(2)}`, initial: [[500000, 'Efectivo']] })),
        // 3: Vendido, same new advisor again (one profile) and no CONTRATO FIRMADO cell
        makeRow(base(3, { 'ESTADO DEL LOTE': 'VENDIDO', 'VALOR TOTAL': 25000000, ASESOR: 'Asesor Nuevo', 'CEDULA ASESOR': doc(91), initial: [[2000000, '']] })),
        // 4: name without cédula: only the text, no profile
        makeRow(base(4, { 'ESTADO DEL LOTE': 'Vendido', 'VALOR TOTAL': 18000000, ASESOR: 'Asesor Sin Cedula', initial: [[1000000, 'Efectivo']] })),
        // 5: Disponible
        makeRow({ ETAPA: 'Etapa V2', MANZANA: 'B', LOTE: '5', 'ESTADO DEL LOTE': 'Disponible', 'PRECIO LOTE': 15000000.75 }),
        // 6: a state Operix does not know
        makeRow(base(6, { 'ESTADO DEL LOTE': 'Reservado' })),
        // 7: no ESTADO DEL LOTE: the old CONTRATOS column still works, CONTRATO (Si) is ignored
        makeRow(base(7, { CONTRATOS: 'FIRMADO', CONTRATO: 'Si', 'VALOR TOTAL': 10000000, initial: [[1000000, 'Efectivo']] })),
      ];
      res = await upload(book(rows));
    });

    it('answers with the summary, the advisors and the row with an unknown state', () => {
      expect(res.statusCode).toBe(200);
      expect(res.body.errors).toEqual([expect.stringMatching(/^Fila 7: ESTADO DEL LOTE «Reservado» no es válido/)]);
      expect(res.body.summary).toMatchObject({ advisorsCreated: 1, advisorsLinked: 1, contractsWithAdvisor: 3, contractsCreated: 5 });
      expect(res.body.advisors).toEqual(expect.arrayContaining([
        { fullName: 'Asesor Nuevo', documentNumber: doc(91), action: 'created' },
        expect.objectContaining({ id: String(advisorMember._id), action: 'linked', fullName: 'Asesora Existente' }),
      ]));
    });

    it('ESTADO DEL LOTE wins over CONTRATOS and CONTRATO is not read as the state', async () => {
      expect((await lotOf(1)).status).toBe('vendido');
      expect((await contractOf(1)).status).toBe('FIRMADO');
      expect((await lotOf(2)).status).toBe('apartado');
      expect((await contractOf(2)).status).toBe('APARTADO');
      expect((await lotOf(3)).status).toBe('vendido');
      const lot5 = await lotOf(5);
      expect(lot5.status).toBe('disponible');
      expect(await Contract.countDocuments({ lot: lot5._id })).toBe(0);
      expect(await lotOf(6)).toBeNull();
      expect((await lotOf(7)).status).toBe('vendido');
      expect((await contractOf(7)).status).toBe('FIRMADO');
    });

    it('CONTRATO FIRMADO sets the legal status only when the cell says it', async () => {
      expect((await contractOf(1)).legalStatus).toBe('firmado');
      expect((await contractOf(2)).legalStatus).toBe('sin_firmar');
      expect((await contractOf(3)).legalStatus).toBeUndefined();
    });

    it('keeps exact values: list price, contract value, quotas and payments', async () => {
      const lot1 = await lotOf(1);
      expect(lot1.price).toBe(30000000.6);
      expect(lot1.area).toBe(120.5);
      const contract = await contractOf(1);
      expect(contract.totalValue).toBe(29999999.4);
      expect(contract.installmentValue).toBe(1234567.89);
      expect((await lotOf(3)).price).toBe(25000000); // without PRECIO LOTE, the value of the sale
      expect((await lotOf(5)).price).toBe(15000000.75);
      const quota1 = await Quota.findOne({ contract: contract._id, type: 'normal', number: 1 });
      expect(quota1.amountPaid).toBe(1234567.89);
      expect(quota1.status).toBe('pagado');
      const payments = await PaymentAttempt.find({ contractId: contract._id }).sort({ amount: 1 });
      expect(payments.map((p) => p.amount)).toEqual([250000, 500000.25, 600000, 1000000, 1000000, 1000000.5, 1234567.89]);
    });

    it('reads every CUOTA INICIAL column (5 here) with its METODO DE PAGO and its count', async () => {
      const contract = await contractOf(1);
      expect(contract.initialQuotasCount).toBe(5);
      const initial = await Quota.find({ contract: contract._id, type: 'inicial' }).sort({ number: 1 });
      expect(initial.map((x) => x.number)).toEqual([1, 2, 3, 4, 5]);
      expect(initial.map((x) => x.value)).toEqual([1000000.5, 1000000, 1000000, 500000.25, 250000]);
      expect(initial.map((x) => x.paymentMethod)).toEqual(['Efectivo', 'Transferencia', 'Consignación', 'Efectivo', 'Nequi']);
      // CONSOLIDADA is not an initial quota
      expect(await Quota.countDocuments({ contract: contract._id, type: 'inicial' })).toBe(5);
    });

    it('stores the paz y salvo with its date', async () => {
      const contract = await contractOf(1);
      expect(contract.pazYSalvo.issued).toBe(true);
      expect(contract.pazYSalvo.date.toISOString().slice(0, 10)).toBe('2025-11-20');
      expect((await contractOf(3)).pazYSalvo).toBeUndefined();
    });

    it('links advisors by cédula, creates one profile without access per new cédula and keeps the name alone as text', async () => {
      const c1 = await contractOf(1);
      expect(String(c1.sellerId)).toBe(String(advisorMember._id));
      expect(c1.commercial).toBe('Asesora Existente');
      expect(String((await lotOf(1)).sellerId)).toBe(String(advisorMember._id));

      const created = await User.findOne({ tenantId: org.tenantId, documentNumber: doc(91) }).populate('accountId');
      expect(created.role).toBe('vendedor');
      expect(created.accountId.fullName).toBe('Asesor Nuevo');
      expect(created.accountId.noAccess).toBe(true);
      expect(created.accountId.email).toMatch(/@sin-acceso\.operix\.invalid$/);
      expect(created.accountId.phone || '').toBe('');
      expect(await UserCompany.countDocuments({ userId: created._id, companyId: org.companyId, role: 'vendedor' })).toBe(1);
      expect(String((await contractOf(2)).sellerId)).toBe(String(created._id));
      expect(String((await contractOf(3)).sellerId)).toBe(String(created._id));

      const c4 = await contractOf(4);
      expect(c4.sellerId).toBeUndefined();
      expect(c4.commercial).toBe('Asesor Sin Cedula');
      // The cédula of the advisor is never copied into the contract
      expect(JSON.stringify(c1.toObject())).not.toContain(doc(90));

      // The profile without access cannot sign in
      const login = await request(app).post('/api/auth/login').send({ email: created.accountId.email, password: 'anything-at-all' });
      expect(login.statusCode).toBe(401);

      // Equipo shows it as incomplete, with its cédula and without the internal email
      const team = await auth(request(app).get('/api/admin-users/all?limit=50'));
      const row = team.body.data.users.find((u) => u.id === String(created._id));
      expect(row).toMatchObject({ documentNumber: doc(91), profileIncomplete: true, accessLabel: 'Perfil incompleto, sin acceso', email: '' });
    });

    it('importing again links the profile created before instead of making another one', async () => {
      const again = await upload(book([makeRow(base(3, { 'ESTADO DEL LOTE': 'Vendido', 'VALOR TOTAL': 25000000, ASESOR: 'Asesor Nuevo', 'CEDULA ASESOR': doc(91), initial: [[2000000, '']] }))]));
      expect(again.body.summary).toMatchObject({ advisorsCreated: 0, advisorsLinked: 1 });
      expect(await User.countDocuments({ tenantId: org.tenantId, documentNumber: doc(91) })).toBe(1);
    });

    it('exports the paz y salvo, the signed contract, the list price and the advisor\'s cédula', async () => {
      const file = await auth(request(app).get(`/api/import/export?${q()}`)).buffer(true)
        .parse((r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
      expect(file.statusCode).toBe(200);
      const rows = XLSX.utils.sheet_to_json(XLSX.read(file.body, { type: 'buffer' }).Sheets['Datos Exportados'], { defval: '' });
      const row1 = rows.find((r) => String(r.LOTE) === '1' && r.ETAPA === 'Etapa V2');
      expect(row1['PAZ Y SALVO']).toBe('PAZ Y SALVO');
      expect(row1['CONTRATO FIRMADO']).toBe('Si');
      expect(row1['PRECIO LOTE']).toBe(30000000.6);
      expect(row1['VALOR TOTAL']).toBe(29999999.4);
      expect(row1['CEDULA ASESOR']).toBe(doc(90));
      expect(row1['CUOTA INICIAL 5']).toBe(250000);
      expect(row1['CUOTA #1']).toBe(1234567.89);
      // Pending quotas are not exported as paid
      expect(row1['CUOTA #3']).toBe('');
    });
  });

  describe('DESISTIMIENTOS sheet', () => {
    const TERM_HEAD = [...HEAD, 'FECHA TERMINACION', 'TIPO TERMINACION', 'MOTIVO'];
    const terminatedRows = () => [
      TERM_HEAD,
      // Lot 1 is sold to someone else today: the old buyer desisted
      makeRow({
        ...base(1, { CEDULA: doc(50), NOMBRE: 'Desistente Ficticio', 'VALOR TOTAL': 28000000, 'FECHA TERMINACION': '15-06-25', 'TIPO TERMINACION': 'Mutuo acuerdo', MOTIVO: 'Acuerdo con la inmobiliaria' }),
        'CEDULA ASESOR': doc(90), ASESOR: 'Asesora Existente',
        initial: [[3000000, 'Transferencia']], normal: [[1234567.89, 'Efectivo'], [500000, 'Efectivo']],
      }, TERM_HEAD),
      // Lot 5 is available: a desistimiento without type (default) and without motive
      makeRow(base(5, { CEDULA: doc(51), NOMBRE: 'Otro Desistente', 'VALOR TOTAL': 15000000, 'FECHA TERMINACION': '01-02-25', initial: [[1500000, 'Efectivo']] }), TERM_HEAD),
      // A type Operix does not know
      makeRow(base(1, { CEDULA: doc(52), NOMBRE: 'Tercero', 'FECHA TERMINACION': '01-02-25', 'TIPO TERMINACION': 'abandono' }), TERM_HEAD),
      // A lot that does not exist
      makeRow(base(99, { CEDULA: doc(53), NOMBRE: 'Cuarto', 'FECHA TERMINACION': '01-02-25' }), TERM_HEAD),
    ];
    const mainRow = () => makeRow(base(1, { 'ESTADO DEL LOTE': 'Vendido', 'VALOR TOTAL': 29999999.4, initial: [[1000000.5, 'Efectivo']] }));
    let first;

    beforeAll(async () => {
      first = await upload(book([mainRow()], terminatedRows()));
    });

    it('imports each row as a historical terminated contract without changing the lot', async () => {
      expect(first.statusCode).toBe(200);
      expect(first.body.summary).toMatchObject({ terminatedRows: 4, terminatedContractsCreated: 2, terminatedContractsReplaced: 0 });
      expect(first.body.errors).toEqual([
        expect.stringMatching(/^DESISTIMIENTOS fila 4: TIPO TERMINACION «abandono» no es válido/),
        expect.stringMatching(/^DESISTIMIENTOS fila 5: el lote .* no existe/),
      ]);

      const lot1 = await lotOf(1);
      expect(lot1.status).toBe('vendido');
      const terminated = await Contract.findOne({ lot: lot1._id, status: 'TERMINADO' }).populate('client');
      expect(terminated.client.name).toBe('Desistente Ficticio');
      expect(terminated.termination).toMatchObject({ type: 'mutuo_acuerdo', reason: 'Acuerdo con la inmobiliaria', historical: true, paidAmount: 3000000 + 1234567.89 + 500000 });
      expect(terminated.termination.date.toISOString().slice(0, 10)).toBe('2025-06-15');
      expect(String(terminated.sellerId)).toBe(String((await User.findOne({ tenantId: org.tenantId, documentNumber: doc(90) }))._id));
      // The sale in force is untouched
      expect((await contractOf(1)).status).toBe('FIRMADO');

      const lot5 = await lotOf(5);
      expect(lot5.status).toBe('disponible');
      const t5 = await Contract.findOne({ lot: lot5._id, status: 'TERMINADO' });
      expect(t5.termination).toMatchObject({ type: 'desistimiento', reason: expect.stringMatching(/DESISTIMIENTOS/) });
    });

    it('its paid quotas become approved payments with receipts', async () => {
      const lot1 = await lotOf(1);
      const terminated = await Contract.findOne({ lot: lot1._id, status: 'TERMINADO' });
      const quotas = await Quota.find({ contract: terminated._id }).sort({ type: 1, number: 1 });
      expect(quotas.filter((x) => x.status === 'pagado')).toHaveLength(2);
      const payments = await PaymentAttempt.find({ contractId: terminated._id }).sort({ amount: 1 });
      expect(payments.map((p) => p.amount)).toEqual([500000, 1234567.89, 3000000]);
      expect(payments.every((p) => p.status === 'APROBADO' && p.source === 'import' && p.receiptNumber > 0)).toBe(true);
      // Each payment points at a quota of the terminated contract that carries the same receipt
      for (const p of payments) {
        const quota = await Quota.findById(p.quotas[0].quotaId);
        expect(String(quota.contract)).toBe(String(terminated._id));
        expect(quota.receiptNumber).toBe(p.receiptNumber);
      }
    });

    it('importing the same file again creates no duplicates and keeps the receipt numbers', async () => {
      const lot1 = await lotOf(1);
      const before = await Contract.findOne({ lot: lot1._id, status: 'TERMINADO' });
      const receiptsBefore = (await PaymentAttempt.find({ contractId: before._id })).map((p) => p.receiptNumber).sort();
      const again = await upload(book([mainRow()], terminatedRows()));
      expect(again.body.summary).toMatchObject({ terminatedContractsCreated: 0, terminatedContractsReplaced: 2 });
      const terminated = await Contract.find({ companyId: org.companyId, status: 'TERMINADO' });
      expect(terminated).toHaveLength(2);
      const after = await PaymentAttempt.find({ contractId: terminated.find((c) => String(c.lot) === String(lot1._id))._id });
      expect(after.map((p) => p.receiptNumber).sort()).toEqual(receiptsBefore);
      expect(await PaymentAttempt.countDocuments({ contractId: before._id })).toBe(0);
      expect(await Client.countDocuments({ companyId: org.companyId, idNumber: doc(50) })).toBe(1);
    });
  });

  describe('quota count and dates from the matrix', () => {
    let res;
    beforeAll(async () => {
      res = await upload(book([
        // No NUMERO DE CUOTAS: the payments up to CUOTA #4 set it
        makeRow(base(61, { 'ESTADO DEL LOTE': 'Vendido', 'NUMERO DE CUOTAS ': '', normal: [[100], [100], [100], [50.5]] })),
        // NUMERO DE CUOTAS 2 but paid up to CUOTA #5: nothing is dropped
        makeRow(base(62, { 'ESTADO DEL LOTE': 'Vendido', 'NUMERO DE CUOTAS ': 2, 'VALOR CUOTA': 100, normal: [[100], [100], [100], [100], [70]] })),
        // Vendido without cédula nor payments: skipped, but said
        makeRow(base(63, { 'ESTADO DEL LOTE': 'Vendido', CEDULA: '', OBSERVACIONES: 'Proceso pendiente' })),
        // The same day as a date cell, a text and a serial
        makeRow(base(64, { 'ESTADO DEL LOTE': 'Vendido', 'FECHA CONTRATO (SELECCIONAR)': new Date(Date.UTC(2025, 0, 10)) })),
        makeRow(base(65, { 'ESTADO DEL LOTE': 'Vendido', 'FECHA CONTRATO (SELECCIONAR)': '10/01/2025' })),
        makeRow(base(66, { 'ESTADO DEL LOTE': 'Vendido', 'FECHA CONTRATO (SELECCIONAR)': 45667 })),
        // Apartado with payments: no quotas (only signed sales get them), and it says so
        makeRow(base(67, { 'ESTADO DEL LOTE': 'Apartado', normal: [[300]] })),
      ]));
    });

    it('without NUMERO DE CUOTAS takes the highest paid quota as the count and warns', async () => {
      expect(res.statusCode).toBe(200);
      const contract = await contractOf(61);
      expect(contract.installmentsCount).toBe(4);
      const quotas = await Quota.find({ contract: contract._id, type: 'normal' }).sort({ number: 1 });
      expect(quotas.map((x) => x.amountPaid)).toEqual([100, 100, 100, 50.5]);
      expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^Fila \d+: sin NUMERO DE CUOTAS; se tomaron 4 cuotas por los pagos del archivo/)]));
    });

    it('with a smaller NUMERO DE CUOTAS still imports every paid quota and warns', async () => {
      const contract = await contractOf(62);
      const quotas = await Quota.find({ contract: contract._id, type: 'normal' }).sort({ number: 1 });
      expect(quotas.map((x) => x.amountPaid)).toEqual([100, 100, 100, 100, 70]);
      expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/NUMERO DE CUOTAS es 2 pero hay pagos hasta la cuota 5/)]));
    });

    it('a Vendido row without cédula nor payments is skipped with a warning', async () => {
      expect(await contractOf(63)).toBeNull();
      expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/Vendido sin cédula ni pagos.*Proceso Juridico/)]));
    });

    it('payments on a sale that is not signed are not imported, and it says so', async () => {
      expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/no está firmado \(APARTADO\); los pagos .* no se importan/)]));
    });

    it('a date cell, a DD/MM/YYYY text and a serial store the same day', async () => {
      const dates = await Promise.all([64, 65, 66].map(async (n) => (await contractOf(n)).contractDate.toISOString()));
      expect(dates).toEqual(['2025-01-10T17:00:00.000Z', '2025-01-10T17:00:00.000Z', '2025-01-10T17:00:00.000Z']);
    });
  });

  describe('Validar sin importar (dryRun)', () => {
    it('answers the same summary, errors and warnings and writes nothing', async () => {
      const counts = async () => Promise.all([Lot, Client, Contract, Quota, PaymentAttempt].map((M) => M.countDocuments({ companyId: org.companyId })))
        .then(async (list) => [...list, await User.countDocuments({ tenantId: org.tenantId })]);
      const before = await counts();
      const lot1Before = await lotOf(1);
      const rows = [
        makeRow(base(1, { 'ESTADO DEL LOTE': 'Disponible' })),
        makeRow(base(20, { 'ESTADO DEL LOTE': 'Vendido', 'VALOR TOTAL': 9000000, ASESOR: 'Asesor Prueba', 'CEDULA ASESOR': doc(92), initial: [[900000, 'Efectivo']] })),
        makeRow(base(21, { 'ESTADO DEL LOTE': 'Otro' })),
      ];
      const terminated = [[...HEAD, 'FECHA TERMINACION'], makeRow(base(20, { CEDULA: doc(60), NOMBRE: 'Desiste Prueba', 'FECHA TERMINACION': '01-02-25', initial: [[100000, 'Efectivo']] }), [...HEAD, 'FECHA TERMINACION'])];
      const res = await upload(book(rows, terminated), '&dryRun=true');
      expect(res.statusCode).toBe(200);
      expect(res.body.dryRun).toBe(true);
      expect(res.body.summary).toMatchObject({ lotsCreated: 1, advisorsCreated: 1, contractsCreated: 1, terminatedContractsCreated: 1, paymentsRegistered: 2 });
      expect(res.body.errors).toEqual([expect.stringMatching(/^Fila 4: ESTADO DEL LOTE «Otro»/)]);
      expect(await counts()).toEqual(before);
      expect((await lotOf(1)).status).toBe(lot1Before.status);
      expect(await User.exists({ tenantId: org.tenantId, documentNumber: doc(92) })).toBeNull();
    });
  });

  it('the template has the new columns and a DESISTIMIENTOS sheet', async () => {
    const template = await request(app).get('/api/import/template?propertyType=lotes').buffer(true)
      .parse((r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
    const wb = XLSX.read(template.body, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Plantilla Importación', 'DESISTIMIENTOS']);
    const [headers] = XLSX.utils.sheet_to_json(wb.Sheets['Plantilla Importación'], { header: 1 });
    for (const column of ['ESTADO DEL LOTE', 'CONTRATO FIRMADO', 'PRECIO LOTE', 'CEDULA ASESOR', 'PAZ Y SALVO', 'FECHA PAZ Y SALVO', 'CUOTA INICIAL 5']) {
      expect(headers).toContain(column);
    }
    expect(headers).not.toContain('CONTRATOS');
    expect(headers[headers.indexOf('CUOTA INICIAL 4') + 1]).toBe('METODO DE PAGO');
    const [termHeaders] = XLSX.utils.sheet_to_json(wb.Sheets.DESISTIMIENTOS, { header: 1 });
    expect(termHeaders).toEqual(expect.arrayContaining(['FECHA TERMINACION', 'TIPO TERMINACION', 'MOTIVO', 'CEDULA', 'CUOTA INICIAL 1']));
  });
});
