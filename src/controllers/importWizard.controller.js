import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { actorOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { portfolioFieldCatalog } from '../data/portfolioFields.js';
import XLSX from 'xlsx';
import { inspectWorkbook } from '../services/importInspect.service.js';
import { normalizeFile, normalizedWorkbook } from '../services/importNormalize.service.js';
import { importPreparedWorkbook } from './import.controller.js';
import { answerOnce, runAlone } from '../utils/idempotency.js';
import {
  currentProfile, matchProfile, missingFields, parseProfile, profileView, saveProfile, valuesOf,
} from '../services/importProfile.service.js';
import { diffImport, diffView, syncModeOf } from '../services/importSyncDiff.service.js';
import { applySync, parseSelection, saveBaseline, syncStatus } from '../services/importSync.service.js';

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
    const match = profile && result.sheet === profile.sheet?.name ? matchProfile(profile, result.columns, result.suggestion.repeated) : null;
    res.json({
      success: true,
      file: { name: req.file.originalname, size: req.file.size },
      ...result,
      profile: profile ? {
        version: profile.version, savedAt: profile.createdAt, savedBy: profile.savedBy?.name || '', sheet: profile.sheet,
        values: valuesOf(profile), dates: { order: profile.dates?.order || 'dmy' },
        ...(match || { matches: false, missing: [], added: [], extended: [], mapping: null }),
      } : null,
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

// «Fila 12: …» → { row: 12, detail: '…' }
const rowMessage = (text) => {
  const match = String(text).match(/^Fila (\d+):\s*(.*)$/s);
  return match ? { row: Number(match[1]), detail: match[2] } : { row: 0, detail: String(text) };
};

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
    const { catalog, profile, normalized } = await normalizedOf(req);
    if (req.query.only === 'values') return res.json({ success: true, values: normalized.values });
    const { workbook, rowNumbers } = normalizedWorkbook(normalized);
    const unitOf = new Map(normalized.rows.map(({ row, unit }) => [row, unit]));
    let check = { ok: true, summary: null, errors: [], warnings: [] };
    if (normalized.rows.length > 0) {
      const { status, body } = await importPreparedWorkbook(req, { workbook, rowNumbers, fileName: req.file.originalname, dryRun: true });
      if (status !== 200) throw new AppError(body.message || 'No se pudo validar el archivo', status);
      check = { ok: body.errors.length === 0, summary: body.summary, errors: body.errors.slice(0, MAX_MESSAGES), warnings: body.warnings.slice(0, MAX_MESSAGES) };
      if (body.errors.length) {
        const rows = body.errors.map(rowMessage);
        normalized.problems.unshift({
          kind: 'importerError', level: 'reject', title: 'Filas que Operix rechaza',
          what: 'El importador no puede guardar estas filas como vienen. Las demás sí entran.',
          todo: 'Corrige lo que dice cada fila en tu archivo y vuelve a subirlo.',
          count: rows.length,
          rows: rows.slice(0, 200).map(({ row, detail }) => ({ row, unit: unitOf.get(row) || '', column: '', detail })),
        });
      }
    }
    const { values, result, cuadre, problems, preview } = normalized;
    // A project that already has data: what changed since its last import, instead of everything again
    const sync = diffView(await diffOf(req, { catalog, normalized }), { titles: titlesOf(profile, normalized) });
    return res.json({ success: true, values, result, cuadre, problems, preview, import: check, sync });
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
    const { profile, normalized } = await normalizedOf(req);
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
          details: { file: fileName, wizard: true, sheet: profile.sheet.name, rowsRead: rows.read, rowsLeftOut: rows.leftOut, rowsProcessed, clientsCreated, lotsCreated, contractsCreated },
        });
      }
      return { status: answer.status, body: { ...answer.body, rows } };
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

/** POST /api/import/prepared/download: the normalized file, in the Operix template, named by project, use and day. */
export const downloadPrepared = async (req, res, next) => {
  try {
    const { normalized } = await normalizedOf(req);
    const { workbook } = normalizedWorkbook(normalized);
    const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId }).select('name').lean();
    const project = String(company?.name || 'PROYECTO').normalize('NFD').replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\s+/g, '-').toUpperCase().slice(0, 40) || 'PROYECTO';
    const today = new Date(Date.now() - 5 * 3600 * 1000);
    const name = `${project}-NORMALIZADO-${today.getUTCDate()}${MONTHS[today.getUTCMonth()]}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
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
    const { catalog, normalized } = await normalizedOf(req);
    const { companyId } = req.user;
    const run = () => applySync({ req, normalized, propertyType: catalog.propertyType, selection, fileName: req.file.originalname });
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
    const { catalog, profile, normalized } = await normalizedOf(req);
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
