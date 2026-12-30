import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { actorOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { portfolioFieldCatalog } from '../data/portfolioFields.js';
import XLSX from 'xlsx';
import { findSheetName, inspectWorkbook } from '../services/importInspect.service.js';
import { normalizeFile, normalizedWorkbook, previewOf } from '../services/importNormalize.service.js';
import { importPreparedWorkbook } from './import.controller.js';
import { answerOnce, runAlone } from '../utils/idempotency.js';
import {
  currentProfile, matchProfile, missingFields, parseProfile, profileView, saveProfile, valueNotesOf, valuesOf,
} from '../services/importProfile.service.js';
import { diffImport, diffView, syncModeOf } from '../services/importSyncDiff.service.js';
import { applySync, parseSelection, saveBaseline, syncStatus } from '../services/importSync.service.js';
import {
  ANONYMIZE_OPTIONS, anonymizeNormalized, anonymizeStatus, parseChoices, projectKey, rememberProjectData,
} from '../services/importAnonymize.service.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { compareTodo, todoOf, todoWorkbook } from '../services/importTodo.service.js';
import { matchRowsFile } from '../services/importReviewFile.service.js';
import { renderTodoPdf } from '../utils/importTodoPdf.js';
import { clientFormatWorkbook } from '../services/importClientExport.service.js';

/**
 * The import wizard of «Importar datos»: reading a client's own spreadsheet and matching its columns
 * to the Operix template (planes/2026-12-18-normalizacion-en-el-importador.md, step A).
 */

const TEMPLATES = ['portfolio'];

const catalogOf = async (req) => {
  const template = req.query.template || 'portfolio';
  if (!TEMPLATES.includes(template)) throw new AppError('Esa plantilla no existe', 400);
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId }).select('propertyType').lean();
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return portfolioFieldCatalog(company.propertyType);
};

// `hints` only serve the suggestions: the app does not need them
const fieldView = (field) => Object.fromEntries(Object.entries(field).filter(([key]) => key !== 'hints'));

/** GET /api/import/fields: the columns of the template, explained. */
export const getImportFields = async (req, res, next) => {
  try {
    const catalog = await catalogOf(req);
    res.json({ success: true, ...catalog, fields: catalog.fields.map(fieldView) });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/import/inspect: the sheets, titles and columns of a file, with a suggested match and, when
 * the project has a saved profile, where its columns are in this file. Nothing is saved.
 */
export const inspectImportFile = async (req, res, next) => {
  try {
    if (!req.file) throw new AppError('No se subió ningún archivo', 400);
    const catalog = await catalogOf(req);
    const profile = await currentProfile(req.user, catalog.template);
    const chosen = (name) => name !== undefined && name !== '';
    // Without a choice, the saved profile says where to look, if this file still has that sheet
    let result;
    if (!chosen(req.query.sheet) && profile?.sheet?.name) {
      try {
        result = inspectWorkbook(req.file.buffer, { catalog, sheet: profile.sheet.name, headerRow: req.query.headerRow ?? profile.sheet.headerRow });
      } catch (error) {
        if (!(error instanceof AppError) || error.message !== 'Esa hoja no está en el archivo.') throw error;
      }
    }
    result ||= inspectWorkbook(req.file.buffer, {
      catalog, sheet: chosen(req.query.sheet) ? String(req.query.sheet) : undefined, headerRow: req.query.headerRow,
    });
    const reviewRows = matchRowsFile(result, catalog);
    const match = profile?.sheet?.name && result.sheet === findSheetName(result.sheets.map(({ name }) => name), profile.sheet.name) ? matchProfile(profile, result.columns, result.suggestion.repeated) : null;
    res.json({
      success: true,
      file: { name: req.file.originalname, size: req.file.size },
      ...result,
      // The rows downloaded from «Revisión de datos» are read as the template, whatever the project's profile says
      profile: reviewRows || (profile ? {
        version: profile.version, savedAt: profile.createdAt, savedBy: profile.savedBy?.name || '', sheet: profile.sheet,
        values: valuesOf(profile), valueNotes: valueNotesOf(profile), dates: { order: profile.dates?.order || 'dmy' },
        ...(match || { matches: false, missing: [], added: [], extended: [], mapping: null }),
      } : null),
    });
  } catch (error) {
    next(error);
  }
};

/** GET /api/import/profile: the saved profile of the active project, or null. */
export const getImportProfile = async (req, res, next) => {
  try {
    const catalog = await catalogOf(req);
    res.json({ success: true, profile: profileView(await currentProfile(req.user, catalog.template), catalog) });
  } catch (error) {
    next(error);
  }
};

/** PUT /api/import/profile: saves the profile as a new version. */
export const saveImportProfile = async (req, res, next) => {
  try {
    const catalog = await catalogOf({ ...req, query: { template: req.body?.template } });
    const profile = await saveProfile(req.user, parseProfile(req.body, catalog), actorOf(req));
    await logAudit(req, {
      action: 'IMPORT_PROFILE_SAVE',
      module: 'IMPORT',
      targetId: req.user.companyId,
      details: {
        version: profile.version, sheet: profile.sheet?.name, fields: Object.keys(profile.fields || {}).length, paymentGroups: Object.keys(profile.repeated || {}),
      },
    });
    res.json({ success: true, profile: profileView(profile, catalog) });
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------- step B: values, review and upload

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const MAX_MESSAGES = 300;

/** The file and the profile a request of step B brings, normalized: nothing is read from the saved profile */
const normalizedOf = async (req) => {
  if (!req.file) throw new AppError('No se subió ningún archivo', 400);
  let body;
  try {
    body = JSON.parse(req.body?.profile || '');
  } catch {
    throw new AppError('Falta cómo leer el archivo. Vuelve al paso Columnas.', 400);
  }
  const catalog = await catalogOf({ ...req, query: { template: body?.template } });
  const profile = parseProfile(body, catalog);
  const missing = missingFields(profile, catalog).filter((key) => catalog.fields.find((f) => f.key === key).requirement === 'required');
  if (missing.length) {
    const names = missing.map((key) => catalog.fields.find((f) => f.key === key).header.trim()).join(', ');
    throw new AppError(`Falta emparejar ${names}. Vuelve al paso Columnas.`, 400);
  }
  return { catalog, profile, normalized: normalizeFile(req.file.buffer, { catalog, profile }) };
};

const LEAK_MESSAGE = 'La copia anonimizada todavía trae datos reales. No se entregó ni se subió nada.';
const TEST_PROJECT = 'Este proyecto es de pruebas: solo recibe datos anonimizados. Para cargar los datos reales usa un proyecto vacío.';

const anonymizedCopy = async (req, { catalog, normalized }, choices) => (
  anonymizeNormalized(normalized, { catalog, key: await projectKey(req.user), choices })
);

/**
 * The rows a request of the wizard works with: the ones of the file or, when anonymized data goes into
 * the project (`?data=anonymized`, or a project that only holds anonymized data), their anonymized
 * copy (step D). Everything after it — the importer, the comparison, the photo — sees only those rows.
 * `strict` refuses a copy that still carries real data; the review reports it instead.
 */
const sourceOf = async (req, { strict = true } = {}) => {
  const base = await normalizedOf(req);
  const { mode } = await syncModeOf(req.user);
  const status = await anonymizeStatus(req.user, mode);
  const asked = ['real', 'anonymized'].includes(req.query.data) ? req.query.data : null;
  if (asked === 'real' && status.locked) throw new AppError(TEST_PROJECT, 409);
  const data = status.locked ? 'anonymized' : asked || 'real';
  if (data === 'real') return { ...base, data, status };
  if (!status.canUploadAnonymized) throw new AppError(status.reason, 409);
  const choices = status.locked ? status.choices : parseChoices(req.body?.anonymize);
  const copy = await anonymizedCopy(req, base, choices);
  if (strict && !copy.verification.ok) throw new AppError(LEAK_MESSAGE, 422, { verification: copy.verification });
  const normalized = { ...base.normalized, rows: copy.rows, preview: previewOf(base.normalized.preview.headers, copy.rows) };
  return { ...base, normalized, data, status, choices, copy };
};

/** What the app needs to say about a copy: how much was replaced, what stays real and whether real data is left */
const copyView = (copy) => ({ counts: copy.counts, people: copy.people, kept: copy.kept, verification: copy.verification });

// «Fila 12: …» → { row: 12, detail: '…' }
const rowMessage = (text) => {
  const match = String(text).match(/^Fila (\d+):\s*(.*)$/s);
  return match ? { row: Number(match[1]), detail: match[2] } : { row: 0, detail: String(text) };
};

/** What the importer of always says of the normalized rows, without saving anything, and the rows it refuses */
const importerCheck = async (req, normalized) => {
  if (normalized.rows.length === 0) return { check: { ok: true, summary: null, errors: [], warnings: [] }, refused: [] };
  const { workbook, rowNumbers } = normalizedWorkbook(normalized);
  const unitOf = new Map(normalized.rows.map(({ row, unit }) => [row, unit]));
  const { status, body } = await importPreparedWorkbook(req, { workbook, rowNumbers, fileName: req.file.originalname, dryRun: true });
  if (status !== 200) throw new AppError(body.message || 'No se pudo validar el archivo', status);
  return {
    check: { ok: body.errors.length === 0, summary: body.summary, errors: body.errors.slice(0, MAX_MESSAGES), warnings: body.warnings.slice(0, MAX_MESSAGES) },
    refused: body.errors.map(rowMessage).map(({ row, detail }) => ({ row, unit: unitOf.get(row) || '', detail })),
  };
};

/** «ALICANTE-PRUEBA-18dic.xlsx»: every file the wizard gives is named by its project, its use and the day */
export const fileNameOf = async (req, use, extension = 'xlsx') => {
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId }).select('name').lean();
  const project = String(company?.name || 'PROYECTO').normalize('NFD').replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\s+/g, '-').toUpperCase().slice(0, 40) || 'PROYECTO';
  const today = new Date(Date.now() - 5 * 3600 * 1000);
  return { project: company?.name || 'Proyecto', name: `${project}-${use}-${today.getUTCDate()}${MONTHS[today.getUTCMonth()]}.${extension}` };
};
// «18 dic 2026», in Bogotá
export const longDay = (date) => {
  const day = new Date(new Date(date).getTime() - 5 * 3600 * 1000);
  return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
};
export const sendFile = (res, name, type, buffer) => {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.send(buffer);
};
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const diffOf = (req, { catalog, normalized }) => diffImport({
  tenantId: req.user.tenantId, companyId: req.user.companyId, propertyType: catalog.propertyType, normalized,
});

// Field of the template → the title of its column in the client's file
// The title in the client's file of each datum the comparison names: a field by its key, a payment as «pay:normal:3»
const PAYMENT_SLOTS = { quotas: 'normal', initialQuotas: 'inicial' };
const titlesOf = (profile, normalized) => {
  const titles = Object.fromEntries(Object.entries(profile.fields || {}).map(([key, ref]) => [key, ref?.header || '']));
  Object.entries(normalized?.paymentTitles || {}).forEach(([slot, title]) => {
    const [block, number] = slot.split(':');
    if (PAYMENT_SLOTS[block]) titles[`pay:${PAYMENT_SLOTS[block]}:${number}`] = title;
  });
  return titles;
};

/**
 * POST /api/import/prepare: the file as it would be imported — its values translated, what could not be
 * read, the totals of the file against the result and what the importer itself says of it. Writes nothing.
 * `?only=values` answers the step «Valores» alone. `sync` says whether the project is imported for the
 * first time (`first`), compared with its last import (`sync`, with every difference) or has data
 * from before Operix kept photos (`baseline`).
 */
export const prepareImport = async (req, res, next) => {
  try {
    if (req.query.only === 'values') return res.json({ success: true, values: (await normalizedOf(req)).normalized.values });
    const { catalog, profile, normalized, data, status, copy } = await sourceOf(req, { strict: false });
    const { check, refused } = await importerCheck(req, normalized);
    if (refused.length) {
      normalized.problems.unshift({
        kind: 'importerError', level: 'reject', title: 'Filas que Operix rechaza',
        what: 'El importador no puede guardar estas filas como vienen. Las demás sí entran.',
        todo: 'Corrige lo que dice cada fila en tu archivo y vuelve a subirlo.',
        count: refused.length,
        rows: refused.slice(0, 200).map(({ row, unit, detail }) => ({ row, unit, column: '', detail })),
      });
    }
    const { values, result, cuadre, problems, preview } = normalized;
    // A project that already has data: what changed since its last import, instead of everything again
    const sync = diffView(await diffOf(req, { catalog, normalized }), { titles: titlesOf(profile, normalized) });
    // What the project holds and whether this review was made with the anonymized copy of the file
    const anonymize = {
      project: status.data, canUploadAnonymized: status.canUploadAnonymized, reason: status.reason, locked: status.locked,
      applied: data === 'anonymized', ...(copy ? copyView(copy) : {}),
    };
    return res.json({ success: true, values, result, cuadre, problems, preview, import: check, sync, anonymize });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /api/import/prepared: normalizes the client's file and imports it with the importer of always.
 * A repeated request gets the first answer and two imports never run at once in a project.
 */
export const importPrepared = async (req, res, next) => {
  try {
    const { profile, normalized, data, choices, copy } = await sourceOf(req);
    if (normalized.rows.length === 0) throw new AppError('Ninguna fila del archivo se puede importar. Revisa el paso Revisión.', 400);
    const { workbook, rowNumbers } = normalizedWorkbook(normalized);
    const fileName = req.file.originalname;
    const rows = { read: normalized.result.rowsRead, sent: normalized.rows.length, leftOut: normalized.result.leftOut.length };
    const importFile = async () => {
      // Importing everything again would rewrite what was corrected and paid in Operix: a project with data is synchronized.
      // Checked here, so the same request sent twice still gets the answer of its import
      const { mode } = await syncModeOf(req.user);
      if (mode !== 'first') throw new AppError('Este proyecto ya tiene datos en Operix. Vuelve al paso Revisión para sincronizar solo lo que cambió.', 409);
      const answer = await importPreparedWorkbook(req, { workbook, rowNumbers, fileName, pauseNotices: req.query.pauseNotices !== 'false' });
      if (answer.body.success) {
        const { clientsCreated, lotsCreated, contractsCreated, rowsProcessed } = answer.body.summary || {};
        await logAudit(req, {
          action: 'IMPORT_PORTFOLIO',
          module: 'IMPORT',
          targetId: req.user.companyId,
          details: { file: fileName, wizard: true, data, sheet: profile.sheet.name, rowsRead: rows.read, rowsLeftOut: rows.leftOut, rowsProcessed, clientsCreated, lotsCreated, contractsCreated },
        });
        // From here on the project is of real data or of tests, and stays so while it has sales
        await rememberProjectData(req.user, { data, choices });
      }
      return { status: answer.status, body: { ...answer.body, rows, data, ...(copy ? { anonymized: copyView(copy) } : {}) } };
    };
    const { companyId } = req.user;
    const { status, body } = await answerOnce(`import:${companyId}`, req.query.requestId, () => (
      runAlone(`import-running:${companyId}`, importFile, { message: 'Ya se está importando un archivo en este proyecto. Espera a que termine.' })
    ));
    res.status(status).json(body);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/import/prepared/download: the file in the Operix template, named by project, use and day.
 * `?data=anonymized` gives its anonymized copy (`…-PRUEBA-…`), only once no real datum is found in it;
 * without it, the normalized file with the real data, which is an export of personal data.
 */
export const downloadPrepared = async (req, res, next) => {
  try {
    const anonymized = req.query.data === 'anonymized';
    const base = await normalizedOf(req);
    let { normalized } = base;
    let copy = null;
    if (anonymized) {
      const choices = parseChoices(req.body?.anonymize);
      copy = await anonymizedCopy(req, base, choices);
      if (!copy.verification.ok) throw new AppError(LEAK_MESSAGE, 422, { verification: copy.verification });
      normalized = { ...normalized, rows: copy.rows };
      // The choices are remembered for the next copy; a project of tests keeps the ones its data was made with
      const { mode } = await syncModeOf(req.user);
      if (!(await anonymizeStatus(req.user, mode)).locked) await rememberProjectData(req.user, { choices });
    }
    if ((!anonymized || copy.kept.length) && !hasPermission(req.user.role, PERMISSIONS.CLIENTES_EXPORT, req.user.businessType)) {
      throw new AppError(anonymized
        ? `Esta copia conserva datos reales (${copy.kept.join(', ').toLowerCase()}): descargarla necesita el permiso de exportar clientes.`
        : 'Descargar el archivo con datos reales necesita el permiso de exportar clientes. Puedes descargar la copia anonimizada.', 403);
    }
    const { workbook } = normalizedWorkbook(normalized);
    const { name } = await fileNameOf(req, anonymized ? 'PRUEBA' : 'NORMALIZADO');
    await logAudit(req, {
      action: 'IMPORT_FILE_DOWNLOAD',
      module: 'IMPORT',
      targetId: req.user.companyId,
      details: {
        source: req.file.originalname, file: name, data: anonymized ? 'anonymized' : 'real', rows: normalized.rows.length,
        ...(copy ? { keptReal: copy.kept, searched: copy.verification.checked } : {}),
      },
    });
    sendFile(res, name, XLSX_TYPE, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------- step E: what the client gets back

/**
 * POST /api/import/prepared/todo: «Datos por completar», what to correct in the client's own file, as a
 * PDF to hand over (`?format=xlsx` for a spreadsheet). It has rows, units, columns, amounts and dates,
 * never a buyer's name or ID. Each list is remembered to tell the next one how much was corrected.
 */
export const downloadTodo = async (req, res, next) => {
  try {
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'pdf';
    const { normalized } = await normalizedOf(req);
    const { refused } = await importerCheck(req, normalized);
    const todo = todoOf(normalized, refused);
    const file = req.file.originalname;
    const { project, name } = await fileNameOf(req, 'DATOS-POR-COMPLETAR', format);
    const compared = await compareTodo(req.user, { buffer: req.file.buffer, file, keys: todo.keys });
    const about = {
      project, file, sheet: normalized.sheet.name, date: longDay(new Date()), compared: compared && { ...compared, date: longDay(compared.at) },
    };
    await logAudit(req, {
      action: 'IMPORT_FILE_DOWNLOAD', module: 'IMPORT', targetId: req.user.companyId, details: { source: file, file: name, data: 'todo', points: todo.points },
    });
    if (format === 'xlsx') return sendFile(res, name, XLSX_TYPE, XLSX.write(todoWorkbook(todo, about), { type: 'buffer', bookType: 'xlsx' }));
    return sendFile(res, name, 'application/pdf', await renderTodoPdf(todo, about));
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /api/import/export/client: the portfolio of Operix in the client's own spreadsheet — its sheet,
 * its titles and its columns — read with the file and the profile of the request. An export of personal
 * data: it needs the export permission and is written to the audit log.
 */
export const exportClientFormat = async (req, res, next) => {
  try {
    if (!hasPermission(req.user.role, PERMISSIONS.CLIENTES_EXPORT, req.user.businessType)) {
      throw new AppError('Descargar la cartera necesita el permiso de exportar clientes.', 403);
    }
    const source = await normalizedOf(req);
    const { workbook, units, sales, leftOut } = await clientFormatWorkbook(req.user, source);
    if (units === 0) throw new AppError('Este proyecto todavía no tiene unidades en Operix.', 409);
    const { name } = await fileNameOf(req, 'OPERIX-EN-TU-FORMATO');
    await logAudit(req, {
      action: 'IMPORT_FILE_DOWNLOAD',
      module: 'IMPORT',
      targetId: req.user.companyId,
      details: { source: req.file.originalname, file: name, data: 'export', units, sales, paymentsLeftOut: leftOut.payments, fieldsLeftOut: leftOut.fields.map((item) => item.field) },
    });
    sendFile(res, name, XLSX_TYPE, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------- step D: the anonymized copy

/** GET /api/import/anonymize: what can be chosen, the choices of the last copy and what this project takes. */
export const getAnonymizeOptions = async (req, res, next) => {
  try {
    const { mode } = await syncModeOf(req.user);
    const { data, canUploadAnonymized, reason, locked, choices } = await anonymizeStatus(req.user, mode);
    res.json({
      success: true,
      options: ANONYMIZE_OPTIONS,
      choices,
      project: { data, canUploadAnonymized, reason, locked },
      canDownloadReal: hasPermission(req.user.role, PERMISSIONS.CLIENTES_EXPORT, req.user.businessType),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/import/anonymize/preview: how the copy of this file would be with these choices — a few
 * rows before and after, how much is replaced and whether any real datum is left. Saves nothing.
 */
export const previewAnonymized = async (req, res, next) => {
  try {
    const base = await normalizedOf(req);
    const copy = await anonymizedCopy(req, base, parseChoices(req.body?.anonymize));
    res.json({ success: true, rows: copy.rows.length, sample: copy.sample, ...copyView(copy) });
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------- step C: synchronizing a project that already has data

/** GET /api/import/sync: where the project stands, with its last import and its last synchronization. */
export const getSyncStatus = async (req, res, next) => {
  try {
    res.json({ success: true, ...(await syncStatus(req.user)) });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/import/sync: applies the chosen differences of the file (`selection`, see parseSelection).
 * Like an import: a repeated request gets the first answer and nothing else imports meanwhile.
 */
export const syncPrepared = async (req, res, next) => {
  try {
    const selection = parseSelection(req.body?.selection);
    const { catalog, normalized, data } = await sourceOf(req);
    const { companyId } = req.user;
    const run = () => applySync({ req, normalized, propertyType: catalog.propertyType, selection, fileName: req.file.originalname, data });
    const { status, body } = await answerOnce(`import:${companyId}`, req.query.requestId, () => (
      runAlone(`import-running:${companyId}`, run, { message: 'Ya se está importando un archivo en este proyecto. Espera a que termine.' })
    ));
    res.status(status).json(body);
  } catch (error) {
    next(error);
  }
};

/** POST /api/import/sync/baseline: keeps the file as the base of a project imported before Operix kept photos. Changes nothing else. */
export const saveSyncBaseline = async (req, res, next) => {
  try {
    const { catalog, normalized } = await normalizedOf(req);
    if (normalized.rows.length === 0) throw new AppError('Ninguna fila del archivo se puede leer. Revisa el paso Revisión.', 400);
    const { companyId } = req.user;
    const units = await runAlone(
      `import-running:${companyId}`,
      () => saveBaseline({ req, normalized, propertyType: catalog.propertyType, fileName: req.file.originalname }),
      { message: 'Ya se está importando un archivo en este proyecto. Espera a que termine.' },
    );
    res.json({ success: true, message: 'Línea base guardada: no se cambió nada en Operix', units });
  } catch (error) {
    next(error);
  }
};

/** POST /api/import/sync/behind: «Lo que le falta a tu Excel», what Operix has and the file does not, as a spreadsheet. */
export const downloadBehind = async (req, res, next) => {
  try {
    const { catalog, profile, normalized } = await sourceOf(req);
    const diff = await diffOf(req, { catalog, normalized });
    if (diff.mode !== 'sync') throw new AppError('Este proyecto todavía no tiene una importación con la cual comparar.', 409);
    const titles = titlesOf(profile, normalized);
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Unidad', 'Fila en tu archivo', 'Dato', 'Columna en tu archivo', 'En tu archivo', 'En Operix'],
      ...diff.behind.map((item) => [item.unit, item.row, item.label, titles[item.key] || '', item.matrix, item.operix]),
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Falta en tu Excel');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="lo-que-le-falta-a-tu-excel.xlsx"');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) {
    next(error);
  }
};
