import XLSX from 'xlsx';
import Client from '../../models/Client.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import UnitResident from '../../models/UnitResident.js';
import AppError from '../../utils/AppError.js';
import { parseExcelDate } from '../../utils/date.js';
import { bogotaYmd, parseBusinessDate } from '../../utils/dates.js';
import { getVal, isBlank, plain } from '../../utils/portfolioSheet.js';
import { textOf, cleanCoefficient, cleanArea, scopeOf } from './units.service.js';
import { readPerson, applyPerson } from './residents.service.js';

/**
 * Units and owners of a residential complex from an Excel sheet. `parseUnitSheet` reads and checks the
 * rows (no database); `importUnits` matches them with what the complex already has and, unless it is a
 * dry run, saves everything in one transaction. The import never removes units, people or owners.
 */

export const IMPORT_COLUMNS = [
  'Torre', 'Número', 'Clase', 'Tipo', 'Etapa', 'Coeficiente', 'Área', 'Propietario', 'Documento', 'Celular', 'Correo',
  'Valor mensual', 'Saldo pendiente', 'Vencimiento del saldo',
];
export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
// Columns read of a sheet; data past them is ignored with a warning
const MAX_SHEET_COLUMNS = 60;
const TOO_MANY_ROWS = 'El archivo tiene más de 2.000 filas. Divídelo en varios archivos';

// Headers written without accents are read too
const ALIASES = { 'Número': ['Numero'], 'Área': ['Area'] };

const KINDS = {
  apartamento: 'apartment', apto: 'apartment', casa: 'house', local: 'commercial', parqueadero: 'parking', deposito: 'storage',
};
const KIND_LABELS = { apartment: 'apartamento', house: 'casa', commercial: 'local', parking: 'parqueadero', storage: 'depósito' };

/** A problem of one cell: the message is for the person that fills the sheet. */
class CellError extends Error {}

/** A cell as SheetJS gives it ({ v, z, w }) or its plain value; `percent` when its format is a percentage. */
const unwrap = (value) => {
  if (value && typeof value === 'object' && !(value instanceof Date) && 'v' in value) {
    return { value: value.v, percent: /%/.test(value.z || '') || /%\s*$/.test(value.w || '') };
  }
  return { value, percent: false };
};

const cellOf = (row, column) => {
  for (const name of [column, ...(ALIASES[column] || [])]) {
    const value = getVal(row, name);
    if (value !== undefined) return unwrap(value);
  }
  return { value: undefined, percent: false };
};

const hasColumn = (row, column) => [column, ...(ALIASES[column] || [])].some((name) => getVal(row, name) !== undefined);

/** Runs a validation of units/residents (AppError) as a cell check. */
const check = (fn) => {
  try {
    return fn();
  } catch (error) {
    if (error instanceof AppError) throw new CellError(error.message);
    throw error;
  }
};

/** A text cell up to `max` characters; a longer one is an error (never cut). */
const cellText = (value, label, max) => {
  const text = check(() => textOf(value, label, Infinity));
  if (text.length > max) throw new CellError(`${label} es muy largo (máximo ${max} caracteres)`);
  return text;
};

const DECIMAL = /^\d+(?:[.,]\d+)?$/;

/** '1,25', 1.25, '1,25 %' and a 1.25 % cell (0.0125) are all 1.25. */
const parseCoefficient = ({ value, percent }) => {
  if (isBlank(value)) return undefined;
  let n;
  if (typeof value === 'number') n = percent ? value * 100 : value;
  else {
    const text = String(value).replace(/%/g, '').replace(/\s+/g, '');
    if (!DECIMAL.test(text)) throw new CellError('El coeficiente debe ser un número, por ejemplo 1,25');
    n = Number(text.replace(',', '.'));
  }
  return check(() => cleanCoefficient(n));
};

const parseArea = ({ value }) => {
  if (isBlank(value)) return undefined;
  let n = value;
  if (typeof value !== 'number') {
    const text = String(value).replace(/m2|m²/gi, '').replace(/\s+/g, '');
    if (!DECIMAL.test(text)) throw new CellError('El área debe ser un número, por ejemplo 65,5');
    n = Number(text.replace(',', '.'));
  }
  return check(() => cleanArea(n));
};

/** Whole pesos: 350000, '350000', '$ 350.000'. Decimals or anything else is an error. */
const parseMoney = ({ value }) => {
  if (isBlank(value)) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new CellError('Escribe un valor en pesos, por ejemplo 350.000');
    if (!Number.isInteger(value)) throw new CellError('Escribe el valor en pesos, sin decimales');
    return value;
  }
  const text = String(value).replace(/\$|cop/gi, '').replace(/\s+/g, '');
  if (/^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/.test(text)) return Number(text.replace(/[.,]/g, ''));
  if (/^\d+$/.test(text)) return Number(text);
  if (/^[\d.,]+$/.test(text)) throw new CellError('Escribe el valor en pesos, sin decimales');
  throw new CellError('Escribe un valor en pesos, por ejemplo 350.000');
};

/** A date cell, an Excel serial, 'YYYY-MM-DD' or 'DD/MM/YYYY', as 'YYYY-MM-DD'. */
const parseDay = ({ value }) => {
  if (isBlank(value)) return undefined;
  const text = typeof value === 'string' ? value.trim() : value;
  const known = value instanceof Date || typeof value === 'number'
    || /^\d{4}-\d{2}-\d{2}$/.test(text) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text);
  const date = known ? parseExcelDate(text) : null;
  if (!date) throw new CellError('Escribe la fecha como DD/MM/AAAA, por ejemplo 05/01/2027');
  return bogotaYmd(date);
};

const parseKind = ({ value }) => {
  if (isBlank(value)) return 'apartment';
  const kind = KINDS[plain(value)];
  if (!kind) throw new CellError('Usa Apartamento, Casa, Local, Parqueadero o Depósito');
  return kind;
};

/** The owner of a row: null when the row names nobody. Each part is checked on its own column. */
const parseOwner = (read) => {
  const raw = {
    name: read('Propietario', ({ value }) => (isBlank(value) ? '' : cellText(value, 'El nombre', 120))),
    idNumber: read('Documento', ({ value }) => (isBlank(value) ? '' : check(() => readPerson({ idNumber: cellText(value, 'El documento', 40) }, { nameRequired: false }).idNumber))),
    phone: read('Celular', ({ value }) => (isBlank(value) ? '' : check(() => readPerson({ phone: cellText(value, 'El celular', 40) }, { nameRequired: false }).phone))),
    email: read('Correo', ({ value }) => (isBlank(value) ? '' : check(() => readPerson({ email: cellText(value, 'El correo', 150) }, { nameRequired: false }).email))),
  };
  if (!raw.name && !raw.idNumber && !raw.phone && !raw.email) return null;
  if (!raw.name) read('Propietario', () => { throw new CellError('Escribe el nombre del propietario'); });
  return { name: raw.name || '', idNumber: raw.idNumber || '', phone: raw.phone || '', email: raw.email || '' };
};

const unitKey = ({ kind, block, number }) => `${kind}|${block.toLowerCase()}|${number.toLowerCase()}`;
const HOMONYM = 'Hay otra persona llamada';
const homonymWarning = (row, name) => ({
  row, column: 'Propietario',
  message: `${HOMONYM} ${name} sin documento; quedan como personas distintas. Agrega el documento si es la misma`,
});
const unitLabel = ({ kind, block, number }) => {
  const what = kind === 'apartment' ? number : `${KIND_LABELS[kind]} ${number}`;
  return block ? `${what} de la torre ${block}` : what;
};
const round6 = (n) => Math.round(n * 1e6) / 1e6;

const isBlankRow = (row) => Object.values(row).every((value) => isBlank(unwrap(value).value));

/** How many rows with something written the sheet has. */
export const countFilledRows = (rows) => rows.filter((row) => !isBlankRow(row)).length;

/**
 * Reads the rows of the units sheet (objects by header, as `rowsOfSheet` or SheetJS give them). Rows are
 * numbered as in Excel (the header is row 1); empty rows are skipped. Errors stop the import, warnings do not.
 */
export const parseUnitSheet = (rows) => {
  const units = [];
  const errors = [];
  const warnings = [];
  const filled = rows.map((row, i) => ({ row, line: (row.__rowNum__ ?? i + 1) + 1 })).filter(({ row }) => !isBlankRow(row));
  const empty = { units, errors, warnings, totals: { units: 0, people: 0, coefficientSum: 0, openingBalance: 0 } };
  if (!filled.length) {
    errors.push({ row: null, column: null, message: 'El archivo no tiene apartamentos' });
    return empty;
  }
  if (!filled.some(({ row }) => hasColumn(row, 'Número'))) {
    errors.push({ row: 1, column: 'Número', message: 'El archivo no tiene la columna «Número». Usa el formato de importación' });
    return { units, errors, warnings, totals: { units: 0, people: 0, coefficientSum: 0, openingBalance: 0 } };
  }

  const seen = new Map();
  for (const { row, line } of filled) {
    const before = errors.length;
    const read = (column, parse) => {
      try {
        return parse(cellOf(row, column));
      } catch (error) {
        if (!(error instanceof CellError)) throw error;
        errors.push({ row: line, column, message: error.message });
        return undefined;
      }
    };
    const unit = {
      row: line,
      block: read('Torre', ({ value }) => cellText(value, 'La torre o bloque', 40)) ?? '',
      number: read('Número', ({ value }) => {
        const number = cellText(value, 'El número de la unidad', 40);
        if (!number) throw new CellError('Escribe el número de la unidad');
        return number;
      }),
      kind: read('Clase', parseKind),
      unitType: read('Tipo', ({ value }) => (isBlank(value) ? undefined : cellText(value, 'El tipo', 60))),
      stage: read('Etapa', ({ value }) => (isBlank(value) ? undefined : cellText(value, 'La etapa', 60))),
      coefficient: read('Coeficiente', parseCoefficient),
      privateArea: read('Área', parseArea),
      monthlyAmount: read('Valor mensual', parseMoney),
      owner: parseOwner(read),
    };
    const amount = read('Saldo pendiente', parseMoney);
    const dueDate = read('Vencimiento del saldo', parseDay);
    if (amount && !dueDate && !errors.some((e) => e.row === line && e.column === 'Vencimiento del saldo')) {
      errors.push({ row: line, column: 'Vencimiento del saldo', message: 'Escribe cuándo venció el saldo pendiente' });
    }
    if (!amount && dueDate) warnings.push({ row: line, column: 'Vencimiento del saldo', message: 'Hay fecha de vencimiento pero no saldo pendiente: no se usa' });
    unit.openingBalance = amount && dueDate ? { amount, dueDate } : undefined;

    if (unit.number && unit.kind) {
      const key = unitKey(unit);
      if (seen.has(key)) {
        errors.push({ row: line, column: 'Número', message: `${unitLabel(unit)} está repetido (ya está en la fila ${seen.get(key)})` });
      } else seen.set(key, line);
    }
    if (errors.length > before) continue;

    if (unit.owner) {
      if (!unit.owner.phone) warnings.push({ row: line, column: 'Celular', message: 'Sin celular: no le llegarán los recordatorios' });
      if (!unit.owner.idNumber) warnings.push({ row: line, column: 'Documento', message: 'Sin documento' });
    }
    units.push(unit);
  }

  if (rows.extraColumns) warnings.push({ row: null, column: null, message: 'Hay datos después de la columna 60: no se leen' });

  // Owners without a document are never merged by name across units: each one is its own person
  const withoutDocument = new Map();
  for (const u of units) {
    if (u.owner && !u.owner.idNumber) withoutDocument.set(plain(u.owner.name), [...(withoutDocument.get(plain(u.owner.name)) || []), u]);
  }
  for (const same of withoutDocument.values()) {
    if (same.length > 1) for (const u of same) warnings.push(homonymWarning(u.row, u.owner.name));
  }

  const withCoefficient = units.filter((u) => u.coefficient != null);
  const coefficientSum = round6(withCoefficient.reduce((sum, u) => sum + u.coefficient, 0));
  if (withCoefficient.length && Math.abs(coefficientSum - 100) > 1e-4) {
    warnings.push({ row: null, column: 'Coeficiente', message: `Los coeficientes suman ${String(coefficientSum).replace('.', ',')} %, no 100 %` });
  }
  const totals = {
    units: units.length,
    people: new Set(units.filter((u) => u.owner?.idNumber).map((u) => u.owner.idNumber)).size
      + units.filter((u) => u.owner && !u.owner.idNumber).length,
    coefficientSum,
    openingBalance: units.reduce((sum, u) => sum + (u.openingBalance?.amount || 0), 0),
  };
  return { units, errors, warnings, totals };
};

// ---------------------------------------------------------------- file

/**
 * The rows of a sheet as objects by header (empty cells as null), built only from the cells that hold
 * data: the range the file claims (`!ref`) is never trusted, so a sheet formatted down to row 1,048,576
 * costs what its cells cost (bounded by the file size). The header is the first row with data; each row
 * keeps its Excel number (`__rowNum__`, 0-based as SheetJS). A number with a percent format stays as its
 * cell ({ v, z, w }) so the coefficient is read as the percentage Excel shows. More than 2,000 rows with
 * data is a 400; data past column 60 is not read (`rows.extraColumns`).
 */
export const rowsOfSheet = (sheet) => {
  if (!sheet) return [];
  const byRow = new Map();
  let extraColumns = false;
  for (const address of Object.keys(sheet)) {
    if (address[0] === '!') continue;
    const cell = sheet[address];
    if (!cell || cell.t === 'z' || isBlank(cell.v)) continue;
    const { r, c } = XLSX.utils.decode_cell(address);
    if (c >= MAX_SHEET_COLUMNS) {
      extraColumns = true;
      continue;
    }
    const value = cell.t === 'n' && (/%/.test(cell.z || '') || /%\s*$/.test(cell.w || '')) ? { v: cell.v, z: cell.z, w: cell.w } : cell.v;
    if (!byRow.has(r)) byRow.set(r, []);
    byRow.get(r).push([c, value]);
  }
  const numbers = [...byRow.keys()].sort((a, b) => a - b);
  if (numbers.length - 1 > MAX_IMPORT_ROWS) throw new AppError(TOO_MANY_ROWS, 400);
  const rows = [];
  if (numbers.length) {
    const headers = new Map(byRow.get(numbers[0]).map(([c, value]) => [c, String(unwrap(value).value).trim()]));
    for (const r of numbers.slice(1)) {
      const row = Object.fromEntries([...headers.values()].map((header) => [header, null]));
      for (const [c, value] of byRow.get(r)) if (headers.has(c)) row[headers.get(c)] = value;
      Object.defineProperty(row, '__rowNum__', { value: r, enumerable: false });
      rows.push(row);
    }
  }
  Object.defineProperty(rows, 'extraColumns', { value: extraColumns, enumerable: false });
  return rows;
};

export const readUnitFile = (buffer) => {
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellNF: true });
  } catch {
    throw new AppError('No pudimos leer el archivo. Usa el formato de importación en Excel', 400);
  }
  const rows = rowsOfSheet(workbook.Sheets[workbook.SheetNames[0]]);
  if (countFilledRows(rows) > MAX_IMPORT_ROWS) throw new AppError(TOO_MANY_ROWS, 400);
  return rows;
};

/** The empty template: the columns and a sheet that explains them. */
export const buildTemplate = () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([IMPORT_COLUMNS]), 'Unidades');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['Columna', 'Qué escribir'],
    ['Torre', 'Torre, bloque o interior. Vacía si el conjunto no tiene torres'],
    ['Número', 'Obligatoria. Número del apartamento, casa, local, parqueadero o depósito'],
    ['Clase', 'Apartamento, Casa, Local, Parqueadero o Depósito. Vacía es Apartamento'],
    ['Tipo', 'Tipo de apartamento, por ejemplo Tipo 1'],
    ['Etapa', 'Etapa del conjunto'],
    ['Coeficiente', 'Porcentaje de copropiedad, por ejemplo 1,25'],
    ['Área', 'Área privada en metros cuadrados, por ejemplo 65,5'],
    ['Propietario', 'Nombre completo del propietario'],
    ['Documento', 'Cédula o NIT del propietario'],
    ['Celular', 'Celular del propietario, por ejemplo 310 555 0000'],
    ['Correo', 'Correo del propietario'],
    ['Valor mensual', 'Cuota de administración en pesos, sin decimales'],
    ['Saldo pendiente', 'Lo que el apartamento debe hoy, en pesos, sin decimales'],
    ['Vencimiento del saldo', 'Fecha en que venció el saldo pendiente, DD/MM/AAAA'],
  ]), 'Instrucciones');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};

// ---------------------------------------------------------------- database

export const OPENING_ALREADY_CHARGED = 'Este apartamento ya tiene su saldo inicial cargado; el nuevo valor no se aplicó';
export const OPENING_VOIDED_BEFORE = 'Este saldo inicial se anuló antes; no se volvió a cargar';
export const OPENING_NEW = 'Se cargó un saldo inicial nuevo para este apartamento';

const UNIT_FIELDS = ['unitType', 'stage', 'coefficient', 'privateArea', 'monthlyAmount'];

/**
 * Matches the read units with the complex: units by kind, tower and number; owners by document, else by
 * name among the unit's current owners. Everything is loaded in a few queries and changed in memory;
 * `save` writes it. Errors that depend on the database (a person already living in the unit as a tenant)
 * come with their row, as the sheet's errors.
 */
const planImport = async (scope, units, session) => {
  const base = scopeOf(scope);
  const existing = await PropertyUnit.find(base).session(session || null);
  const unitByKey = new Map(existing.map((u) => [unitKey(u), u]));

  const touched = units.map((row) => ({ row, unit: unitByKey.get(unitKey(row)) || null }));
  const knownIds = touched.filter((t) => t.unit).map((t) => t.unit._id);
  const links = knownIds.length ? await UnitResident.find({ ...base, unitId: { $in: knownIds }, to: null }).session(session || null).lean() : [];
  const docs = [...new Set(units.map((u) => u.owner?.idNumber).filter(Boolean))];
  const linkedIds = links.map((l) => l.clientId);
  const people = (docs.length || linkedIds.length)
    ? await Client.find({ ...base, $or: [{ idNumber: { $in: docs } }, { _id: { $in: linkedIds } }] }).session(session || null)
    : [];
  const personById = new Map(people.map((p) => [String(p._id), p]));
  const personByDoc = new Map();
  for (const p of people) if (p.idNumber && !personByDoc.has(p.idNumber)) personByDoc.set(p.idNumber, p);
  // People without a document already in the complex, for the homonym warning
  const namesWithoutDocument = units.some((u) => u.owner && !u.owner.idNumber)
    ? new Set((await Client.find({ ...base, $or: [{ idNumber: { $exists: false } }, { idNumber: null }, { idNumber: '' }] })
      .select('name').session(session || null).lean()).map((p) => plain(p.name)))
    : new Set();
  const warnings = [];
  // Rows whose owner without a document is already the owner of the unit: no new person, no homonym
  const sameOwnerRows = new Set();
  const linksByUnit = new Map();
  for (const l of links) linksByUnit.set(String(l.unitId), [...(linksByUnit.get(String(l.unitId)) || []), l]);
  const linksOf = (unitId) => linksByUnit.get(String(unitId)) || [];

  const errors = [];
  const unitDocs = [];
  const newLinks = [];
  const changedPeople = new Set();
  let created = 0;
  let updated = 0;

  for (const { row, unit: found } of touched) {
    let unit = found;
    if (unit) {
      updated += 1;
      for (const field of UNIT_FIELDS) if (row[field] !== undefined) unit.set(field, row[field]);
      if (row.openingBalance) {
        const incoming = { amount: row.openingBalance.amount, dueDate: parseBusinessDate(row.openingBalance.dueDate) };
        const current = unit.openingBalance;
        const warn = (message) => warnings.push({ row: row.row, column: 'Saldo pendiente', message });
        if (unit.openingBalanceChargeId) {
          // Once the opening balance became a charge, the sheet no longer changes it
          warn(OPENING_ALREADY_CHARGED);
        } else if (current?.voidedAt) {
          // A voided balance comes back only as a different one (amount or due day): the same sheet again does not revive it
          const same = current.amount === incoming.amount && new Date(current.dueDate).getTime() === incoming.dueDate.getTime();
          if (same) warn(OPENING_VOIDED_BEFORE);
          else {
            unit.set('openingBalance', incoming);
            warn(OPENING_NEW);
          }
        } else {
          unit.set('openingBalance', incoming);
        }
      }
    } else {
      created += 1;
      unit = new PropertyUnit({
        ...base, block: row.block, number: row.number, kind: row.kind,
        ...Object.fromEntries(UNIT_FIELDS.filter((f) => row[f] !== undefined).map((f) => [f, row[f]])),
        openingBalance: row.openingBalance ? { amount: row.openingBalance.amount, dueDate: parseBusinessDate(row.openingBalance.dueDate) } : null,
      });
    }
    unitDocs.push(unit);
    if (!row.owner) continue;

    const current = found ? linksOf(unit._id) : [];
    const owners = current.filter((l) => l.role === 'owner').map((l) => ({ link: l, person: personById.get(String(l.clientId)) })).filter((o) => o.person);
    const { owner } = row;
    let person;
    let byName = false;
    if (owner.idNumber) {
      person = owners.find((o) => o.person.idNumber === owner.idNumber)?.person || personByDoc.get(owner.idNumber);
    } else {
      person = owners.find((o) => plain(o.person.name) === plain(owner.name))?.person;
      byName = !!person;
      if (byName) sameOwnerRows.add(row.row);
    }
    if (!person) {
      person = new Client({ ...base, name: owner.name });
      if (owner.idNumber) personByDoc.set(owner.idNumber, person);
      else if (namesWithoutDocument.has(plain(owner.name))) warnings.push(homonymWarning(row.row, owner.name));
    }
    applyPerson(person, byName ? { ...owner, name: '' } : owner);
    changedPeople.add(person);

    const link = current.find((l) => String(l.clientId) === String(person._id));
    if (link && link.role !== 'owner') {
      errors.push({ row: row.row, column: 'Propietario', message: 'Esta persona ya está en la unidad como residente. Cámbiala desde el apartamento' });
      continue;
    }
    const added = newLinks.filter((l) => String(l.unitId) === String(unit._id));
    if (link || added.some((l) => String(l.clientId) === String(person._id))) continue;
    const hasContact = current.some((l) => l.isBillingContact) || added.some((l) => l.isBillingContact);
    newLinks.push({ ...base, unitId: unit._id, clientId: person._id, role: 'owner', from: bogotaYmd(), to: null, isBillingContact: !hasContact });
  }

  const save = async (session) => {
    const units = unitDocs.filter((u) => u.isNew || u.isModified());
    if (units.length) await PropertyUnit.bulkSave(units, { session });
    const persons = [...changedPeople].filter((p) => p.isNew || p.isModified());
    if (persons.length) await Client.bulkSave(persons, { session });
    if (newLinks.length) await UnitResident.insertMany(newLinks, { session });
  };

  const peopleCreated = [...changedPeople].filter((p) => p.isNew).length;
  return {
    errors, warnings, sameOwnerRows, save, counts: { created, updated, owners: newLinks.length, peopleCreated, peopleUpdated: changedPeople.size - peopleCreated },
  };
};

const byRow = (a, b) => (a.row ?? 0) - (b.row ?? 0);
const unique = (list) => [...new Map(list.map((item) => [`${item.row}|${item.column}|${item.message}`, item])).values()];

const HAS_ERRORS = 'El archivo tiene errores. Corrígelos y vuelve a subirlo';

/**
 * Reviews (dryRun: answers the errors, warnings and what would change, writes nothing) or imports the
 * rows. A real import with any error saves nothing and answers a 400 that carries the errors.
 * `onSaved(session, counts)` runs inside the transaction (the audit entry).
 */
export const importUnits = async (scope, rows, { dryRun, inTransaction, onSaved }) => {
  const { units, errors, warnings, totals } = parseUnitSheet(rows);
  const answer = (plan) => ({
    dryRun: !!dryRun, errors: [...errors, ...(plan?.errors || [])].sort(byRow), warnings: unique([...warnings, ...(plan?.warnings || [])])
      .filter((w) => !(w.column === 'Propietario' && w.message.startsWith(HOMONYM) && plan?.sameOwnerRows.has(w.row))).sort(byRow), totals, ...(plan?.counts || {}),
  });
  if (dryRun) return answer(await planImport(scope, units));
  if (errors.length) throw new AppError(HAS_ERRORS, 400, answer());

  return inTransaction(async (session) => {
    const plan = await planImport(scope, units, session);
    if (plan.errors.length) throw new AppError(HAS_ERRORS, 400, answer(plan));
    await plan.save(session);
    await onSaved?.(session, plan.counts);
    return answer(plan);
  });
};
