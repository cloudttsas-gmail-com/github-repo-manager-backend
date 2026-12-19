import XLSX from 'xlsx';
import { portfolioExportTable } from '../controllers/import.controller.js';
import { knownValue } from './importNormalize.service.js';
import { plain } from '../utils/portfolioSheet.js';
import { EXCEL_DATE_FORMAT } from '../utils/date.js';

/**
 * The portfolio of Operix written in the client's own spreadsheet (import wizard, step E): the profile
 * that reads its file, used the other way round. The rows are the ones of the Operix export
 * (portfolioExportTable), so both files say the same; each datum goes to the column the profile reads
 * it from, under the client's own titles, with its own words for the lists. What the client's format
 * has no place for is counted and said in a second sheet, never dropped in silence.
 */

const INITIAL = /^cuota inicial (\d+)$/;
const REGULAR = /^cuota\s*#\s*(\d+)$/;
// The export keeps the older title of the state column
const EXPORT_TITLE = { unitState: 'CONTRATOS' };
const BLOCK_OF = { initialQuotas: 'initial', quotas: 'regular' };
const NOTES_SHEET = 'Sobre este archivo';
const empty = (value) => value === '' || value === null || value === undefined;

/** Where everything is in the rows of the export: each field of the catalog and each payment with its method */
const exportLayout = (headers, catalog) => {
  const at = new Map();
  const payments = { initial: new Map(), regular: new Map() };
  headers.forEach((header, index) => {
    const title = plain(header);
    if (!at.has(title)) at.set(title, index);
    const [, initial] = title.match(INITIAL) || [];
    const [, regular] = title.match(REGULAR) || [];
    if (initial) payments.initial.set(Number(initial), index);
    if (regular) payments.regular.set(Number(regular), index);
  });
  const fields = new Map(catalog.fields.filter((field) => !field.computed)
    .map((field) => [field.key, at.get(plain(EXPORT_TITLE[field.key] || field.header))])
    .filter(([, index]) => index !== undefined));
  return { fields, payments };
};

/**
 * @param {{ tenantId, companyId }} user
 * @param {{ catalog, profile, normalized }} source - the client's file read with its profile (normalizeFile)
 * @returns {{ workbook, units, sales, leftOut }} `leftOut`: what Operix has and the client's format has no place for
 */
export const clientFormatWorkbook = async (user, { catalog, profile, normalized }) => {
  const { headers, rows, lots } = await portfolioExportTable(user, { regularColumns: 'all' });
  const layout = exportLayout(headers, catalog);
  const fieldOf = new Map(catalog.fields.map((field) => [field.key, field]));
  const { sheet } = normalized;
  const firstColumn = XLSX.utils.decode_col(sheet.letter(0));

  // The client's own word for each value of a list: the one its file uses the most
  const words = new Map(normalized.values.lists.map(({ field, values }) => [field, new Map(
    [...values].sort((a, b) => a.rows - b.rows).filter((value) => value.to).map((value) => [value.to, value.value]),
  )]));
  const written = (field, value) => {
    if (empty(value)) return '';
    if (!['choice', 'yesno'].includes(field.type)) return value;
    const option = knownValue(field, value) ?? value;
    return words.get(field.key)?.get(option) ?? option;
  };
  // The state is the one of the unit: the row of the export has the one of its contract, and a reserved unit may have none
  const STATE_OF = { disponible: 'Disponible', apartado: 'Apartado', separado: 'Apartado', vendido: 'Vendido' };
  const valueOf = (key, row, rowIndex) => (key === 'unitState' ? STATE_OF[lots[rowIndex]?.status] || row[layout.fields.get(key)] : row[layout.fields.get(key)]);

  const noteColumns = profile.notes.map(({ header, index }) => ({ prefix: `${header || sheet.letter(index)}: `, index }));
  const notesAt = profile.fields.notes?.index;
  const unplaced = new Map(catalog.fields.filter((field) => !field.computed && !profile.fields[field.key] && layout.fields.has(field.key))
    .map((field) => [field.key, 0]));
  const leftOut = { payments: 0, amount: 0, notes: 0 };
  const dateCells = [];
  let sales = 0;
  let width = sheet.width;

  const body = rows.map((row, rowIndex) => {
    const out = [];
    const put = (index, value) => { if (!empty(value)) { out[index] = value; width = Math.max(width, index + 1); } };
    if (!empty(row[layout.fields.get('buyerId')])) sales += 1;

    Object.entries(profile.fields).forEach(([key, { index }]) => {
      const field = fieldOf.get(key);
      const from = layout.fields.get(key);
      if (!field || from === undefined || key === 'notes') return;
      put(index, written(field, valueOf(key, row, rowIndex)));
      if (field.type === 'date' && typeof row[from] === 'number') dateCells.push([rowIndex, index]);
    });
    unplaced.forEach((count, key) => { if (!empty(row[layout.fields.get(key)])) unplaced.set(key, count + 1); });

    Object.entries(profile.repeated).forEach(([key, { start, size, count, parts }]) => {
      layout.payments[BLOCK_OF[key]].forEach((from, number) => {
        const paid = row[from];
        if (empty(paid)) return;
        if (number > count) { leftOut.payments += 1; leftOut.amount += Number(paid) || 0; return; }
        const group = start.index + (number - 1) * size;
        put(group + parts.paid, paid);
        if (parts.method !== undefined) put(group + parts.method, row[from + 1]);
      });
    });
    // A file without one of the two groups of payments has no place for them
    Object.entries(BLOCK_OF).filter(([key]) => !profile.repeated[key]).forEach(([, block]) => {
      layout.payments[block].forEach((from) => { if (!empty(row[from])) { leftOut.payments += 1; leftOut.amount += Number(row[from]) || 0; } });
    });

    // The notes go back to the columns they came from («TITLE: value | …»); the rest stays in the notes column
    const notes = row[layout.fields.get('notes')];
    if (!empty(notes)) {
      const rest = String(notes).split(' | ').filter((part) => {
        const column = noteColumns.find(({ prefix }) => part.startsWith(prefix));
        if (column) put(column.index, part.slice(column.prefix.length));
        return !column;
      }).join(' | ');
      if (rest && notesAt !== undefined) put(notesAt, rest);
      else if (rest) leftOut.notes += 1;
    }
    return out;
  });

  // The client's sheet from its first row: what is above its titles, its titles and one row per unit, in the same columns
  const lead = Array.from({ length: sheet.firstRow - 1 }, () => []);
  const shift = (cells) => [...Array(firstColumn).fill(null), ...Array.from({ length: width }, (_, i) => cells[i] ?? null)];
  const matrix = [...lead, ...sheet.top.map(shift), ...body.map(shift)];
  const worksheet = XLSX.utils.aoa_to_sheet(matrix);
  const firstDataRow = lead.length + sheet.top.length;
  dateCells.forEach(([row, column]) => {
    const cell = worksheet[XLSX.utils.encode_cell({ r: firstDataRow + row, c: firstColumn + column })];
    if (cell && cell.t === 'n') cell.z = EXCEL_DATE_FORMAT;
  });

  const missing = [...unplaced.entries()].filter(([, count]) => count > 0).map(([key, count]) => ({ field: fieldOf.get(key).header.trim(), count }));
  const about = XLSX.utils.aoa_to_sheet([
    ['La cartera de Operix, en las columnas de tu archivo'],
    [`Hoja «${sheet.name}»: ${rows.length} unidades, ${sales} con comprador. Cada dato está en la columna de donde Operix lo lee.`],
    ['Las columnas de tu archivo que Operix no usa, y las que calcula por su cuenta (totales, porcentajes), quedan vacías.'],
    [],
    ...(leftOut.payments || leftOut.notes || missing.length ? [['Lo que Operix tiene y no cabe en tu archivo']] : [['Todo lo que Operix tiene de estas unidades cabe en tu archivo.']]),
    ...(leftOut.payments ? [[`${leftOut.payments} pagos por $ ${Math.round(leftOut.amount).toLocaleString('es-CO')}: tu archivo no tiene columnas para esas cuotas.`]] : []),
    ...(leftOut.notes ? [[`Observaciones de ${leftOut.notes} unidades: tu archivo no tiene una columna de observaciones.`]] : []),
    ...missing.map(({ field, count }) => [`${field}: ${count} unidades lo tienen en Operix y tu archivo no tiene esa columna.`]),
  ]);
  about['!cols'] = [{ wch: 110 }];
  const workbook = XLSX.utils.book_new();
  const taken = String(sheet.name).slice(0, 31);
  XLSX.utils.book_append_sheet(workbook, worksheet, taken);
  XLSX.utils.book_append_sheet(workbook, about, taken === NOTES_SHEET ? `${NOTES_SHEET} 2` : NOTES_SHEET);
  return { workbook, units: rows.length, sales, leftOut: { ...leftOut, fields: missing } };
};
