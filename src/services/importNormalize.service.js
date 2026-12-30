import XLSX from 'xlsx';
import AppError from '../utils/AppError.js';
import { METHOD_HEADER, ROW_NUMBER_HEADER } from '../data/portfolioFields.js';
import { plain } from '../utils/portfolioSheet.js';
import { knownValue } from '../utils/importListValues.js';
import { findSheetName, readWorkbook, showCell } from './importInspect.service.js';
import { PROBLEM_TEXTS, CLEANING_LABELS } from '../data/importProblems.js';

/**
 * A client's own spreadsheet turned into the Operix template (import wizard, step B): the columns the
 * profile says, each value cleaned by the kind of its column, the lists translated, and everything that
 * could not be read reported with its row. Pure: it reads a buffer and writes nothing.
 *
 * The rules come from the script that normalized the first portfolios (scripts/normalizar-marbella):
 * nothing is guessed (a value without a rule stays empty and is reported), a merged cell repeats the
 * buyer and never the money, a repeated unit keeps its first row, and the totals of the file are
 * compared with the totals of the result.
 */

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const DAY_MS = 86400 * 1000;
const LIST_ROWS = 200;
const PREVIEW_ROWS = 100;
const SHEET_NAME = 'Plantilla Importación';

// Plausibility of a sale: they only report, the values are copied as they are
const EARLY_START_DAYS = 31;
const AHEAD_QUOTAS = 3;
const PRICE_RATIO = [0.5, 1.8];
const QUOTA_RATIO = 2;
const PLAN_EXCESS = 1.2;
const PAID_EXCESS = 1.005;
const NAME_SIMILARITY = 0.8;

const IDENTITY = ['stage', 'block', 'tower', 'floor', 'unit'];
const COUNTS = ['quotaCount', 'initialCount', 'paymentDay'];
const SALE_STATES = ['Vendido', 'Apartado'];

const blank = (value) => value === null || value === undefined || String(value).trim() === '';
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const wholeText = (value) => (isNumber(value) && Number.isInteger(value) ? String(value) : null);

/** A number written as text, read as the importer reads it: a separator before 1 or 2 final digits is the decimal mark */
export const parseNumberText = (text) => {
  const raw = String(text).trim();
  if (!/^-?\$?\s*[\d.,]+$/.test(raw)) return null;
  const negative = raw.startsWith('-');
  const clean = raw.replace(/[\s$-]/g, '');
  const decimal = clean.match(/^([\d.,]*?)[.,](\d{1,2})$/);
  const whole = (decimal ? decimal[1] : clean).replace(/[.,]/g, '');
  if (!/^\d*$/.test(whole) || (!whole && !decimal)) return null;
  const value = decimal ? Number(`${whole || '0'}.${decimal[2]}`) : Number(whole);
  return negative ? -value : value;
};

const dayOf = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
};
const showDay = (date) => `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`;
const parseDay = (text) => {
  const m = String(text || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? dayOf(Number(m[3]), Number(m[2]), Number(m[1])) : null;
};
const addMonths = (date, months) => {
  const total = date.getUTCMonth() + months;
  return new Date(Date.UTC(date.getUTCFullYear() + Math.floor(total / 12), ((total % 12) + 12) % 12, Math.min(date.getUTCDate(), 28)));
};

const TEXT_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/;

/**
 * A date cell as «DD/MM/YYYY» text (the form the importer never shifts by a day), or the reason it
 * cannot be read. `order` is how a text date is written: day first ('dmy') or month first ('mdy').
 * @returns {{ value?: string, issue?: string, cleaned?: string, text?: boolean, ambiguous?: boolean, evidence?: 'dmy'|'mdy' }}
 */
export const readDate = (raw, order = 'dmy') => {
  const inRange = (date) => (date.getUTCFullYear() >= MIN_YEAR && date.getUTCFullYear() <= MAX_YEAR ? { value: showDay(date) } : { issue: 'dateYear' });
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { issue: 'dateInvalid' };
    // A cell holding 0 with a date or time format reads as a day of 1899 or 1900: it is «no date»
    if (raw.getUTCFullYear() < 1901) return { issue: 'dateZero' };
    return inRange(new Date(Math.round(raw.getTime() / DAY_MS) * DAY_MS));
  }
  if (isNumber(raw)) {
    if (raw === 0) return { issue: 'dateZero' };
    if (raw < 1 || raw >= 60000) return { issue: 'dateInvalid' };
    const read = inRange(new Date(Math.floor(raw + 1e-9 - 25569) * DAY_MS));
    return read.value ? { ...read, cleaned: 'dateSerial' } : read;
  }
  const text = oneLine(raw);
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (iso) {
    const date = dayOf(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    // Year first is read one way only: it never asks the person for the order
    const read = date ? inRange(date) : { issue: 'dateInvalid' };
    return read.value ? { ...read, cleaned: 'dateText' } : read;
  }
  const parts = text.match(TEXT_DATE);
  if (!parts) return { issue: 'dateInvalid' };
  const [first, second, rawYear] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const year = parts[3].length === 2 ? 2000 + rawYear : rawYear;
  const [day, month] = order === 'mdy' ? [second, first] : [first, second];
  const evidence = first > 12 && second <= 12 ? 'dmy' : second > 12 && first <= 12 ? 'mdy' : undefined;
  const date = dayOf(year, month, day);
  if (!date) return { issue: 'dateInvalid', text: true, evidence };
  const read = inRange(date);
  return { ...read, text: true, evidence, ambiguous: first <= 12 && second <= 12 && first !== second, ...(read.value && { cleaned: 'dateText' }) };
};


/** Distance between two names as a share of the longer one (1 = the same) */
const similarity = (a, b) => {
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!long.length) return 1;
  let previous = Array.from({ length: short.length + 1 }, (_, i) => i);
  for (let i = 1; i <= long.length; i++) {
    const current = [i];
    for (let j = 1; j <= short.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (long[i - 1] === short[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return 1 - previous[short.length] / long.length;
};

const money = (value) => `$ ${Math.round(value).toLocaleString('es-CO')}`;

/**
 * The sheet a profile points at, as rows of raw values, with what the reading needs: the cells that are
 * Excel errors and the cells that belong to a merged range of several rows.
 */
const readSheet = (buffer, profile) => {
  const workbook = readWorkbook(buffer);
  const sheet = workbook.Sheets[findSheetName(workbook.SheetNames, profile.sheet.name)];
  if (!sheet || !sheet['!ref']) throw new AppError(`La hoja «${profile.sheet.name}» ya no está en el archivo. Vuelve al paso Archivo.`, 400);
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true, blankrows: true });
  const headerIndex = profile.sheet.headerRow - 1 - range.s.r;
  if (headerIndex < 0 || headerIndex >= matrix.length) throw new AppError('La fila de los títulos ya no está en el archivo. Vuelve al paso Archivo.', 400);
  const merged = new Map();
  (sheet['!merges'] || []).forEach(({ s, e }) => {
    if (s.r === e.r) return;
    for (let r = s.r; r <= e.r; r++) {
      for (let c = s.c; c <= e.c; c++) merged.set(`${r - range.s.r}:${c - range.s.c}`, { row: s.r - range.s.r, column: s.c - range.s.c, from: s.r + 1, to: e.r + 1 });
    }
  });
  const isError = (row, column) => sheet[XLSX.utils.encode_cell({ r: row + range.s.r, c: column + range.s.c })]?.t === 'e';
  const letter = (column) => XLSX.utils.encode_col(column + range.s.c);
  return { matrix, headerIndex, firstRow: range.s.r + 1, merged, isError, letter };
};

/** The profile's columns checked against the titles of the file: a column that moved is never read by position */
const resolveColumns = (profile, { matrix, headerIndex, letter }) => {
  const titles = matrix[headerIndex] || [];
  const at = (ref, what) => {
    const title = blank(titles[ref.index]) ? '' : oneLine(titles[ref.index]);
    if (plain(title) !== plain(ref.header)) {
      throw new AppError(`La columna de ${what} («${ref.header || letter(ref.index)}») ya no está donde se emparejó. Vuelve al paso Columnas.`, 400);
    }
    return ref.index;
  };
  return {
    fields: Object.fromEntries(Object.entries(profile.fields).map(([key, ref]) => [key, at(ref, key)])),
    repeated: Object.fromEntries(Object.entries(profile.repeated).map(([key, block]) => [key, { ...block, start: at(block.start, 'los pagos') }])),
    notes: profile.notes.map((ref) => ({ index: at(ref, 'observaciones'), header: ref.header })),
    title: (index) => (blank(titles[index]) ? '' : oneLine(titles[index])),
  };
};

/** The titles of the result: the template without the columns Operix works out, with as many payments as the file has */
const outputHeaders = (catalog, repeated) => {
  const block = (key) => {
    const known = catalog.repeated.find((r) => r.key === key);
    return Array.from({ length: repeated[key]?.count || 0 }, (_, i) => ({ header: known.header.replace('{n}', i + 1), block: key, group: i, part: 'paid' }))
      .flatMap((paid) => [paid, { header: METHOD_HEADER, block: key, group: paid.group, part: 'method' }]);
  };
  return [{ header: ROW_NUMBER_HEADER, row: true }, ...catalog.fields.flatMap((field) => {
    if (field.key === 'initialTotal') return block('initialQuotas');
    if (field.key === 'collected') return block('quotas');
    return field.computed ? [] : [{ header: field.header, field }];
  })];
};

/**
 * Normalizes a file with a profile.
 * @param {Buffer} buffer - the client's file
 * @param {{ catalog, profile, today?: Date }} options - `profile` as parseProfile returns it (with values and dates)
 */
export const normalizeFile = (buffer, { catalog, profile, today = new Date() }) => {
  const source = readSheet(buffer, profile);
  const { matrix, headerIndex, merged, isError, letter } = source;
  const columns = resolveColumns(profile, source);
  const order = profile.dates?.order === 'mdy' ? 'mdy' : 'dmy';
  const chosen = profile.values || {};
  // The note a value adds to the sale (profile.valueNotes): field → word of the file → { target, text }
  const notesOfValues = new Map();
  (profile.valueNotes || []).forEach(({ field, key, target, text }) => {
    if (!notesOfValues.has(field)) notesOfValues.set(field, new Map());
    notesOfValues.get(field).set(key, { target, text });
  });
  const fieldOf = new Map(catalog.fields.map((field) => [field.key, field]));
  const headers = outputHeaders(catalog, columns.repeated);
  const position = new Map(headers.map((h, i) => [h.field?.key || `${h.block}:${h.group}:${h.part}`, i]));
  const rowNumber = (index) => source.firstRow + index;
  const columnName = (index) => `${letter(index)} · ${columns.title(index) || 'sin título'}`;

  const problems = new Map();
  const report = (kind, row, unit, column, detail = '') => {
    if (!problems.has(kind)) problems.set(kind, []);
    problems.get(kind).push({ row, unit, column, detail });
  };
  const cleaning = new Map();
  const cleaned = (kind) => cleaning.set(kind, (cleaning.get(kind) || 0) + 1);
  const dates = { textDates: 0, ambiguous: 0, dmy: 0, mdy: 0, unreadable: [] };
  const lists = new Map();

  // A merged cell of several rows: the buyer and the unit are repeated in each row; the money and the plan stay in the first
  const repeats = (field) => field.group !== 'plan' && field.type !== 'money';
  const mergedMoney = new Map();
  const mergedRepeated = new Set();
  const rawAt = (index, column, field) => {
    const own = matrix[index]?.[column];
    const range = merged.get(`${index}:${column}`);
    if (!range || range.row === index) return own;
    if (blank(matrix[range.row]?.[range.column])) return own;
    if (field && repeats(field)) { mergedRepeated.add(`${range.from}:${range.to}:${range.column}`); return matrix[range.row][range.column]; }
    mergedMoney.set(`${range.from}:${range.to}:${range.column}`, range);
    return own;
  };
  // What a list value becomes, without counting it: chosen by the person, else what Operix already understands
  const translate = (field, raw) => {
    const picked = chosen[field.key]?.[blank(raw) ? '' : plain(raw)];
    return picked !== undefined ? picked || null : (blank(raw) ? null : knownValue(field, raw) ?? null);
  };

  const convert = (field, raw, ctx) => {
    const { row, unit, column, errorCell } = ctx;
    if (errorCell) { report('excelError', row, unit, column); return null; }
    if (blank(raw)) return null;
    switch (field.type) {
    case 'date': {
      const read = readDate(raw, order);
      if (read.text) dates.textDates++;
      if (read.evidence) dates[read.evidence]++;
      if (read.ambiguous) dates.ambiguous++;
      if (read.cleaned) cleaned(read.cleaned);
      if (read.issue === 'dateZero') { report('dateZero', row, unit, column); return null; }
      if (read.issue) {
        dates.unreadable.push({ row, column, value: showCell(raw), why: PROBLEM_TEXTS[read.issue].title });
        report(read.issue, row, unit, column, showCell(raw));
        return null;
      }
      return read.value;
    }
    case 'money':
    case 'number': {
      if (isNumber(raw)) return raw;
      const parsed = parseNumberText(raw);
      if (parsed !== null) { cleaned('numberText'); return parsed; }
      const leading = COUNTS.includes(field.key) && String(raw).match(/^\s*(\d{1,3})\b/);
      if (leading) { cleaned('numberWithText'); return Number(leading[1]); }
      report('textInNumber', row, unit, column, showCell(raw));
      return null;
    }
    case 'id': {
      const whole = wholeText(raw);
      if (whole !== null) return whole;
      if (isNumber(raw)) { report('idDecimals', row, unit, column); return null; }
      const text = oneLine(raw);
      const compact = text.replace(/[.\s,-]/g, '');
      if (/^\d+$/.test(compact)) { if (compact !== text) cleaned('idDots'); return compact; }
      if (field.key === 'advisorId') { report('advisorIdText', row, unit, column); return null; }
      report('idLetters', row, unit, column);
      return text;
    }
    case 'phone': {
      const whole = wholeText(raw);
      const text = whole ?? oneLine(raw);
      const compact = text.replace(/[\s().-]/g, '');
      if (!/^\+?\d+$/.test(compact)) { report('phoneText', row, unit, column); return text; }
      if (compact !== text) cleaned('phoneSpaces');
      if (![7, 10, 12].includes(compact.replace('+', '').length)) report('phoneLength', row, unit, column);
      return compact;
    }
    case 'choice':
    case 'yesno':
      return ctx.listValue;
    default:
      if (raw instanceof Date) return showDay(new Date(Math.round(raw.getTime() / DAY_MS) * DAY_MS));
      if (isNumber(raw)) return wholeText(raw) ?? String(raw);
      { const text = String(raw).trim(); if (text !== String(raw)) cleaned('spaces'); return text; }
    }
  };

  /** A value of a list column: counted for the table of the step, and translated when it has a rule */
  const listValue = (field, raw, row, unit, column) => {
    const empty = blank(raw);
    // An empty state is a value too: Operix would import the unit as sold
    if (empty && field.key !== 'unitState') return null;
    const key = empty ? '' : plain(raw);
    if (!lists.has(field.key)) lists.set(field.key, new Map());
    const seen = lists.get(field.key);
    if (!seen.has(key)) {
      const picked = chosen[field.key]?.[key];
      const known = empty ? undefined : knownValue(field, raw);
      seen.set(key, {
        key, value: empty ? '' : oneLine(raw), rows: 0, firstRows: [],
        // What Operix understands by itself, whatever the person chose: what the value goes back to without their rule
        known: known ?? null,
        to: picked !== undefined ? picked : known ?? null,
        source: picked !== undefined ? 'chosen' : known !== undefined ? 'known' : 'none',
      });
    }
    const entry = seen.get(key);
    entry.rows++;
    if (entry.firstRows.length < 5) entry.firstRows.push(row);
    if (entry.source === 'none' && !empty) report('valueWithoutRule', row, unit, column, entry.value);
    return entry.to || null;
  };

  // ---- rows
  const out = [];
  const leftOut = [];
  const seenUnits = new Map();
  const totals = { all: new Map(), kept: new Map(), out: new Map() };
  const add = (bucket, key, value) => { if (isNumber(value)) bucket.set(key, (bucket.get(key) || 0) + value); };
  const lenient = (value) => (isNumber(value) ? value : blank(value) ? null : parseNumberText(value));
  const statesInFile = new Map();
  let rowsRead = 0;
  let emptyRows = 0;
  let totalRows = 0;
  // Where the money is, and what each of those columns adds up to so far: a row of totals repeats those sums
  const moneyCells = [
    ...Object.entries(columns.fields).filter(([key]) => fieldOf.get(key).type === 'money'),
    ...Object.entries(columns.repeated).flatMap(([key, { start, size, count, parts }]) => Array.from({ length: count }, (_, g) => [key, start + g * size + parts.paid])),
  ];
  const sums = { all: new Map(), sinceTotals: new Map(), rows: 0, rowsSinceTotals: 0 };
  const near = (a, b) => isNumber(b) && b !== 0 && Math.abs(a - b) <= Math.abs(b) * 0.001 + 1;
  const TOTALS_LABEL = /^((sub|gran)\s*)?total(es)?(\s|:|$)|^suma(s|toria)?(\s|:|$)/;
  /** A row without unit nor buyer that only repeats the sums of the rows above it, or says so */
  const isTotalsRow = (line, numbers) => {
    if (columns.fields.buyerId !== undefined && !blank(line[columns.fields.buyerId])) return false;
    if (line.some((cell) => typeof cell === 'string' && TOTALS_LABEL.test(plain(cell)))) return true;
    // The sum of one row alone is that row again: it would not tell a total from a sale that lost its unit
    return numbers.length > 0 && numbers.every(([, column, value]) => (sums.rows > 1 && near(value, sums.all.get(column)))
      || (sums.rowsSinceTotals > 1 && near(value, sums.sinceTotals.get(column))));
  };

  const usedColumns = [
    ...Object.values(columns.fields),
    ...Object.values(columns.repeated).flatMap(({ start, size, count }) => Array.from({ length: size * count }, (_, i) => start + i)),
    ...columns.notes.map((n) => n.index),
  ];

  for (let index = headerIndex + 1; index < matrix.length; index++) {
    const line = matrix[index] || [];
    if (!usedColumns.some((column) => !blank(line[column]))) continue;
    rowsRead++;
    const row = rowNumber(index);
    const identity = IDENTITY.filter((key) => columns.fields[key] !== undefined).map((key) => {
      const raw = rawAt(index, columns.fields[key], fieldOf.get(key));
      return [key, blank(raw) ? '' : wholeText(raw) ?? oneLine(raw)];
    });
    const unitLabel = identity.filter(([, value]) => value).map(([key, value]) => `${oneLine(fieldOf.get(key).header).toLowerCase().replace(/^./, (c) => c.toUpperCase())} ${value}`).join(' · ');
    const unitValue = identity.find(([key]) => key === 'unit')?.[1];

    // The money of every row of the file, kept or not: what the result is compared with
    const rowMoney = moneyCells.map(([key, column]) => [key, column, lenient(line[column])]);
    const numbers = rowMoney.filter(([, , value]) => isNumber(value) && value !== 0);
    // A row of totals is not a unit and its money is the money of the others: counting it would double the file
    if (!unitValue && isTotalsRow(line, numbers)) {
      totalRows++;
      leftOut.push({ row, why: 'Fila de totales' });
      sums.sinceTotals.clear();
      sums.rowsSinceTotals = 0;
      continue;
    }
    sums.rows++;
    sums.rowsSinceTotals++;
    numbers.forEach(([, column, value]) => { add(sums.all, column, value); add(sums.sinceTotals, column, value); });
    rowMoney.forEach(([key, , value]) => add(totals.all, key, value));
    if (columns.fields.unitState !== undefined) {
      const state = translate(fieldOf.get('unitState'), rawAt(index, columns.fields.unitState, fieldOf.get('unitState')));
      if (state) statesInFile.set(state, (statesInFile.get(state) || 0) + 1);
    }

    if (!unitValue) {
      const hasSale = ['buyerId', 'buyerName', 'totalValue'].some((key) => columns.fields[key] !== undefined && !blank(line[columns.fields[key]]))
        || numbers.length > 0;
      if (hasSale) { report('rowWithoutUnit', row, '', columnName(columns.fields.unit)); leftOut.push({ row, why: 'No tiene unidad' }); } else emptyRows++;
      continue;
    }
    const unitKey = identity.map(([, value]) => plain(value)).join('|');
    if (seenUnits.has(unitKey)) {
      report('duplicateUnit', row, unitLabel, columnName(columns.fields.unit), `También está en la fila ${seenUnits.get(unitKey)}; se conserva esa`);
      report('duplicateUnit', seenUnits.get(unitKey), unitLabel, columnName(columns.fields.unit), `También está en la fila ${row}; esa queda por fuera`);
      leftOut.push({ row, why: `Unidad repetida (fila ${seenUnits.get(unitKey)})` });
      continue;
    }
    seenUnits.set(unitKey, row);
    rowMoney.forEach(([key, , value]) => add(totals.kept, key, value));

    const cells = new Array(headers.length).fill(null);
    const original = {};
    cells[0] = row;
    const write = (at, value, raw) => {
      cells[at] = value;
      const before = blank(raw) ? '' : showCell(raw, 80);
      const after = value === null ? '' : showCell(value, 80);
      if (before !== after) original[at] = before;
    };
    const ruleNotes = [];
    Object.entries(columns.fields).forEach(([key, column]) => {
      const field = fieldOf.get(key);
      const raw = rawAt(index, column, field);
      const ctx = { row, unit: unitLabel, column: columnName(column), errorCell: isError(index, column) };
      if (['choice', 'yesno'].includes(field.type)) ctx.listValue = ctx.errorCell ? null : listValue(field, raw, row, unitLabel, ctx.column);
      if (['choice', 'yesno'].includes(field.type) && !ctx.errorCell) {
        const note = notesOfValues.get(key)?.get(blank(raw) ? '' : plain(raw));
        if (note) ruleNotes.push(note);
      }
      const value = IDENTITY.includes(key) ? identity.find(([k]) => k === key)[1] || null
        : ['choice', 'yesno'].includes(field.type) ? ctx.listValue : convert(field, raw, ctx);
      write(position.get(key), value, raw);
    });
    Object.entries(columns.repeated).forEach(([key, { start, size, count, parts }]) => {
      for (let g = 0; g < count; g++) {
        const column = start + g * size + parts.paid;
        const raw = rawAt(index, column);
        const paid = convert({ type: 'money', key }, raw, { row, unit: unitLabel, column: columnName(column), errorCell: isError(index, column) });
        write(position.get(`${key}:${g}:paid`), paid === 0 ? null : paid, raw);
        if (parts.method !== undefined && parts.method !== null) {
          const method = line[start + g * size + parts.method];
          write(position.get(`${key}:${g}:method`), blank(method) ? null : oneLine(method), method);
        }
      }
    });
    // Columns without a place in Operix kept in the notes, each with its title in front
    const notesAt = position.get('notes');
    const extra = columns.notes.map(({ index: column, header }) => [header || letter(column), rawAt(index, column, { group: 'follow', type: 'text' })])
      .filter(([, raw]) => !blank(raw))
      .map(([header, raw]) => `${header}: ${showCell(raw, 300)}`);
    if (extra.length && notesAt !== undefined) {
      const before = cells[notesAt];
      cells[notesAt] = [...extra, before].filter(Boolean).join(' | ');
      original[notesAt] = before || '';
    }
    // The notes of the values of this row, after what the cell already says and only once
    ruleNotes.forEach(({ target, text }) => {
      const at = position.get(target);
      if (at === undefined) return;
      const before = cells[at];
      if (plain(before).includes(plain(text))) return;
      cells[at] = [before, text].filter(Boolean).join(' | ');
      if (original[at] === undefined) original[at] = before || '';
    });
    out.push({ row, unit: unitLabel, cells, original });
  }

  // ---- what the rows say together
  const value = (entry, key) => entry.cells[position.get(key)];
  const paidOf = (entry, key) => Array.from({ length: columns.repeated[key]?.count || 0 }, (_, g) => [g + 1, entry.cells[position.get(`${key}:${g}:paid`)]])
    .filter(([, paid]) => isNumber(paid) && paid !== 0);
  const column = (key) => (columns.fields[key] !== undefined ? columnName(columns.fields[key]) : fieldOf.get(key)?.header.trim() || '');
  const paymentsColumn = columns.repeated.quotas ? `${letter(columns.repeated.quotas.start)} en adelante` : '';
  const stats = { sales: 0, payments: 0, collected: 0 };
  const buyers = [];

  out.forEach((entry) => {
    const { row, unit } = entry;
    const state = value(entry, 'unitState');
    const initial = paidOf(entry, 'initialQuotas');
    const quotas = paidOf(entry, 'quotas');
    const paid = [...initial, ...quotas].reduce((sum, [, amount]) => sum + amount, 0);
    const hasBuyer = Boolean(value(entry, 'buyerId') || value(entry, 'buyerName'));
    stats.payments += initial.length + quotas.length;
    stats.collected += paid;
    headers.forEach((h, at) => {
      if (h.field?.type === 'money') add(totals.out, h.field.key, entry.cells[at]);
      if (h.part === 'paid') add(totals.out, h.block, entry.cells[at]);
    });

    if (state === 'Disponible') {
      if (paid > 0) report('availableWithPayments', row, unit, column('unitState'), `Pagos por ${money(paid)}`);
      else if (hasBuyer) report('availableWithBuyer', row, unit, column('unitState'));
      return;
    }
    if (!state && columns.fields.unitState !== undefined && !hasBuyer && !paid) report('stateEmpty', row, unit, column('unitState'));
    // A sale, as the importer sees it: a unit that is not available, with a buyer's document or payments
    const isSale = (SALE_STATES.includes(state) || !state) && (Boolean(value(entry, 'buyerId')) || paid > 0);
    if (!isSale) {
      if (state === 'Vendido') report('soldWithoutBuyer', row, unit, column('buyerId'));
      return;
    }
    stats.sales++;
    if (value(entry, 'buyerId')) buyers.push({ row, unit, id: String(value(entry, 'buyerId')), name: oneLine(plain(value(entry, 'buyerName') || '')) });

    const contract = parseDay(value(entry, 'contractDate'));
    const start = parseDay(value(entry, 'startDate'));
    const [total, listed, count, quota] = ['totalValue', 'listPrice', 'quotaCount', 'quotaValue'].map((key) => (isNumber(value(entry, key)) ? value(entry, key) : null));
    const initialPaid = initial.reduce((sum, [, amount]) => sum + amount, 0);
    const amounts = quotas.map(([, amount]) => amount).sort((a, b) => a - b);
    const usual = amounts.length ? (amounts[Math.floor((amounts.length - 1) / 2)] + amounts[Math.ceil((amounts.length - 1) / 2)]) / 2 : null;

    if (contract && contract > today) report('contractInFuture', row, unit, column('contractDate'), showDay(contract));
    if (contract && start && (contract - start) / DAY_MS > EARLY_START_DAYS) {
      report('quotasBeforeContract', row, unit, column('startDate'), `Inicio ${showDay(start)}, contrato ${showDay(contract)}`);
    }
    if (!start && (count || quotas.length)) report('saleWithoutStart', row, unit, column('startDate'));
    const oddTotal = Boolean(total && listed && !(total / listed >= PRICE_RATIO[0] && total / listed < PRICE_RATIO[1]));
    const oddQuota = Boolean(quota && usual && !(quota / usual > 1 / QUOTA_RATIO && quota / usual < QUOTA_RATIO));
    if (oddTotal) report('oddTotal', row, unit, column('totalValue'), `Venta ${money(total)}, precio de lista ${money(listed)}`);
    if (oddQuota) report('oddQuota', row, unit, column('quotaValue'), `Cuota ${money(quota)}, pago habitual ${money(usual)}`);
    if (!oddTotal && !oddQuota) {
      if (total && count && quota && initialPaid + count * quota > PLAN_EXCESS * total) {
        report('planOverTotal', row, unit, column('quotaCount'), `Inicial ${money(initialPaid)} + ${count} cuotas de ${money(quota)} = ${money(initialPaid + count * quota)}; venta ${money(total)}`);
      }
      if (total && paid > PAID_EXCESS * total) report('paidOverTotal', row, unit, paymentsColumn, `Pagado ${money(paid)}, venta ${money(total)}`);
    }
    if (count && !quota) report('saleWithoutQuotaValue', row, unit, column('quotaValue'));
    if (start && quotas.length) {
      const ahead = quotas.filter(([n]) => addMonths(start, n - 1) > today).length;
      if (ahead >= AHEAD_QUOTAS) report('paidNotDue', row, unit, column('startDate'), `Inicio ${showDay(start)}; ${quotas.length} cuotas pagadas, ${ahead} vencen después de hoy`);
    }
  });

  // Cédulas dragged down in Excel (+1 per row), one cédula with two people, one person with two cédulas
  const named = buyers.filter((b) => b.name);
  const dragged = new Set();
  named.forEach((b, i) => {
    const before = named[i - 1];
    if (before && b.row === before.row + 1 && b.name === before.name && /^\d+$/.test(b.id) && /^\d+$/.test(before.id) && BigInt(b.id) === BigInt(before.id) + 1n) {
      dragged.add(before).add(b);
    }
  });
  dragged.forEach((b) => report('idDragged', b.row, b.unit, column('buyerId')));
  const groupBy = (list, key) => list.reduce((groups, item) => groups.set(item[key], [...(groups.get(item[key]) || []), item]), new Map());
  const others = (group, me) => group.filter((x) => x !== me).map((x) => x.row).join(', ');
  groupBy(named, 'id').forEach((group) => {
    if (group.slice(1).some((x) => similarity(group[0].name, x.name) < NAME_SIMILARITY)) {
      group.forEach((b) => report('idWithTwoNames', b.row, b.unit, column('buyerId'), `La misma cédula está en la fila ${others(group, b)} con otro nombre`));
    }
  });
  groupBy(named, 'name').forEach((group) => {
    if (new Set(group.map((x) => x.id)).size > 1 && !group.some((x) => dragged.has(x))) {
      group.forEach((b) => report('nameWithTwoIds', b.row, b.unit, column('buyerId'), `El mismo nombre está en la fila ${others(group, b)} con otra cédula`));
    }
  });
  mergedMoney.forEach(({ from, to, column: at }) => report('mergedMoney', from, `Filas ${from} a ${to}`, columnName(at), 'El valor quedó solo en la primera fila'));
  if (emptyRows) cleaning.set('emptyRows', emptyRows);
  if (totalRows) cleaning.set('totalRows', totalRows);
  if (mergedRepeated.size) cleaning.set('mergedRepeated', mergedRepeated.size);

  // ---- cuadre: the money and the states of the file against the result
  const labelOf = (key) => catalog.repeated.find((r) => r.key === key)?.label || fieldOf.get(key).header.trim();
  const sameMoney = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.5;
  const checks = [...totals.all.keys()].map((key) => {
    const [original, kept, normalized] = [totals.all.get(key) || 0, totals.kept.get(key) || 0, totals.out.get(key) || 0];
    const ok = sameMoney(original, normalized);
    // Explained: the rows that get in keep all their money; what is missing is in the rows left out
    const explained = sameMoney(kept, normalized);
    return {
      label: labelOf(key), kind: 'money', original, normalized, ok,
      ...(!ok && { explained, note: explained ? 'La diferencia está en las filas que no entran' : 'Hay valores que no se pudieron leer como número' }),
    };
  });
  const stateField = fieldOf.get('unitState');
  const stateCounts = Object.fromEntries(stateField.values.map((option) => [option, out.filter((entry) => value(entry, 'unitState') === option).length]));
  if (columns.fields.unitState !== undefined) {
    stateField.values.forEach((option) => {
      const original = statesInFile.get(option) || 0;
      const ok = original === stateCounts[option];
      checks.push({ label: `Unidades en estado ${option}`, kind: 'count', original, normalized: stateCounts[option], ok, ...(!ok && { explained: true, note: 'La diferencia está en las filas que no entran' }) });
    });
  }
  checks.unshift({
    label: 'Filas con datos', kind: 'count', original: rowsRead, normalized: out.length + leftOut.length + emptyRows, ok: true,
    ...(leftOut.length + emptyRows > 0 && { note: `${out.length} entran, ${leftOut.length} quedan por fuera y ${emptyRows} no tienen unidad ni datos de venta` }),
  });

  const suggested = dates.dmy > 0 && dates.mdy === 0 ? 'dmy' : dates.mdy > 0 && dates.dmy === 0 ? 'mdy' : null;
  return {
    headers: headers.map((h) => h.header),
    // What each output column is: the key of its field, 'paid' or 'method' for the payments, 'row' for the row number
    columnKeys: headers.map((h) => h.field?.key || h.part || 'row'),
    rows: out,
    // The title each payment column has in the client's file: 'quotas:3' → «CUOTA #3»
    paymentTitles: Object.fromEntries(Object.entries(columns.repeated).flatMap(([key, { start, size, count, parts }]) => (
      Array.from({ length: count }, (_, g) => [`${key}:${g + 1}`, columns.title(start + g * size + parts.paid) || letter(start + g * size + parts.paid)])
    ))),
    values: {
      lists: [...lists.entries()].map(([key, seen]) => {
        const field = fieldOf.get(key);
        const values = [...seen.values()].sort((a, b) => (a.source === 'none' ? 0 : 1) - (b.source === 'none' ? 0 : 1) || b.rows - a.rows);
        return { field: key, header: field.header.trim(), column: columnName(columns.fields[key]), options: field.values, values, unresolved: values.filter((v) => v.source === 'none').length };
      }),
      dates: { order, suggested, textDates: dates.textDates, ambiguous: dates.ambiguous, unreadableCount: dates.unreadable.length, unreadable: dates.unreadable.slice(0, LIST_ROWS) },
      cleaning: [...cleaning.entries()].map(([kind, count]) => ({ kind, label: CLEANING_LABELS[kind], count })),
    },
    result: {
      rowsRead, rowsOut: out.length, units: out.length, sales: stats.sales, buyers: new Set(buyers.map((b) => b.id)).size, payments: stats.payments, collected: stats.collected, leftOut,
    },
    // ok: nothing differs · explained: what differs is only the money of the rows left out
    cuadre: { ok: checks.every((check) => check.ok), explained: checks.every((check) => check.ok || check.explained), checks },
    problems: [...problems.entries()].map(([kind, rows]) => ({
      kind, ...PROBLEM_TEXTS[kind], count: rows.length, rows: rows.sort((a, b) => a.row - b.row).slice(0, LIST_ROWS),
    })),
    // Every row of every problem, for the list of data to complete (importTodo.service.js)
    problemRows: new Map([...problems.entries()].map(([kind, rows]) => [kind, rows])),
    // The sheet as the client keeps it: its name, the rows down to its titles and how wide it is
    sheet: {
      name: profile.sheet.name, firstRow: source.firstRow, titleRow: rowNumber(headerIndex), top: matrix.slice(0, headerIndex + 1),
      width: Math.max(0, ...matrix.slice(0, headerIndex + 1).map((row) => row.length)), letter,
    },
    preview: previewOf(headers.map((h) => h.header), out),
  };
};

/** The first rows as the step «Revisión» shows them, with what each changed cell said in the client's file */
export const previewOf = (headers, rows) => ({
  headers,
  rows: rows.slice(0, PREVIEW_ROWS).map(({ row, cells, original }) => ({ row, cells: cells.map((cell) => (cell === null ? '' : showCell(cell, 80))), changed: original })),
  total: rows.length,
});

/** The normalized rows as a workbook in the Operix template, and the row of the client's file each one comes from */
export const normalizedWorkbook = ({ headers, rows }) => {
  const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows.map((entry) => entry.cells)]);
  return { workbook: { SheetNames: [SHEET_NAME], Sheets: { [SHEET_NAME]: sheet } }, rowNumbers: rows.map((entry) => entry.row) };
};
