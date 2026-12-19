import XLSX from 'xlsx';
import AppError from '../utils/AppError.js';
import { parseExcelDate } from '../utils/date.js';
import { plain } from '../utils/portfolioSheet.js';

/**
 * First look at a client's own spreadsheet in the import wizard («Importar datos»,
 * planes/2026-12-18-normalizacion-en-el-importador.md): its sheets, where the titles are, what each
 * column holds and which column of the Operix template it looks like. Nothing here touches the
 * database, and nothing is decided for the person: every match is a suggestion to confirm.
 *
 * Samples are real values of the file the person has just uploaded: they go back to that person only
 * and must never be logged.
 */

const SKIPPED_SHEETS = { desistimientos: 'Los desistimientos no se importan' };
const HEADER_SEARCH_ROWS = 30;
const MIN_TITLES = 3;
const MAX_TITLE_LENGTH = 80;
const PREVIEW_ROWS = 12;
const PREVIEW_CELL = 32;
const MAX_COLUMNS = 400;
const KIND_SAMPLE = 300;
const SAMPLE_COUNT = 3;
const SAMPLE_LENGTH = 40;

const blank = (value) => value === null || value === undefined || String(value).trim() === '';
const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');

/** A cell as the person reads it: a date as day/month/year, a number without noise, a text on one line. */
export const showCell = (value, max = SAMPLE_LENGTH) => {
  if (blank(value)) return '';
  if (value instanceof Date) {
    const day = parseExcelDate(value);
    return day ? `${pad(day.getUTCDate())}/${pad(day.getUTCMonth() + 1)}/${day.getUTCFullYear()}` : '';
  }
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const digitsOf = (value) => String(value).replace(/[\s.\-()+]/g, '');
const DATE_TEXT = /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$|^\d{4}-\d{2}-\d{2}/;
const isTitle = (value) => typeof value === 'string' && oneLine(value).length > 0 && oneLine(value).length <= MAX_TITLE_LENGTH
  && !/^[\d\s.,$%-]+$/.test(value) && !DATE_TEXT.test(value.trim());

/** What a column mostly holds, from a sample of its values. */
export const columnKind = (values) => {
  const sample = values.filter((v) => !blank(v)).slice(0, KIND_SAMPLE);
  if (sample.length === 0) return 'empty';
  const share = (test) => sample.filter(test).length / sample.length;
  if (share((v) => v instanceof Date || (typeof v === 'string' && DATE_TEXT.test(v.trim()))) >= 0.8) return 'date';
  if (share((v) => typeof v === 'string' && /^\S+@\S+\.\S+$/.test(v.trim())) >= 0.6) return 'email';
  const numeric = (v) => (typeof v === 'number' ? Number.isFinite(v) : /^\d+$/.test(digitsOf(v)) && digitsOf(v).length > 0);
  if (share(numeric) < 0.8) return 'text';
  const numbers = sample.filter(numeric).map((v) => (typeof v === 'number' ? v : Number(digitsOf(v))));
  const of = (test) => numbers.filter(test).length / numbers.length;
  if (of((n) => Number.isInteger(n) && /^3\d{9}$/.test(String(n))) >= 0.6) return 'phone';
  const large = of((n) => Math.abs(n) >= 10000) >= 0.7;
  // Money is round or has cents; a cédula is a whole number that is almost never a multiple of 1.000
  if (large && of((n) => !Number.isInteger(n) || n % 1000 === 0) >= 0.7) return 'money';
  if (of((n) => Number.isInteger(n) && String(Math.abs(n)).length >= 6 && String(Math.abs(n)).length <= 11) >= 0.8) return 'id';
  return 'number';
};

export const readWorkbook = (buffer) => {
  try {
    // cellStyles brings the hidden rows; cellDates the dates as dates, like the importer reads them
    return XLSX.read(buffer, { type: 'buffer', cellDates: true, cellStyles: true });
  } catch {
    throw new AppError('No se pudo leer el archivo. Guárdalo como Excel (.xlsx) o CSV y vuelve a subirlo.', 400);
  }
};

const sheetSize = (sheet) => {
  if (!sheet?.['!ref']) return { rows: 0, columns: 0, cells: 0 };
  const range = XLSX.utils.decode_range(sheet['!ref']);
  return {
    rows: range.e.r - range.s.r + 1,
    columns: range.e.c - range.s.c + 1,
    cells: Object.keys(sheet).filter((key) => key[0] !== '!').length,
  };
};

const describeSheets = (workbook) => {
  const sheets = workbook.SheetNames.map((name, i) => {
    const { rows, columns, cells } = sheetSize(workbook.Sheets[name]);
    const skipped = SKIPPED_SHEETS[plain(name)] || (workbook.Workbook?.Sheets?.[i]?.Hidden ? 'Hoja oculta' : undefined);
    return { name, rows, columns, cells, ...(skipped && { skipped }) };
  });
  const best = [...sheets].filter((s) => !s.skipped && s.cells > 0).sort((a, b) => b.cells - a.cells)[0]
    || [...sheets].sort((a, b) => b.cells - a.cells)[0];
  return sheets.map(({ name, rows, columns, skipped }) => ({
    name, rows, columns, ...(skipped && { skipped }), suggested: name === best?.name,
  }));
};

/** The row that holds the titles: the one, among the first rows, with the most cells that read like a title. */
export const findHeaderRow = (matrix) => {
  let best = { row: 0, titles: 0 };
  matrix.slice(0, HEADER_SEARCH_ROWS).forEach((cells, row) => {
    const titles = (cells || []).filter(isTitle).length;
    if (titles > best.titles) best = { row, titles };
  });
  return best.titles >= MIN_TITLES ? best.row : 0;
};

const hiddenRowsAfter = (sheet, firstRow) => (sheet['!rows'] || []).reduce((count, info, row) => (
  row > firstRow && info?.hidden ? count + 1 : count), 0);

/**
 * The columns of the sheet from its title row: letter, title, which one it is among the columns with
 * the same title (`occurrence`), a few values and what it mostly holds.
 */
const describeColumns = (matrix, headerRow, firstColumn) => {
  const titles = matrix[headerRow] || [];
  const data = matrix.slice(headerRow + 1);
  const width = Math.min(MAX_COLUMNS, Math.max(titles.length, ...data.slice(0, KIND_SAMPLE).map((r) => (r || []).length), 0));
  const seen = new Map();
  const columns = [];
  for (let index = 0; index < width; index++) {
    const values = data.map((row) => row?.[index]);
    const filled = values.filter((v) => !blank(v)).length;
    const header = blank(titles[index]) ? '' : oneLine(titles[index]);
    if (!header && filled === 0) continue;
    const key = plain(header);
    seen.set(key, (seen.get(key) || 0) + 1);
    const samples = [...new Set(values.filter((v) => !blank(v)).slice(0, 50).map((v) => showCell(v)))].slice(0, SAMPLE_COUNT);
    columns.push({
      index, letter: XLSX.utils.encode_col(firstColumn + index), header, occurrence: seen.get(key), samples, filled, kind: columnKind(values),
    });
  }
  return columns;
};

// ---------------------------------------------------------------- repeated blocks (the payments)

const QUOTA_TITLE = { initialQuotas: /^cuota inicial\s*#?\s*(\d+)$/, quotas: /^cuota\s*#?\s*(\d+)$/ };
// «$ CUOTA #1», «VALOR CUOTA 1»: what the quota is worth, next to «CUOTA #1», what was paid of it
const VALUE_PREFIX = /^(\$|valor( de)?( la)?)\s*/;
const isMethod = (column) => column && /metodo|forma de pago|medio de pago|banco/.test(plain(column.header));

/**
 * The group of columns that repeats once per quota. `anchor` columns are the ones titled like the
 * quota itself («CUOTA #3»); the group is as wide as the distance between two of them, and it ends
 * at the payment method when one follows the paid amount (as in the Operix template).
 * @returns {{ start, size, count, parts: { paid, method? } } | null}
 */
const findRepeated = (columns, key) => {
  const byIndex = new Map(columns.map((c) => [c.index, c]));
  const numbered = new Map(); // quota number → { paid: column, first: lowest index of a column of that quota }
  columns.forEach((column) => {
    const title = plain(column.header);
    const bare = title.replace(VALUE_PREFIX, '');
    const match = bare.match(QUOTA_TITLE[key]);
    if (!match) return;
    const n = Number(match[1]);
    const entry = numbered.get(n) || { first: column.index };
    entry.first = Math.min(entry.first, column.index);
    // The paid amount is the column without «$» or «VALOR»; with only one column per quota, that one
    const plainTitle = bare === title;
    if (!entry.paid || (plainTitle && !entry.sure)) Object.assign(entry, { paid: column, sure: plainTitle });
    numbered.set(n, entry);
  });
  const first = numbered.get(1);
  if (!first?.paid) return null;
  const second = numbered.get(2);
  const anchor = first.paid.index;
  const methodNext = isMethod(byIndex.get(anchor + 1));
  // One quota only: it ends at its method, or it is just its own column
  const size = second?.paid ? second.paid.index - anchor : (methodNext ? anchor + 2 : anchor + 1) - first.first;
  if (size < 1) return null;
  const start = Math.max(0, methodNext ? Math.min(first.first, anchor + 2 - size) : first.first);
  let count = 1;
  while (numbered.get(count + 1)?.paid?.index === anchor + count * size) count += 1;
  const paid = anchor - start;
  if (paid < 0 || paid >= size) return null;
  return { start, size, count, parts: { paid, ...(methodNext && paid + 1 < size && { method: paid + 1 }) } };
};

const blockColumns = (repeated) => new Set(Object.values(repeated).flatMap(({ start, size, count }) => (
  Array.from({ length: size * count }, (_, i) => start + i))));

// ---------------------------------------------------------------- suggestions

const EXACT = 100;
const ALIAS = 90;
const HINT = 50;
const KIND_FITS = {
  date: ['date', 'text', 'empty'],
  money: ['money', 'number', 'empty'],
  number: ['number', 'money', 'id', 'empty'],
  phone: ['phone', 'number', 'id', 'text', 'empty'],
  id: ['id', 'number', 'phone', 'text', 'empty'],
  email: ['email', 'text', 'empty'],
};
const hasWord = (title, hint) => new RegExp(`(^|[^a-z0-9])${hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(title);

const matchScore = (field, column) => {
  const title = plain(column.header);
  if (!title) return 0;
  const fits = !KIND_FITS[field.type] || KIND_FITS[field.type].includes(column.kind);
  if (title === plain(field.header)) return EXACT;
  if ((field.aliases || []).some((alias) => plain(alias) === title)) return ALIAS;
  if (!fits) return 0;
  const hint = (field.hints || []).map(plain).filter((h) => hasWord(title, h)).sort((a, b) => b.length - a.length)[0];
  // The longer the hint and the closer to the whole title, the better the match
  return hint ? HINT + Math.round((hint.length / title.length) * 30) : 0;
};

/**
 * Which column each field of the template looks like. A title equal to the template's (or to another
 * name the importer reads) is a sure match ('high'); a title that only has a known word, or a column
 * found by what it holds, is 'medium'. A title that appears twice is never sure: the person chooses.
 */
export const suggestFields = (columns, catalog, repeated = {}) => {
  const inBlock = blockColumns(repeated);
  const free = columns.filter((c) => !inBlock.has(c.index));
  const repeatedTitle = (column) => free.filter((c) => plain(c.header) === plain(column.header)).length > 1;
  const fields = catalog.fields.filter((f) => !f.computed);
  const pairs = fields.flatMap((field) => free.map((column) => ({ field, column, score: matchScore(field, column) })))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.column.index - b.column.index);
  const taken = new Set();
  const suggestion = {};
  pairs.forEach(({ field, column, score }) => {
    if (suggestion[field.key] || taken.has(column.index)) return;
    taken.add(column.index);
    suggestion[field.key] = {
      index: column.index, confidence: score >= ALIAS && !repeatedTitle(column) ? 'high' : 'medium', reason: 'header',
    };
  });

  // Two columns titled «CEDULA»: the one right after the advisor's name is the advisor's, the other the buyer's
  const idTitle = plain(fields.find((f) => f.key === 'buyerId')?.header || '');
  const ids = free.filter((c) => plain(c.header) === idTitle);
  const advisorName = suggestion.advisorName && columns.find((c) => c.index === suggestion.advisorName.index);
  if (ids.length > 1 && advisorName) {
    const next = free[free.indexOf(advisorName) + 1];
    const advisorId = ids.find((c) => c.index === next?.index);
    const buyerId = ids.find((c) => c.index !== advisorId?.index);
    if (advisorId && buyerId) {
      const keep = Object.entries(suggestion).filter(([key, s]) => !['buyerId', 'advisorId'].includes(key)
        && ![advisorId.index, buyerId.index].includes(s.index));
      Object.keys(suggestion).forEach((key) => delete suggestion[key]);
      Object.assign(suggestion, Object.fromEntries(keep), {
        advisorId: { index: advisorId.index, confidence: 'medium', reason: 'header' },
        buyerId: { index: buyerId.index, confidence: 'medium', reason: 'header' },
      });
    }
  }

  // What the column holds, for the two kinds that are hard to mistake
  [['phone1', 'phone'], ['email', 'email']].forEach(([key, kind]) => {
    if (suggestion[key]) return;
    const used = new Set(Object.values(suggestion).map((s) => s.index));
    const column = free.find((c) => c.kind === kind && !used.has(c.index));
    if (column) suggestion[key] = { index: column.index, confidence: 'medium', reason: 'content' };
  });
  return suggestion;
};

const ROW_NUMBER_TITLE = /^(no\.?|n[°ºo]\.?|nro\.?|#|item|consecutivo)$/;

/**
 * Columns of the file that need no place in Operix: the ones Operix works out by itself (collected,
 * to collect…) and the one that only numbers the rows. Suggested as «not used», with the reason.
 */
export const suggestIgnored = (columns, catalog, { fields = {}, repeated = {} } = {}) => {
  const inBlock = blockColumns(repeated);
  const used = new Set(Object.values(fields).map((f) => f.index));
  const computed = new Set(catalog.fields.filter((f) => f.computed).map((f) => plain(f.header)));
  return columns.filter((c) => !inBlock.has(c.index) && !used.has(c.index)).flatMap((column) => {
    const title = plain(column.header);
    if (computed.has(title)) return [{ index: column.index, reason: 'computed' }];
    if (ROW_NUMBER_TITLE.test(title) && ['number', 'empty'].includes(column.kind)) return [{ index: column.index, reason: 'rowNumber' }];
    return [];
  });
};

/** Whether the file already comes in the Operix template: its own titles, with no doubt between two columns. */
const looksLikeTemplate = (columns, catalog, suggestion) => {
  const needed = catalog.fields.filter((f) => !f.computed);
  const sure = needed.filter((f) => suggestion[f.key]?.confidence === 'high'
    && plain(columns.find((c) => c.index === suggestion[f.key].index)?.header) === plain(f.header));
  const unit = needed.find((f) => f.key === 'unit');
  return sure.includes(unit) && sure.some((f) => f.key === 'unitState') && sure.length >= needed.length * 0.6;
};

// ---------------------------------------------------------------- the whole answer

/**
 * Reads a spreadsheet (xlsx, xls or csv) for the wizard.
 * @param {Buffer} buffer - The file
 * @param {Object} options
 * @param {Object} options.catalog - portfolioFieldCatalog(...) of the project
 * @param {string} [options.sheet] - Sheet to read; the one with the most data when omitted
 * @param {number} [options.headerRow] - Row of the titles, 1-based as in Excel; found when omitted
 */
export const inspectWorkbook = (buffer, { catalog, sheet: sheetName, headerRow: headerRowInput } = {}) => {
  const workbook = readWorkbook(buffer);
  const sheets = describeSheets(workbook);
  if (sheets.length === 0 || sheets.every((s) => s.rows === 0)) throw new AppError('El archivo no tiene datos.', 400);
  if (sheetName !== undefined && !workbook.SheetNames.includes(sheetName)) throw new AppError('Esa hoja no está en el archivo.', 400);
  const name = sheetName ?? sheets.find((s) => s.suggested).name;
  const sheet = workbook.Sheets[name];
  const range = sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : { s: { r: 0, c: 0 } };
  // Rows as arrays, from the first used cell of the sheet; raw values, so nothing is rounded or reformatted
  const matrix = sheet['!ref'] ? XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true, blankrows: true }) : [];

  const asked = Number.parseInt(headerRowInput, 10);
  const headerRow = Number.isInteger(asked) && asked - 1 - range.s.r >= 0 && asked - 1 - range.s.r < matrix.length
    ? asked - 1 - range.s.r
    : findHeaderRow(matrix);
  const columns = describeColumns(matrix, headerRow, range.s.c);
  const repeated = Object.fromEntries(Object.keys(QUOTA_TITLE)
    .map((key) => [key, findRepeated(columns, key)])
    .filter(([, block]) => block));
  const fields = suggestFields(columns, catalog, repeated);
  const rowsCount = matrix.slice(headerRow + 1).filter((row) => (row || []).some((v) => !blank(v))).length;

  return {
    sheets,
    sheet: name,
    headerRow: headerRow + range.s.r + 1,
    firstRow: range.s.r + 1,
    preview: matrix.slice(0, PREVIEW_ROWS).map((row) => (row || []).slice(0, MAX_COLUMNS).map((v) => showCell(v, PREVIEW_CELL))),
    columns,
    rowsCount,
    hiddenRows: hiddenRowsAfter(sheet, headerRow + range.s.r),
    isOperixTemplate: looksLikeTemplate(columns, catalog, fields),
    suggestion: { fields, repeated, ignored: suggestIgnored(columns, catalog, { fields, repeated }) },
  };
};
