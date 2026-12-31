import XLSX from 'xlsx';
import { METHOD_HEADER, portfolioFieldCatalog } from '../data/portfolioFields.js';
import ImportIssue from '../models/ImportIssue.js';
import AppError from '../utils/AppError.js';
import { EXCEL_DATE_FORMAT, excelDateSerial, parseExcelDate } from '../utils/date.js';
import { knownValue } from '../utils/importListValues.js';
import { getValMulti, isBlank, normalizeHeader, plain } from '../utils/portfolioSheet.js';
import { normalizePropertyType } from '../utils/propertyIdentifier.js';
import { IN_THE_FILE, placesOf } from './importReviewTodo.service.js';
import { loadOperix, QUOTA_HEADERS, readSyncRow, STATE_HEADERS, syncModeOf } from './importSyncDiff.service.js';

/**
 * The rows left to correct of an import, whole, in the Operix template: they are corrected in that same
 * file and uploaded through the import wizard, which only touches the units a file brings. Each row is
 * its photo of the last import (ImportSnapshot), so a row nobody edits has nothing to apply. Before the
 * columns of the template go what is wrong in the row and where it is in the client's own spreadsheet.
 * It holds buyers' data: only for whoever may export clients.
 */

export const ROWS_SHEET = 'Filas por corregir';
const WHAT_HEADER = 'QUÉ CORREGIR';
const PLACE_HEADER = 'FILA EN TU EXCEL';
const HELPERS = [WHAT_HEADER, PLACE_HEADER];
const BLOCK_SLOT = { initialQuotas: 'inicial', quotas: 'normal' };
// What builds the quotas of the sale again: never from a file when the sale has movements of its own
const PLAN_FIELDS = new Set(['totalValue', 'quotaCount', 'quotaValue', 'initialCount', 'startDate', 'contractDate']);
// Columns added to the template after these files began to be given out
const LATER_FIELDS = ['documentType'];
const NO_BASE = 'Operix no tiene guardado el Excel con el que se importó este proyecto. Súbelo en Importar datos › Emparejar columnas, guárdalo como línea base en Revisión y vuelve a descargar.';

/** The payments of a row: 'normal:3' → { paid, method } */
const paymentCells = (cells) => new Map(cells.flatMap(([title, paid], i) => {
  const header = normalizeHeader(title);
  const [type, pattern] = QUOTA_HEADERS.find(([, p]) => p.test(header)) || [];
  if (!type) return [];
  const [next, method] = cells[i + 1] || [];
  const hasMethod = next && plain(next).startsWith(plain(METHOD_HEADER));
  return [[`${type}:${Number(header.match(pattern)[1])}`, { paid, method: hasMethod ? method : null }]];
}));

/** The columns of the template Operix reads, in its order, with as many payments as the longest row */
const columnsOf = (catalog, rows) => {
  const block = (key) => {
    const { header, count } = catalog.repeated.find((r) => r.key === key);
    const type = BLOCK_SLOT[key];
    const used = rows.flatMap(({ payments }) => [...payments.keys()]).filter((slot) => slot.startsWith(`${type}:`)).map((slot) => Number(slot.split(':')[1]));
    const total = used.reduce((most, n) => Math.max(most, n), count);
    return Array.from({ length: total }, (_, i) => [
      { header: header.replace('{n}', i + 1), read: ({ payments }) => payments.get(`${type}:${i + 1}`)?.paid },
      { header: METHOD_HEADER, read: ({ payments }) => payments.get(`${type}:${i + 1}`)?.method },
    ]).flat();
  };
  return catalog.fields.flatMap((field) => {
    if (field.key === 'initialTotal') return block('initialQuotas');
    if (field.key === 'collected') return block('quotas');
    if (field.computed) return [];
    const titles = field.key === 'unitState' ? STATE_HEADERS : [field.header, ...field.aliases];
    return [{
      header: field.header.trim(),
      date: field.type === 'date',
      read: ({ raw }) => {
        const value = getValMulti(raw, ...titles);
        if (isBlank(value)) return null;
        if (field.type === 'date') { const day = parseExcelDate(value); return day ? excelDateSerial(day) : value; }
        return field.type === 'choice' ? knownValue(field, value) ?? value : value;
      },
    }];
  });
};

/** What is wrong in a row, in words: what it is, its figures and what to do, a line per problem */
const whatToCorrect = (row, movements) => {
  const lines = [
    ...row.problems.map(({ key, label, detail }) => ({ key, label, detail })),
    ...row.issues.map(({ kind, label, message }) => ({ key: kind, label, detail: message })),
  ].map(({ key, label, detail }) => {
    const { columns = [], todo = '' } = IN_THE_FILE[key] || {};
    const inContract = movements.length > 0 && columns.some((column) => PLAN_FIELDS.has(column));
    const action = inContract ? `Esta venta tiene ${movements.join(', ')}: el plan de pagos se corrige desde su contrato en Operix.` : todo;
    return [label, detail && detail !== label ? detail : '', action].filter(Boolean).map((text) => text.replace(/[.\s]+$/, '')).join('. ');
  });
  return [...new Set(lines)].join('\n');
};

/**
 * @param {object} company - the project
 * @param {object[]} rows - the rows of the review to give (importReviewRows)
 * @returns {{ workbook, count, leftOut }} `leftOut`: lots whose row Operix does not have
 */
export const reviewRowsWorkbook = async (company, rows) => {
  const { tenantId, _id: companyId } = company;
  if ((await syncModeOf({ tenantId, companyId })).mode !== 'sync') throw new AppError(NO_BASE, 409);
  const propertyType = normalizePropertyType(company.propertyType);
  const [places, { salesOf }, issues] = await Promise.all([
    placesOf(company),
    loadOperix({ tenantId, companyId, propertyType }),
    ImportIssue.find({ companyId, _id: { $in: rows.flatMap((row) => row.issues.map((issue) => issue.id)) }, rowData: { $exists: true } }).select('rowData row').lean(),
  ]);
  const issueOf = new Map(issues.map((issue) => [String(issue._id), issue]));

  const given = new Map();
  const leftOut = [];
  rows.forEach((row) => {
    const lotId = String(row.lotId);
    // A row that did not get in has no photo: its issue kept its cells
    const kept = row.issues.map((issue) => issueOf.get(issue.id)).find((issue) => issue?.rowData?.length);
    const place = places.get(lotId) || (kept && { cells: kept.rowData, row: kept.row });
    if (!place) return leftOut.push(row.lot);
    const raw = Object.fromEntries(place.cells);
    const key = readSyncRow(raw, propertyType, place.row)?.key;
    const what = whatToCorrect(row, (salesOf.get(lotId) || []).flatMap((sale) => sale.movements));
    const same = given.get(key);
    // Two contracts of one lot share its row
    if (same) { same.what = `${same.what}\n${what}`; return same; }
    return given.set(key, { key, raw, payments: paymentCells(place.cells), place: place.row, what, lot: row.lot });
  });

  const catalog = portfolioFieldCatalog(company.propertyType);
  const columns = columnsOf(catalog, [...given.values()]);
  const lines = [...given.values()].map((entry) => ({ entry, cells: columns.map((column) => column.read(entry) ?? null) }))
    .filter(({ entry, cells }) => {
      // A row that would come back as another unit is never given
      const back = Object.fromEntries(columns.map(({ header }, i) => [header, cells[i]]).filter(([header]) => header !== METHOD_HEADER));
      const same = entry.key && readSyncRow(back, propertyType, entry.place)?.key === entry.key;
      if (!same) leftOut.push(entry.lot);
      return same;
    });

  const sheet = XLSX.utils.aoa_to_sheet([
    [...HELPERS, ...columns.map(({ header }) => header)],
    ...lines.map(({ entry, cells }) => [entry.what, entry.place || null, ...cells]),
  ]);
  columns.forEach(({ date }, i) => date && lines.forEach((_, r) => {
    const cell = sheet[XLSX.utils.encode_cell({ r: r + 1, c: HELPERS.length + i })];
    if (cell?.t === 'n') cell.z = EXCEL_DATE_FORMAT;
  }));
  sheet['!cols'] = [{ wch: 80 }, { wch: 18 }, ...columns.map(({ header }) => ({ wch: Math.max(12, header.length + 2) }))];
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lines.length, c: HELPERS.length + columns.length - 1 } }) };

  const about = XLSX.utils.aoa_to_sheet([
    ['Cómo corregir estas filas'],
    [`1. En la hoja «${ROWS_SHEET}», corrige las celdas que dice la columna «${WHAT_HEADER}». No cambies los títulos, la etapa, la manzana ni el número de la unidad.`],
    ['2. En Operix, entra a Revisión de datos › Subir matriz corregida y elige este archivo.'],
    ['3. Mira qué cambia en cada lote y sincroniza. Los lotes que no están en este archivo no se tocan.'],
    [],
    ['Las filas traen los datos de la última importación. Lo que ya corregiste en Operix se conserva, aunque aquí veas el dato anterior.'],
    ['Corrige también tu matriz: si después subes una con los datos viejos, Operix te propondrá volver a ellos.'],
    ...(leftOut.length ? [[], [`Operix no tiene la fila de ${leftOut.length} lotes. Corrígelos en Revisión de datos: ${leftOut.join(', ')}`]] : []),
  ]);
  about['!cols'] = [{ wch: 140 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, ROWS_SHEET);
  XLSX.utils.book_append_sheet(workbook, about, 'Cómo usar');
  return { workbook, count: lines.length, leftOut };
};

/**
 * That file when it comes back (importInspect.service.js): its columns are the ones of the template, so
 * it needs no saved profile, and the project's own one is not replaced. null for any other file, or when
 * a column was removed, renamed or added.
 */
export const matchRowsFile = (inspected, catalog) => {
  if (inspected.sheet !== ROWS_SHEET) return null;
  const { columns, suggestion: { repeated } } = inspected;
  const indexOf = new Map(columns.map(({ header, index }) => [plain(header), index]));
  const fields = Object.fromEntries(catalog.fields.filter((field) => !field.computed).map((field) => [field.key, indexOf.get(plain(field.header))]));
  const ignored = HELPERS.map((header) => indexOf.get(plain(header))).filter((index) => index !== undefined);
  const covered = new Set([
    ...Object.values(fields), ...ignored,
    ...Object.values(repeated).flatMap(({ start, size, count }) => Array.from({ length: size * count }, (_, i) => start + i)),
  ]);
  // Files given out before a column existed still come back without it
  LATER_FIELDS.forEach((key) => fields[key] === undefined && delete fields[key]);
  const whole = Object.values(fields).every((index) => index !== undefined)
    && Object.keys(BLOCK_SLOT).every((key) => repeated[key]) && columns.every(({ index }) => covered.has(index));
  if (!whole) return null;
  return {
    reviewRows: true, sheet: { name: inspected.sheet, headerRow: inspected.headerRow }, values: {}, valueNotes: [], dates: { order: 'dmy' },
    matches: true, missing: [], added: [], extended: [], mapping: { fields, repeated, notes: [], ignored },
  };
};
