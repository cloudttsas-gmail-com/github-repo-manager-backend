import request from 'supertest';
import XLSX from 'xlsx';
import JSZip from 'jszip';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import UnitResident from '../src/models/UnitResident.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { bogotaYmd } from '../src/utils/dates.js';
import {
  parseUnitSheet, rowsOfSheet, IMPORT_COLUMNS,
} from '../src/services/complex/unitImport.service.js';

const row = (cells) => ({ 'Número': '101', ...cells });

// Reading the units sheet: no database
describe('parseUnitSheet', () => {
  it('reads the coefficient with a comma, a dot, a percent sign or a percent cell', () => {
    const { units, errors } = parseUnitSheet([
      row({ 'Número': '101', Coeficiente: '1,25' }),
      row({ 'Número': '102', Coeficiente: 1.25 }),
      row({ 'Número': '103', Coeficiente: '1,25 %' }),
      row({ 'Número': '104', Coeficiente: { t: 'n', v: 0.0125, z: '0.00%' } }),
    ]);
    expect(errors).toEqual([]);
    expect(units.map((u) => u.coefficient)).toEqual([1.25, 1.25, 1.25, 1.25]);
  });

  it('cleans the mobile and warns about what is missing without stopping', () => {
    const { units, errors, warnings } = parseUnitSheet([
      row({ 'Número': '101', Propietario: 'Ana Ficticia', Documento: '1.000.111', Celular: '310 555 0000' }),
      row({ 'Número': '102', Propietario: 'Beto Inventado' }),
    ]);
    expect(errors).toEqual([]);
    expect(units[0].owner).toEqual({ name: 'Ana Ficticia', idNumber: '1000111', phone: '3105550000', email: '' });
    expect(warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 3, column: 'Celular' }),
      expect.objectContaining({ row: 3, column: 'Documento' }),
    ]));
  });

  it('ignores empty rows and keeps the row number of the sheet', () => {
    const rows = [row({ 'Número': '101' }), { 'Número': null, Torre: '  ' }, row({ 'Número': '501' }), row({ 'Número': '501' }), { 'Número': null }];
    const { units, errors, totals } = parseUnitSheet(rows);
    expect(units).toHaveLength(2);
    expect(totals.units).toBe(2);
    expect(errors).toEqual([expect.objectContaining({ row: 5, column: 'Número' })]);
    expect(errors[0].message).toMatch(/501/);
    expect(errors[0].message).toMatch(/fila 4/);
  });

  it('a repeated unit compares tower and number without case or spaces', () => {
    const { errors } = parseUnitSheet([
      row({ Torre: 'a', 'Número': '501' }), row({ Torre: 'B', 'Número': '501' }), row({ Torre: ' A ', 'Número': 501 }),
      row({ Torre: 'A', 'Número': '501', Clase: 'Parqueadero' }),
    ]);
    expect(errors).toEqual([expect.objectContaining({ row: 4, column: 'Número' })]);
  });

  it('a balance needs its due date, and money has no decimals', () => {
    const { units, errors } = parseUnitSheet([
      row({ 'Número': '101', 'Saldo pendiente': '$ 350.000' }),
      row({ 'Número': '102', 'Saldo pendiente': 350000, 'Vencimiento del saldo': '05/01/2027', 'Valor mensual': '$ 280.000' }),
      row({ 'Número': '103', 'Valor mensual': '280000,50' }),
      row({ 'Número': '104', 'Saldo pendiente': '120000', 'Vencimiento del saldo': '2027-02-10' }),
      row({ 'Número': '105', 'Saldo pendiente': 99000, 'Vencimiento del saldo': new Date(Date.UTC(2027, 2, 15)) }),
      row({ 'Número': '106', 'Saldo pendiente': 1000, 'Vencimiento del saldo': '31/02/2027' }),
    ]);
    expect(errors).toEqual([
      expect.objectContaining({ row: 2, column: 'Vencimiento del saldo' }),
      expect.objectContaining({ row: 4, column: 'Valor mensual' }),
      expect.objectContaining({ row: 7, column: 'Vencimiento del saldo' }),
    ]);
    expect(units.find((u) => u.number === '102')).toMatchObject({ monthlyAmount: 280000, openingBalance: { amount: 350000, dueDate: '2027-01-05' } });
    expect(units.find((u) => u.number === '104').openingBalance).toEqual({ amount: 120000, dueDate: '2027-02-10' });
    expect(units.find((u) => u.number === '105').openingBalance).toEqual({ amount: 99000, dueDate: '2027-03-15' });
  });

  it('maps the class and reports an unknown one', () => {
    const { units, errors } = parseUnitSheet([
      row({ 'Número': '1', Clase: 'Apartamento' }), row({ 'Número': '2', Clase: 'casa' }), row({ 'Número': '3', Clase: 'Local' }),
      row({ 'Número': '4', Clase: 'PARQUEADERO' }), row({ 'Número': '5', Clase: 'Depósito' }), row({ 'Número': '6', Clase: 'deposito' }),
      row({ 'Número': '7' }), row({ 'Número': '8', Clase: 'Oficina' }),
    ]);
    expect(units.map((u) => u.kind)).toEqual(['apartment', 'house', 'commercial', 'parking', 'storage', 'storage', 'apartment']);
    expect(errors).toEqual([expect.objectContaining({ row: 9, column: 'Clase' })]);
  });

  it('adds the totals and warns when the coefficients do not add up to 100', () => {
    const { totals, warnings } = parseUnitSheet([
      row({ 'Número': '101', Coeficiente: 40, Propietario: 'Ana Ficticia', Documento: '111', Celular: '3105550001', 'Saldo pendiente': 1000, 'Vencimiento del saldo': '2027-01-05' }),
      row({ 'Número': '102', Coeficiente: '40,5', Propietario: 'Ana Ficticia', Documento: '111', Celular: '3105550001', 'Saldo pendiente': 2000, 'Vencimiento del saldo': '2027-01-05' }),
    ]);
    expect(totals).toEqual({ units: 2, people: 1, coefficientSum: 80.5, openingBalance: 3000 });
    expect(warnings).toEqual([expect.objectContaining({ row: null, column: 'Coeficiente' })]);
  });

  it('asks for the number and checks the other cells', () => {
    const { errors } = parseUnitSheet([
      { Torre: 'A', Propietario: 'Ana Ficticia' },
      row({ 'Número': '102', Coeficiente: 'mucho' }),
      row({ 'Número': '103', Coeficiente: 120 }),
      row({ 'Número': '104', Celular: '12' }),
      row({ 'Número': '105', Correo: 'no-es-correo' }),
      row({ 'Número': '106', Documento: '123' }),
    ]);
    expect(errors.map((e) => [e.row, e.column])).toEqual([
      [2, 'Número'], [3, 'Coeficiente'], [4, 'Coeficiente'], [5, 'Celular'], [6, 'Correo'], [7, 'Propietario'],
    ]);
  });
});

describe('parseUnitSheet: bounds and homonyms', () => {
  it('a file with only the header or blank rows has no apartments', () => {
    for (const rows of [[], [{ 'Número': null, Torre: ' ' }]]) {
      const { errors } = parseUnitSheet(rows);
      expect(errors).toEqual([expect.objectContaining({ message: 'El archivo no tiene apartamentos' })]);
    }
  });

  it('an over-long tower, number or name is an error, not cut', () => {
    const { errors, units } = parseUnitSheet([
      row({ 'Número': '101', Torre: 'T'.repeat(41) }),
      row({ 'Número': '9'.repeat(41) }),
      row({ 'Número': '103', Propietario: 'N'.repeat(121) }),
      row({ 'Número': '104', Tipo: 'X'.repeat(61) }),
      row({ 'Número': '105', Torre: 'T'.repeat(40), Propietario: 'N'.repeat(120) }),
    ]);
    expect(errors.map((e) => [e.row, e.column])).toEqual([[2, 'Torre'], [3, 'Número'], [4, 'Propietario'], [5, 'Tipo']]);
    expect(units).toHaveLength(1);
  });

  it('owners without a document and the same name stay apart, with a warning on each row', () => {
    const { warnings, totals } = parseUnitSheet([
      row({ 'Número': '101', Propietario: 'Ana Ficticia', Celular: '3105550001' }),
      row({ 'Número': '102', Propietario: 'ana  ficticia', Celular: '3105550002' }),
      row({ 'Número': '103', Propietario: 'Ana Ficticia', Documento: '900111', Celular: '3105550003' }),
    ]);
    expect(totals.people).toBe(3);
    const homonyms = warnings.filter((w) => w.column === 'Propietario');
    expect(homonyms.map((w) => w.row)).toEqual([2, 3]);
    expect(homonyms[0].message).toBe('Hay otra persona llamada Ana Ficticia sin documento; quedan como personas distintas. Agrega el documento si es la misma');
  });

  it('a sheet whose range claims a million rows reads only its cells, with the Excel row numbers', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['Número', 'Torre'], ['101', 'A']]);
    sheet['!ref'] = 'A1:XFD1048576';
    const started = Date.now();
    const rows = rowsOfSheet(sheet);
    expect(Date.now() - started).toBeLessThan(500);
    expect(rows).toEqual([{ 'Número': '101', Torre: 'A' }]);
    expect(rows[0].__rowNum__).toBe(1);
  });

  it('rows after 600 blank rows are read with their own row number', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['Número'], ['101']]);
    sheet.A603 = { t: 's', v: '102' };
    sheet.A604 = { t: 's', v: '   ' };
    sheet['!ref'] = 'A1:A700';
    const rows = rowsOfSheet(sheet);
    expect(rows.map((r) => r['Número'])).toEqual(['101', '102']);
    const { units } = parseUnitSheet(rows);
    expect(units.map((u) => u.row)).toEqual([2, 603]);
  });

  it('more than 2,000 rows with data are refused; data past column 60 is warned and not read', () => {
    const aoa = [['Número']];
    for (let i = 0; i < 2001; i += 1) aoa.push([String(i + 1)]);
    expect(() => rowsOfSheet(XLSX.utils.aoa_to_sheet(aoa))).toThrow('El archivo tiene más de 2.000 filas. Divídelo en varios archivos');
    expect(rowsOfSheet(XLSX.utils.aoa_to_sheet(aoa.slice(0, 2001)))).toHaveLength(2000);

    const wide = XLSX.utils.aoa_to_sheet([['Número'], ['101']]);
    wide[XLSX.utils.encode_cell({ r: 1, c: 70 })] = { t: 's', v: 'nota' };
    wide['!ref'] = 'A1:BS2';
    const rows = rowsOfSheet(wide);
    expect(rows).toEqual([{ 'Número': '101' }]);
    const { warnings } = parseUnitSheet(rows);
    expect(warnings).toEqual([expect.objectContaining({ row: null, message: expect.stringMatching(/columna 60/) })]);
  });
});

// Importing the units of a residential complex from Excel
describe('Complex units import', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];

  const makeAdmin = async (tenant, key) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@cimp.test`, passwordHash: 'Password123!', fullName: `Admin ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role: 'tenant_admin' })}` };
  };
  const q = () => `companyId=${ctx.company._id}`;
  const scope = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id });
  const book = (rows, headers = IMPORT_COLUMNS) => {
    const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows.map((r) => headers.map((h) => r[h] ?? null))]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Unidades');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  const upload = (buffer, query = '') => request(app).post(`/api/complex/units/import?${q()}${query}`).set(ctx.admin).attach('file', buffer, 'unidades.xlsx');

  beforeAll(async () => {
    await request(app).get('/api/health');
    await UnitResident.init();
    await PropertyUnit.init();
    ctx.tenant = await Tenant.create({ name: `Import complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Import project ${stamp}`, slug: `cimp-${stamp}` });
    companyIds.push(ctx.company._id);
    ctx.admin = await makeAdmin(ctx.tenant, 'admin');
  });

  afterAll(async () => {
    await UnitResident.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  const clean = async () => {
    await UnitResident.deleteMany(scope());
    await Client.deleteMany(scope());
    await PropertyUnit.deleteMany(scope());
    await AuditLog.deleteMany(scope());
  };

  it('downloads the template with every column', async () => {
    const res = await request(app).get(`/api/complex/units/import/template?${q()}`).set(ctx.admin)
      .buffer(true).parse((r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/spreadsheetml/);
    const wb = XLSX.read(res.body, { type: 'buffer' });
    const [headers] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
    expect(headers).toEqual(IMPORT_COLUMNS);
  });

  const firstFile = () => book([
    { Torre: 'A', 'Número': '101', Clase: 'Apartamento', Tipo: 'Tipo 1', Etapa: 'Etapa 1', Coeficiente: '50', 'Área': '65,5', Propietario: 'Ana Ficticia', Documento: '900111', Celular: '310 555 0001', Correo: 'ana@ejemplo.test', 'Valor mensual': '$ 280.000', 'Saldo pendiente': '$ 350.000', 'Vencimiento del saldo': '05/01/2027' },
    { Torre: 'A', 'Número': '102', Coeficiente: '50', Propietario: 'Beto Inventado', 'Valor mensual': 280000 },
    { Torre: 'A', 'Número': 'P-1', Clase: 'Parqueadero' },
  ]);

  it('dryRun only reviews: nothing is written', async () => {
    await clean();
    const res = await upload(firstFile(), '&dryRun=true');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ dryRun: true, errors: [], totals: { units: 3, people: 2, coefficientSum: 100, openingBalance: 350000 }, created: 3, updated: 0 });
    expect(await PropertyUnit.countDocuments(scope())).toBe(0);
    expect(await Client.countDocuments(scope())).toBe(0);
    expect(await AuditLog.countDocuments({ ...scope(), action: 'IMPORT_UNITS' })).toBe(0);
  });

  it('imports units, owners, monthly amount and opening balance', async () => {
    await clean();
    const res = await upload(firstFile());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ dryRun: false, created: 3, updated: 0, owners: 2 });

    const a101 = await PropertyUnit.findOne({ ...scope(), number: '101' }).lean();
    expect(a101).toMatchObject({ block: 'A', kind: 'apartment', unitType: 'Tipo 1', stage: 'Etapa 1', coefficient: 50, privateArea: 65.5, monthlyAmount: 280000 });
    expect(a101.openingBalance.amount).toBe(350000);
    expect(bogotaYmd(a101.openingBalance.dueDate)).toBe('2027-01-05');
    expect(a101.openingBalance.dueDate.toISOString()).toBe('2027-01-05T17:00:00.000Z');
    expect(await PropertyUnit.findOne({ ...scope(), number: 'P-1' }).lean()).toMatchObject({ kind: 'parking', openingBalance: null });

    const owner = await UnitResident.findOne({ ...scope(), unitId: a101._id }).lean();
    expect(owner).toMatchObject({ role: 'owner', to: null, isBillingContact: true });
    const ana = await Client.findById(owner.clientId).lean();
    expect(ana).toMatchObject({ name: 'Ana Ficticia', idNumber: '900111', phone: '3105550001', email: 'ana@ejemplo.test' });

    const audits = await AuditLog.find({ ...scope(), action: 'IMPORT_UNITS' }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toEqual(expect.objectContaining({ created: 3, updated: 0, owners: 2 }));
    expect(JSON.stringify(audits[0].details)).not.toMatch(/Ana|900111|3105550001/);
  });

  it('importing again updates without duplicating or erasing', async () => {
    await clean();
    expect((await upload(firstFile())).status).toBe(200);
    const extra = await PropertyUnit.create({ ...scope(), block: 'B', number: '201' });

    // The same unit written another way and the same owner with a new mobile; Beto (no document) found by name
    const res = await upload(book([
      { Torre: 'a', 'Número': '101', Coeficiente: '49,5', Propietario: 'Ana Ficticia', Documento: '900111', Celular: '3105559999' },
      { Torre: 'A', 'Número': '102', Propietario: 'beto inventado', Correo: 'beto@ejemplo.test' },
    ]));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: 0, updated: 2 });

    expect(await PropertyUnit.countDocuments(scope())).toBe(4);
    expect(await PropertyUnit.exists({ _id: extra._id })).toBeTruthy();
    const a101 = await PropertyUnit.findOne({ ...scope(), number: '101' }).lean();
    // Empty cells keep what was there
    expect(a101).toMatchObject({ block: 'A', coefficient: 49.5, unitType: 'Tipo 1', monthlyAmount: 280000 });
    expect(a101.openingBalance.amount).toBe(350000);

    const links101 = await UnitResident.find({ ...scope(), unitId: a101._id }).lean();
    expect(links101).toHaveLength(1);
    expect(await Client.findById(links101[0].clientId).lean()).toMatchObject({ phone: '3105559999' });

    const a102 = await PropertyUnit.findOne({ ...scope(), number: '102' }).lean();
    const links102 = await UnitResident.find({ ...scope(), unitId: a102._id }).lean();
    expect(links102).toHaveLength(1);
    expect(await Client.findById(links102[0].clientId).lean()).toMatchObject({ name: 'Beto Inventado', email: 'beto@ejemplo.test' });
    expect(await Client.countDocuments(scope())).toBe(2);

    // A new owner is added; the existing one stays and keeps the billing contact
    const third = await upload(book([{ Torre: 'A', 'Número': '102', Propietario: 'Carla Supuesta', Documento: '900333' }]));
    expect(third.status).toBe(200);
    const after = await UnitResident.find({ ...scope(), unitId: a102._id, to: null }).lean();
    expect(after).toHaveLength(2);
    expect(after.filter((l) => l.isBillingContact)).toHaveLength(1);
    expect(String(after.find((l) => l.isBillingContact).clientId)).toBe(String(links102[0].clientId));
  });

  it('with errors nothing is saved', async () => {
    await clean();
    const res = await upload(book([
      { Torre: 'A', 'Número': '501', Propietario: 'Ana Ficticia' },
      { Torre: 'A', 'Número': '501', Propietario: 'Beto Inventado' },
    ]));
    expect(res.status).toBe(400);
    expect(res.body.data.errors).toEqual([expect.objectContaining({ row: 3, column: 'Número' })]);
    expect(await PropertyUnit.countDocuments(scope())).toBe(0);
    expect(await Client.countDocuments(scope())).toBe(0);

    // The review answers the same errors without failing
    const review = await upload(book([{ 'Número': '501' }, { 'Número': '501' }]), '&dryRun=true');
    expect(review.status).toBe(200);
    expect(review.body.data.errors).toEqual([expect.objectContaining({ row: 3, column: 'Número' })]);
  });

  it('a person that lives in the unit as a tenant is an error of its row, and nothing is saved', async () => {
    await clean();
    const unit = await PropertyUnit.create({ ...scope(), block: 'A', number: '301' });
    const tenant = await Client.create({ ...scope(), name: 'Dora Imaginaria', idNumber: '700777' });
    await UnitResident.create({ ...scope(), unitId: unit._id, clientId: tenant._id, role: 'tenant', from: '2026-01-01', isBillingContact: true });
    const res = await upload(book([
      { Torre: 'A', 'Número': '302', Propietario: 'Eva Ficticia' },
      { Torre: 'A', 'Número': '301', Propietario: 'Dora Imaginaria', Documento: '700777' },
    ]));
    expect(res.status).toBe(400);
    expect(res.body.data.errors).toEqual([expect.objectContaining({ row: 3, column: 'Propietario' })]);
    expect(await PropertyUnit.countDocuments(scope())).toBe(1);
    expect(await Client.countDocuments(scope())).toBe(1);
  });

  it('rejects a file without the number column, over 2,000 rows or over 5 MB', async () => {
    await clean();
    const noNumber = await upload(book([{ Torre: 'A' }], ['Torre', 'Propietario']));
    expect(noNumber.status).toBe(400);
    expect(noNumber.body.data.errors[0]).toMatchObject({ column: 'Número' });

    const many = Array.from({ length: 2001 }, (_, i) => ({ 'Número': String(i + 1) }));
    const tooMany = await upload(book(many));
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.message).toMatch(/2\.000/);

    const big = await upload(Buffer.alloc(5 * 1024 * 1024 + 10, 1));
    expect(big.status).toBe(400);
    expect(big.body.message).toMatch(/5 MB/);
    expect(await PropertyUnit.countDocuments(scope())).toBe(0);
  });

  it('owners without a document and the same name become different people', async () => {
    await clean();
    const res = await upload(book([
      { Torre: 'A', 'Número': '101', Propietario: 'Ana Ficticia' },
      { Torre: 'A', 'Número': '102', Propietario: 'Ana Ficticia' },
    ]));
    expect(res.status).toBe(200);
    expect(res.body.data.warnings.filter((w) => w.column === 'Propietario')).toHaveLength(2);
    expect(await Client.countDocuments(scope())).toBe(2);
    expect(await UnitResident.countDocuments(scope())).toBe(2);
  });

  it('never touches a unit or a person of another complex', async () => {
    await clean();
    const other = await Tenant.create({ name: `Other import complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(other._id);
    const otherCompany = await Company.create({ tenantId: other._id, name: `Other import project ${stamp}`, slug: `cimp-o-${stamp}` });
    companyIds.push(otherCompany._id);
    const otherScope = { tenantId: other._id, companyId: otherCompany._id };
    const theirUnit = await PropertyUnit.create({ ...otherScope, block: 'A', number: '101', coefficient: 10 });
    const theirPerson = await Client.create({ ...otherScope, name: 'Fabio Supuesto', idNumber: '900555', phone: '3105550055' });

    const res = await upload(book([{ Torre: 'A', 'Número': '101', Coeficiente: 20, Propietario: 'Otro Nombre', Documento: '900555', Celular: '3105559999' }]));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: 1, updated: 0, peopleCreated: 1 });
    expect(await PropertyUnit.findById(theirUnit._id).lean()).toMatchObject({ coefficient: 10 });
    expect(await Client.findById(theirPerson._id).lean()).toMatchObject({ name: 'Fabio Supuesto', phone: '3105550055' });
    expect(await UnitResident.countDocuments(otherScope)).toBe(0);
  });

  const withDimension = async (rows, ref) => {
    // The dimension written by hand: SheetJS would loop over a forged range when writing it
    const zip = await JSZip.loadAsync(book(rows));
    const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
    zip.file('xl/worksheets/sheet1.xml', xml.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="${ref}"/>`));
    return zip.generateAsync({ type: 'nodebuffer' });
  };

  it('a file whose dimension claims the whole sheet imports its rows, fast', async () => {
    await clean();
    const forged = await withDimension([{ Torre: 'A', 'Número': '101' }, { Torre: 'A', 'Número': '102' }], 'A1:XFD1048576');
    const started = Date.now();
    const res = await upload(forged);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ errors: [], created: 2 });
  });

  it('a file whose dimension runs far below its data (formatted empty rows) imports fine', async () => {
    await clean();
    const file = await withDimension([1, 2, 3].map((n) => ({ Torre: 'A', 'Número': String(100 + n) })), 'A1:Z10000');
    const res = await upload(file);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ errors: [], created: 3 });
  });

  it('a file with its last apartments after 600 blank rows imports them all', async () => {
    await clean();
    const aoa = [['Torre', 'Número']];
    for (let i = 0; i < 1606; i += 1) aoa.push(i < 1000 || i >= 1600 ? ['A', String(1000 + i)] : [null, null]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Unidades');
    const res = await upload(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: 1006 });
    expect(await PropertyUnit.exists({ ...scope(), number: '2605' })).toBeTruthy();
  });

  it('a name-only owner that is already the owner of its unit gets no homonym warning', async () => {
    await clean();
    expect((await upload(book([{ Torre: 'A', 'Número': '101', Propietario: 'Beto Inventado' }]))).status).toBe(200);
    const res = await upload(book([
      { Torre: 'A', 'Número': '101', Propietario: 'Beto Inventado' },
      { Torre: 'A', 'Número': '102', Propietario: 'Beto Inventado' },
    ]), '&dryRun=true');
    expect(res.status).toBe(200);
    expect(res.body.data.warnings.filter((w) => w.column === 'Propietario').map((w) => w.row)).toEqual([3]);
  });

  it('a file with only the header is an error', async () => {
    const res = await upload(book([]));
    expect(res.status).toBe(400);
    expect(res.body.data.errors).toEqual([expect.objectContaining({ message: 'El archivo no tiene apartamentos' })]);
  });

  it('imports 2,000 units with their owners in one go', async () => {
    await clean();
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      Torre: `T${Math.floor(i / 100) + 1}`, 'Número': String(101 + (i % 100)), Coeficiente: 0.05,
      Propietario: `Persona Inventada ${i}`, Documento: String(800000 + i), Celular: String(3100000000 + i), 'Valor mensual': 200000,
    }));
    const started = Date.now();
    const res = await upload(book(rows));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: 2000, owners: 2000 });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(await PropertyUnit.countDocuments(scope())).toBe(2000);
    expect(await UnitResident.countDocuments({ ...scope(), isBillingContact: true })).toBe(2000);
  });
});
