import 'dotenv/config';
import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import { generateAccessToken } from '../src/utils/jwt.js';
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
import Commission from '../src/models/Commission.js';
import CommissionPlan from '../src/models/CommissionPlan.js';

// «Actualizar columnas desde un archivo ya importado» (planes/2026-12-11-importacion-marbella-terminaciones-asesores.md,
// part 5): the rows find their lot and contract in force, only the chosen columns change, empty cells clear nothing
// unless asked, and a new advisor goes through the commission like «Vincular asesor». Every person here is made up.
const stamp = Date.now();
const password = 'Password123!';
const doc = (n) => `6${String(stamp).slice(-7)}${n}`;

const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'ESTADO DEL LOTE', 'CONTRATO FIRMADO', 'VALOR TOTAL', 'ASESOR', 'CEDULA ASESOR',
  'CEDULA', 'NOMBRE', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'CUOTA INICIAL 1', 'METODO DE PAGO',
  'COMPORTAMIENTO CLIENTE', 'Proceso Juridico', 'PAZ Y SALVO', 'FECHA PAZ Y SALVO', 'OBSERVACIONES'];
const makeRow = (v) => HEAD.map((h) => (v[h] === undefined ? '' : v[h]));
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows.map(makeRow)]), 'INVENTARIO');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const sale = (n, extra = {}) => ({
  ETAPA: 'Etapa U', MANZANA: 'A', LOTE: String(n), 'FECHA CONTRATO (SELECCIONAR)': '10-01-25', 'ESTADO DEL LOTE': 'Vendido', 'VALOR TOTAL': 20000000,
  CEDULA: doc(n), NOMBRE: `Comprador Ficticio ${n}`, 'NUMERO DE CUOTAS ': 3, 'FECHA INICIO CUOTAS': '05-03-25', 'VALOR CUOTA': 1000000, 'DIA DE PAGO': 5,
  'CUOTA INICIAL 1': 2000000, 'METODO DE PAGO': 'Efectivo', ...extra,
});

describe('Update columns from an imported file', () => {
  let org;
  let teamAdvisor; // on the team with a cédula
  let plainSeller; // a project seller without a cédula
  let importedAdvisor; // the profile without access the import creates
  const q = () => `companyId=${org.companyId}`;
  const auth = (req, token = org.token) => req.set('Authorization', `Bearer ${token}`);
  const send = (rows, fields = {}, query = '') => {
    let req = auth(request(app).post(`/api/import/update-columns?${q()}${query}`)).attach('file', book(rows), 'cartera.xlsx');
    Object.entries(fields).forEach(([k, v]) => { req = req.field(k, typeof v === 'string' ? v : JSON.stringify(v)); });
    return req;
  };
  const preview = (rows, fields) => send(rows, fields, '&dryRun=true');
  const lotOf = (n) => Lot.findOne({ companyId: org.companyId, stage: 'Etapa U', lotNumber: String(n) });
  const contractOf = async (n) => Contract.findOne({ lot: (await lotOf(n))._id, status: { $ne: 'TERMINADO' } });
  const member = async (fullName, documentNumber) => {
    const account = await UserAccount.create({ email: `m.${documentNumber || fullName.length}.${stamp}@colupdate.test`, passwordHash: password, fullName });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'vendedor', status: 'active', ...(documentNumber && { documentNumber }) });
    await UserCompany.create({ userId: user._id, companyId: org.companyId, tenantId: org.tenantId, role: 'vendedor' });
    return user;
  };

  // The file of the update: lot 1 to the team advisor (same cédula) and signed with paz y salvo, lot 2 to the
  // seller found by name, lot 3 to an advisor Operix does not know, lot 4 available, lot 5 missing, lot 6 of another buyer
  const updateRows = () => [
    sale(1, { ASESOR: 'Asesora Equipo', 'CEDULA ASESOR': doc(91), 'CONTRATO FIRMADO': 'Si', 'PAZ Y SALVO': 'PAZ Y SALVO', 'FECHA PAZ Y SALVO': '20-11-25', 'COMPORTAMIENTO CLIENTE': 'Evasivo - Conflictivo' }),
    sale(2, { ASESOR: 'vendedor sin cedula', OBSERVACIONES: 'Observación nueva' }),
    sale(3, { ASESOR: 'Asesor Desconocido', 'CEDULA ASESOR': doc(99), OBSERVACIONES: 'Obs 3' }),
    { ETAPA: 'Etapa U', MANZANA: 'A', LOTE: '4', 'ESTADO DEL LOTE': 'Disponible' },
    sale(5),
    sale(6, { CEDULA: doc(77) }),
    sale(2, { OBSERVACIONES: 'Otra observación' }),
  ];

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${stamp}@colupdate.test`, password, confirmPassword: password,
      tenantName: `Tenant colupdate ${stamp}`, companyName: `Company colupdate ${stamp}`,
    });
    const company = res.body.data.company;
    org = { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId) };
    teamAdvisor = await member('Asesora Equipo', doc(91));
    plainSeller = await member('Vendedor Sin Cédula');
    await CommissionPlan.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Plan', baseType: 'fixed', baseValue: 1000, milestones: [{ key: 'INITIAL_QUOTA', portion: 1 }] });

    const imported = await auth(request(app).post(`/api/import/excel?${q()}`)).attach('file', book([
      sale(1, { ASESOR: 'Asesor Viejo', 'CEDULA ASESOR': doc(90), 'CONTRATO FIRMADO': 'No', 'COMPORTAMIENTO CLIENTE': 'Bueno', 'Proceso Juridico': 'Ninguno', OBSERVACIONES: 'Obs inicial' }),
      sale(2, { OBSERVACIONES: 'Obs 2' }),
      sale(3),
      { ETAPA: 'Etapa U', MANZANA: 'A', LOTE: '4', 'ESTADO DEL LOTE': 'Disponible' },
      sale(6),
    ]), 'cartera.xlsx');
    expect(imported.statusCode).toBe(200);
    expect(imported.body.errors).toEqual([]);
    importedAdvisor = await User.findOne({ tenantId: org.tenantId, documentNumber: doc(90) });
    // Lot 1 already has a commission with nothing filed: it follows the new advisor
    const c1 = await contractOf(1);
    await Commission.create({ tenantId: org.tenantId, companyId: org.companyId, contractId: c1._id, sellerId: importedAdvisor._id, totalAmount: 1000, installments: [{ milestoneKey: 'INITIAL_QUOTA', amount: 1000, status: 'PENDING' }] });
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    const members = await User.find({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: members.map((m) => m.accountId) } });
    for (const Model of [Commission, CommissionPlan, PaymentAttempt, Quota, Contract, Client, Lot, AuditLog, UserCompany, User, Company]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  it('lists the columns it can update', async () => {
    const res = await auth(request(app).get(`/api/import/update-columns?${q()}`));
    expect(res.statusCode).toBe(200);
    expect(res.body.data.columns.map((c) => c.key)).toEqual(['advisor', 'pazYSalvo', 'legalStatus', 'juridicalRequirement', 'observations', 'behavior']);
    expect(res.body.data.columns.find((c) => c.key === 'advisor').clearable).toBe(false);
  });

  it('asks for at least one supported column', async () => {
    expect((await preview(updateRows(), {})).statusCode).toBe(400);
    expect((await preview(updateRows(), { columns: ['precio'] })).statusCode).toBe(400);
  });

  it('only the import permission can use it', async () => {
    const account = await UserAccount.create({ email: `seller.${stamp}@colupdate.test`, passwordHash: password, fullName: 'Vendedor' });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'vendedor', status: 'active' });
    const token = generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role: 'vendedor', companies: [org.companyId] });
    const res = await auth(request(app).post(`/api/import/update-columns?${q()}&dryRun=true`), token).attach('file', book(updateRows()), 'c.xlsx').field('columns', 'observations');
    expect(res.statusCode).toBe(403);
  });

  describe('preview', () => {
    let res;
    beforeAll(async () => {
      res = await preview(updateRows(), { columns: ['advisor', 'legalStatus', 'pazYSalvo', 'observations', 'behavior', 'juridicalRequirement'] });
    });

    it('matches rows to their contract in force and reports the rest without creating anything', async () => {
      expect(res.statusCode).toBe(200);
      expect(res.body.dryRun).toBe(true);
      expect(res.body.data.summary).toMatchObject({ totalRows: 7, matchedRows: 3, unmatchedRows: 2, rowsWithoutSale: 1, duplicateRows: 1 });
      expect(res.body.data.unmatched).toEqual([
        { row: 6, lot: expect.stringContaining('Lote 5'), reason: 'El lote no existe en el proyecto' },
        { row: 7, lot: expect.stringContaining('Lote 6'), reason: 'La cédula del comprador no coincide con la del contrato vigente' },
      ]);
      expect(res.body.data.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^Fila 8: el lote .*Lote 2 ya está en la fila 3/)]));
      // The unmatched rows never carry the buyer's name
      expect(JSON.stringify(res.body.data.unmatched)).not.toContain('Comprador');
      expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(5);
    });

    it('shows each advisor of the file next to the project\'s advisors, pre-selected by cédula or by name', () => {
      const { values, options } = res.body.data.advisors;
      expect(options.map((o) => o.fullName)).toEqual(expect.arrayContaining(['Asesora Equipo', 'Vendedor Sin Cédula', 'Asesor Viejo']));
      expect(options.find((o) => o.fullName === 'Asesor Viejo').noAccess).toBe(true);
      const byName = Object.fromEntries(values.map((v) => [v.name, v]));
      expect(byName['Asesora Equipo']).toMatchObject({ documentNumber: doc(91), contracts: 1, suggestedSellerId: String(teamAdvisor._id), matchedBy: 'documentNumber', sellerId: String(teamAdvisor._id) });
      expect(byName['vendedor sin cedula']).toMatchObject({ documentNumber: '', suggestedSellerId: String(plainSeller._id), matchedBy: 'name' });
      expect(byName['Asesor Desconocido']).toMatchObject({ suggestedSellerId: null, sellerId: null });
    });

    it('counts the changes per column with samples by lot, and empty cells change nothing', () => {
      const col = Object.fromEntries(res.body.data.columns.map((c) => [c.key, c]));
      expect(col.advisor).toMatchObject({ present: true, changes: 2, notMapped: 1 });
      expect(col.advisor.samples[0]).toMatchObject({ row: 2, lot: expect.stringContaining('Lote 1'), from: 'Asesor Viejo', to: 'Asesora Equipo' });
      expect(col.legalStatus).toMatchObject({ changes: 1, empty: 2 });
      expect(col.pazYSalvo).toMatchObject({ changes: 1 });
      expect(col.pazYSalvo.samples[0]).toMatchObject({ from: '', to: 'Paz y salvo (20/11/2025)' });
      expect(col.observations).toMatchObject({ changes: 2, cleared: 0, empty: 1 });
      expect(col.behavior).toMatchObject({ changes: 1, empty: 2 });
      expect(col.juridicalRequirement).toMatchObject({ changes: 0, empty: 3 });
      expect(res.body.data.summary.contractsToChange).toBe(3);
    });

    it('writes nothing', async () => {
      const c1 = await contractOf(1);
      expect(String(c1.sellerId)).toBe(String(importedAdvisor._id));
      expect(c1.legalStatus).toBe('sin_firmar');
    });

    it('takes the chosen advisor for each value, «No cambiar» included', async () => {
      const values = Object.fromEntries(res.body.data.advisors.values.map((v) => [v.name, v.key]));
      const again = await preview(updateRows(), {
        columns: ['advisor'],
        advisorMapping: { [values['vendedor sin cedula']]: null, [values['Asesor Desconocido']]: String(importedAdvisor._id) },
      });
      const col = again.body.data.columns[0];
      expect(col).toMatchObject({ changes: 2, notMapped: 1 });
      expect(col.samples.map((s) => s.to)).toEqual(['Asesora Equipo', 'Asesor Viejo']);
    });
  });

  describe('apply', () => {
    let res;
    beforeAll(async () => {
      const first = await preview(updateRows(), { columns: ['advisor'] });
      const values = Object.fromEntries(first.body.data.advisors.values.map((v) => [v.name, v.key]));
      res = await send(updateRows(), {
        columns: ['advisor', 'legalStatus', 'pazYSalvo', 'observations', 'behavior', 'juridicalRequirement'],
        clearEmpty: ['observations'],
        advisorMapping: { [values['Asesora Equipo']]: String(teamAdvisor._id), [values['vendedor sin cedula']]: null, [values['Asesor Desconocido']]: String(importedAdvisor._id) },
      });
    });

    it('answers the summary', () => {
      expect(res.statusCode).toBe(200);
      expect(res.body.data.contractsChanged).toBe(3);
      expect(res.body.data.commissionWarnings).toEqual([]);
    });

    it('changes only the chosen columns, and clears where asked', async () => {
      const c1 = await contractOf(1);
      expect(String(c1.sellerId)).toBe(String(teamAdvisor._id));
      expect(c1.commercial).toBe('Asesora Equipo');
      expect(String((await lotOf(1)).sellerId)).toBe(String(teamAdvisor._id));
      expect(c1.legalStatus).toBe('firmado');
      expect(c1.pazYSalvo.issued).toBe(true);
      expect(c1.pazYSalvo.date.toISOString().slice(0, 10)).toBe('2025-11-20');
      expect(c1.juridicalRequirement).toBe('Ninguno');
      // OBSERVACIONES was empty and «Vaciar si la celda está vacía» was ticked
      expect(c1.observations).toBeUndefined();
      expect(c1.totalValue).toBe(20000000);
      expect((await Client.findById(c1.client)).behavior).toBe('EVASIVO');

      const c2 = await contractOf(2);
      expect(c2.sellerId).toBeUndefined();
      expect(c2.observations).toBe('Observación nueva');
      const c3 = await contractOf(3);
      expect(String(c3.sellerId)).toBe(String(importedAdvisor._id));
      expect(c3.observations).toBe('Obs 3');
      expect(await Lot.countDocuments({ companyId: org.companyId })).toBe(5);
      expect(await Contract.countDocuments({ companyId: org.companyId })).toBe(4);
    });

    it('moves the commission like «Vincular asesor»: follows the new advisor or is created', async () => {
      const c1 = await contractOf(1);
      expect(String((await Commission.findOne({ contractId: c1._id })).sellerId)).toBe(String(teamAdvisor._id));
      const c3 = await contractOf(3);
      const created = await Commission.findOne({ contractId: c3._id });
      expect(String(created.sellerId)).toBe(String(importedAdvisor._id));
      // The initial quota is paid: the milestone is already available
      expect(created.installments[0].status).toBe('AVAILABLE');
    });

    it('leaves an audit entry', async () => {
      const entry = await AuditLog.findOne({ tenantId: org.tenantId, action: 'UPDATE_COLUMNS_FROM_FILE' });
      expect(entry).toBeTruthy();
      expect(entry.module).toBe('IMPORT');
      expect(entry.details).toMatchObject({ fileName: 'cartera.xlsx', contractsChanged: 3, clearEmpty: ['observations'] });
    });

    it('a filed commission stays with its advisor and the answer says so', async () => {
      const c3 = await contractOf(3);
      await Commission.updateOne({ contractId: c3._id }, { $set: { 'installments.0.status': 'FILED' } });
      const first = await preview([sale(3, { ASESOR: 'Asesora Equipo', 'CEDULA ASESOR': doc(91) })], { columns: ['advisor'] });
      expect(first.body.data.columns[0].changes).toBe(1);
      const applied = await send([sale(3, { ASESOR: 'Asesora Equipo', 'CEDULA ASESOR': doc(91) })], { columns: ['advisor'] });
      expect(applied.body.data.commissionWarnings).toEqual([{ lot: expect.stringContaining('Lote 3'), warning: expect.stringMatching(/sigue a nombre del asesor anterior/) }]);
      expect(String((await contractOf(3)).sellerId)).toBe(String(teamAdvisor._id));
      expect(String((await Commission.findOne({ contractId: c3._id })).sellerId)).toBe(String(importedAdvisor._id));
    });

    it('applying the same file again changes nothing', async () => {
      const again = await preview(updateRows(), { columns: ['legalStatus', 'pazYSalvo', 'behavior'] });
      expect(again.body.data.summary.contractsToChange).toBe(0);
    });
  });
});
