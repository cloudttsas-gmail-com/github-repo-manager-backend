import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { actorOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { portfolioFieldCatalog } from '../data/portfolioFields.js';
import { inspectWorkbook } from '../services/importInspect.service.js';
import {
  currentProfile, matchProfile, parseProfile, profileView, saveProfile,
} from '../services/importProfile.service.js';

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
