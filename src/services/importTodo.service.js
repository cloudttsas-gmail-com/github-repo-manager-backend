import crypto from 'crypto';
import XLSX from 'xlsx';
import ImportState from '../models/ImportState.js';
import { PROBLEM_LEVELS, PROBLEM_TEXTS } from '../data/importProblems.js';

/**
 * «Datos por completar» (import wizard, step E): what the client has to correct in its own spreadsheet,
 * as a list to hand over (PDF or Excel). It is made of the problems the wizard finds while reading the
 * file (importNormalize.service.js) and the rows the importer refuses, with the row, the unit and the
 * column of the client's file. It replaces the PDF the normalization scripts used to write
 * (.claude/skills/normalizar-datos/references/diseno-pdf.md keeps the decisions about its design).
 * Never a buyer's name or ID: only rows, units, columns, amounts and dates.
 */

export const TODO_LEVELS = {
  reject: { label: 'No entran a Operix', priority: 'Alta', hint: 'Operix no puede importar estas filas como están.' },
  critical: { label: 'Críticos', priority: 'Alta', hint: 'Entran, pero cambian dinero o dejan la venta mal.' },
  // Only in the list of what was already imported (importReviewTodo.service.js)
  lots: { label: 'Lotes incompletos', priority: 'Alta', hint: 'Falta el comprador, el contrato o sus pagos.' },
  confirm: { label: 'Por confirmar', priority: 'Media', hint: 'Entran como vienen; falta confirmar el dato.' },
  complete: { label: 'Por completar', priority: 'Baja', hint: 'Falta un dato; la fila entra sin él.' },
};

// What to do in the file, where the wizard's own text sends the person to one of its steps
const IN_THE_FILE = {
  stateEmpty: 'Escribe el estado de la unidad: disponible, apartada o vendida.',
  valueWithoutRule: 'Escribe en esa celda uno de los valores que usa el resto de la columna, o dile a quien importa el archivo qué significa esa palabra.',
  importerError: 'Corrige en tu archivo lo que dice cada fila.',
};
// Problems whose detail repeats what the cell says: the row and the column are enough to find it
const ECHOES = new Set(['textInNumber']);
const MAX_KEYS = 20000;

const keyOf = (kind, { unit, row, column }) => crypto.createHash('sha1').update(`${kind}|${unit || `fila ${row}`}|${column || ''}`).digest('hex').slice(0, 12);

/**
 * The list of a normalized file.
 * @param {object} normalized - what normalizeFile returns
 * @param {{ row, unit, detail }[]} refused - the rows the importer refuses in its dry run
 * @returns {{ levels, groups, points, fixedAlone, keys }} `groups` in the order they are shown, numbered («2.1»)
 */
export const todoOf = (normalized, refused = []) => {
  const found = new Map(normalized.problemRows);
  if (refused.length) found.set('importerError', refused.map(({ row, unit, detail }) => ({ row, unit, column: '', detail })));
  const texts = {
    ...PROBLEM_TEXTS,
    importerError: { level: 'reject', title: 'Filas que Operix rechaza', what: 'El importador no puede guardar estas filas como vienen. Las demás sí entran.' },
  };
  const levels = PROBLEM_LEVELS.map((level) => ({
    level,
    ...TODO_LEVELS[level],
    groups: [...found.entries()].filter(([kind]) => texts[kind]?.level === level).map(([kind, list]) => {
      const rows = [...list].sort((a, b) => a.row - b.row).map((entry) => ({ ...entry, detail: ECHOES.has(kind) ? '' : entry.detail || '' }));
      const columns = new Set(rows.map((entry) => entry.column || ''));
      return {
        kind, level, title: texts[kind].title, what: texts[kind].what, todo: IN_THE_FILE[kind] || texts[kind].todo, count: rows.length, rows,
        // One column for every row: it goes with the title instead of in each row
        column: columns.size === 1 ? [...columns][0] : '',
        hasDetail: rows.some((entry) => entry.detail),
      };
    }).sort((a, b) => b.count - a.count),
  })).filter((level) => level.groups.length > 0);
  levels.forEach((level, i) => {
    level.number = String(i + 1);
    level.count = level.groups.reduce((sum, group) => sum + group.count, 0);
    level.groups.forEach((group, j) => { group.number = `${i + 1}.${j + 1}`; });
  });
  const groups = levels.flatMap((level) => level.groups);
  return {
    levels,
    groups,
    points: groups.reduce((sum, group) => sum + group.count, 0),
    // What the wizard corrects by itself: only counted
    fixedAlone: (normalized.values?.cleaning || []).reduce((sum, item) => sum + (item.count || 0), 0),
    keys: [...new Set(groups.flatMap((group) => group.rows.map((entry) => keyOf(group.kind, entry))))],
  };
};

/**
 * Remembers the list given for a file and compares it with the one before: how many of its points are
 * gone and how many are new. The same file again is compared with the list before it, so asking twice
 * does not hide the progress. null when the project has no earlier list (or the list is too long to keep).
 */
export const compareTodo = async ({ tenantId, companyId }, { buffer, file, keys }) => {
  if (keys.length > MAX_KEYS) return null;
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const state = await ImportState.findOne({ companyId }).select('+todo').lean();
  const { last = null, previous = null } = state?.todo || {};
  const base = last && last.hash !== hash ? last : previous;
  await ImportState.updateOne(
    { companyId },
    { $set: { todo: { last: { hash, file, at: new Date(), keys }, previous: base } }, $setOnInsert: { tenantId, companyId } },
    { upsert: true },
  );
  if (!base) return null;
  const before = new Set(base.keys);
  const now = new Set(keys);
  return {
    file: base.file,
    at: base.at,
    fixed: base.keys.filter((key) => !now.has(key)).length,
    added: keys.filter((key) => !before.has(key)).length,
  };
};

/** The list as a spreadsheet: a summary and one row per point, to filter and to mark as done. */
export const todoWorkbook = ({ levels, groups, points, fixedAlone }, { project, file, sheet, date, compared }) => {
  const summary = XLSX.utils.aoa_to_sheet([
    ['Datos por completar en la matriz'],
    [[project, file && `archivo «${file}»`, sheet && `hoja «${sheet}»`, date].filter(Boolean).join(' · ')],
    [],
    ['Puntos pendientes', points],
    ...(compared ? [['Corregidos desde la revisión anterior', compared.fixed], ['Nuevos', compared.added]] : []),
    ...(fixedAlone === undefined ? [] : [['Detalles de formato que Operix corrige solo', fixedAlone]]),
    [],
    ['N.º', 'Prioridad', 'Nivel', 'Problema', 'Filas', 'Qué pasa', 'Qué hacer'],
    ...levels.flatMap((level) => level.groups.map((group) => [group.number, level.priority, level.label, group.title, group.count, group.what, group.todo])),
  ]);
  summary['!cols'] = [{ wch: 38 }, { wch: 10 }, { wch: 20 }, { wch: 44 }, { wch: 8 }, { wch: 90 }, { wch: 90 }];
  const list = XLSX.utils.aoa_to_sheet([
    ['N.º', 'Prioridad', 'Nivel', 'Problema', 'Fila en tu archivo', 'Unidad', 'Columna en tu archivo', 'Qué se ve', 'Qué hacer', 'Corregido (marca con X)'],
    ...groups.flatMap((group) => group.rows.map((entry) => [
      group.number, TODO_LEVELS[group.level].priority, TODO_LEVELS[group.level].label, group.title, entry.row || '', entry.unit || '', entry.column || '', entry.detail || '', group.todo, '',
    ])),
  ]);
  list['!cols'] = [{ wch: 6 }, { wch: 10 }, { wch: 20 }, { wch: 40 }, { wch: 10 }, { wch: 30 }, { wch: 30 }, { wch: 60 }, { wch: 80 }, { wch: 12 }];
  list['!autofilter'] = { ref: `A1:J${Math.max(1, points) + 1}` };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, summary, 'Resumen');
  XLSX.utils.book_append_sheet(workbook, list, 'Datos por completar');
  return workbook;
};
