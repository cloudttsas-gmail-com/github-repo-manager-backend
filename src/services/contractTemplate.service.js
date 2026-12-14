import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import ContractTemplate from '../models/ContractTemplate.js';
import ContractTemplateVersion from '../models/ContractTemplateVersion.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { CONTRACT_MODELS } from '../data/contractModels/marbella.js';
import { checkTemplateFields, DEFAULT_SETTINGS } from './contractDocs/compose.js';

/**
 * Contract templates of a project (Configuración › Contratos): created from a model (Marbella or
 * blank) or as a copy, edited as a draft, published as numbered versions.
 */

const MAX_CLAUSES = 80;
const MAX_PARAGRAPHS = 20;
const text = (value, max, label) => {
  const out = typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
  if (out.length > max) throw new AppError(`${label} admite hasta ${max.toLocaleString('es-CO')} caracteres.`, 400);
  return out;
};
const clauseId = () => randomUUID().slice(0, 8);

/** Cleans what the editor sends: only known keys, texts within limits, an id for each clause. */
export const sanitizeContent = (input = {}) => {
  if (!input || typeof input !== 'object') throw new AppError('La plantilla no tiene el formato esperado.', 400);
  const clauses = Array.isArray(input.clauses) ? input.clauses : [];
  if (clauses.length > MAX_CLAUSES) throw new AppError(`Una plantilla admite hasta ${MAX_CLAUSES} cláusulas.`, 400);
  const seen = new Set();
  const content = {
    title: text(input.title, 200, 'El título').trim(),
    preamble: text(input.preamble, 20000, 'El encabezado'),
    clausesHeading: text(input.clausesHeading ?? 'CLÁUSULAS:', 100, 'El título de las cláusulas').trim(),
    clauses: clauses.map((c, i) => {
      if (!c || typeof c !== 'object') throw new AppError(`La cláusula ${i + 1} no tiene el formato esperado.`, 400);
      let id = typeof c.id === 'string' && /^[\w-]{1,40}$/.test(c.id) ? c.id : clauseId();
      if (seen.has(id)) id = clauseId();
      seen.add(id);
      const paragraphs = Array.isArray(c.paragraphs) ? c.paragraphs : [];
      if (paragraphs.length > MAX_PARAGRAPHS) throw new AppError(`La cláusula ${i + 1} tiene más de ${MAX_PARAGRAPHS} parágrafos.`, 400);
      return {
        id,
        title: text(c.title, 200, `El título de la cláusula ${i + 1}`).trim(),
        body: text(c.body, 30000, `La cláusula ${i + 1}`),
        paragraphs: paragraphs.map((p, k) => text(p, 20000, `El parágrafo ${k + 1} de la cláusula ${i + 1}`)).filter((p) => p.trim()),
      };
    }),
    closing: text(input.closing, 10000, 'El cierre'),
    afterSignatures: text(input.afterSignatures, 5000, 'El texto después de las firmas'),
    settings: {},
  };
  const s = input.settings || {};
  ['sellerLabel', 'buyerLabel', 'buyerShort', 'signingCity'].forEach((key) => {
    if (typeof s[key] === 'string') content.settings[key] = text(s[key], 120, 'La configuración').trim();
  });
  const variant = s.amortization?.variant;
  const yearTotals = s.amortization?.yearTotals;
  content.settings.amortization = {
    variant: ['simple', 'interest'].includes(variant) ? variant : DEFAULT_SETTINGS.amortization.variant,
    yearTotals: ['year_end', 'running', 'none'].includes(yearTotals) ? yearTotals : DEFAULT_SETTINGS.amortization.yearTotals,
  };
  if (typeof s.showLogo === 'boolean') content.settings.showLogo = s.showLogo;

  if (!content.title) throw new AppError('Escribe el título del contrato.', 400);
  const { unknownFields, misplacedFields } = checkTemplateFields(content);
  if (unknownFields.length) throw new AppError(`Estos campos no existen: ${unknownFields.map((f) => `{{${f}}}`).join(', ')}. Elígelos en «Insertar campo».`, 400);
  if (misplacedFields.length) throw new AppError(`${misplacedFields.map((f) => `{{${f}}}`).join(', ')} es una tabla o lista: ponla sola en su propio párrafo.`, 400);
  return content;
};

const actorName = (req) => req?.user?.fullName || '';

const findTemplate = async ({ id, tenantId, companyId }) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Plantilla no encontrada', 404);
  const template = await ContractTemplate.findOne({ _id: id, tenantId, companyId });
  if (!template) throw new AppError('Plantilla no encontrada', 404);
  return template;
};

export const summaryOf = (t) => ({
  _id: t._id,
  name: t.name,
  model: t.model,
  status: t.status,
  isDefault: t.isDefault,
  version: t.version,
  clauseCount: t.draft?.clauses?.length || 0,
  draftUpdatedAt: t.draftUpdatedAt,
  draftUpdatedByName: t.draftUpdatedByName,
  hasUnpublishedChanges: Boolean(t.draftUpdatedAt && (!t.publishedAt || t.draftUpdatedAt > t.publishedAt)),
  publishedAt: t.publishedAt,
  updatedAt: t.updatedAt,
});

export const listModels = () => CONTRACT_MODELS.map((m) => ({ key: m.key, name: m.name, clauseCount: m.content.clauses.length }));

export const listTemplates = async ({ tenantId, companyId, includeArchived = false }) => {
  const filter = { tenantId, companyId, ...(includeArchived ? {} : { status: 'active' }) };
  const templates = await ContractTemplate.find(filter).sort({ isDefault: -1, updatedAt: -1 }).lean();
  return templates.map(summaryOf);
};

export const getTemplate = async ({ id, tenantId, companyId }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  const current = template.currentVersionId ? await ContractTemplateVersion.findById(template.currentVersionId).lean() : null;
  return { ...summaryOf(template.toObject()), draft: template.draft, published: current ? { version: current.version, publishedAt: current.publishedAt, publishedByName: current.publishedByName, content: current.content } : null };
};

const publishContent = async (template, { note, req }) => {
  const version = template.version + 1;
  const record = await ContractTemplateVersion.create({
    tenantId: template.tenantId,
    companyId: template.companyId,
    templateId: template._id,
    version,
    name: template.name,
    content: template.draft.toObject ? template.draft.toObject() : template.draft,
    note: typeof note === 'string' ? note.trim().slice(0, 300) : undefined,
    publishedBy: req?.user?.userId,
    publishedByName: actorName(req),
  });
  template.version = version;
  template.currentVersionId = record._id;
  template.publishedAt = record.publishedAt;
  return record;
};

/** New template from a model (marbella, blank) or as a copy of another; published as version 1. */
export const createTemplate = async ({ tenantId, companyId, body = {}, req }) => {
  let content;
  let model;
  if (body.copyFrom) {
    const source = await findTemplate({ id: body.copyFrom, tenantId, companyId });
    content = source.draft.toObject();
    model = source.model;
  } else {
    const found = CONTRACT_MODELS.find((m) => m.key === (body.model || 'marbella'));
    if (!found) throw new AppError('Ese modelo de contrato no existe.', 400);
    content = JSON.parse(JSON.stringify(found.content));
    model = found.key;
  }
  const name = text(body.name, 150, 'El nombre').trim()
    || (body.copyFrom ? 'Copia de plantilla' : CONTRACT_MODELS.find((m) => m.key === model)?.name);
  const hasDefault = await ContractTemplate.exists({ tenantId, companyId, status: 'active', isDefault: true });
  const template = new ContractTemplate({
    tenantId,
    companyId,
    name,
    model,
    isDefault: !hasDefault,
    draft: sanitizeContent(content),
    draftUpdatedAt: new Date(),
    draftUpdatedBy: req?.user?.userId,
    draftUpdatedByName: actorName(req),
    createdBy: req?.user?.userId,
  });
  await publishContent(template, { note: 'Versión inicial', req });
  await template.save();
  await logAudit(req, { action: 'CREATE_CONTRACT_TEMPLATE', module: 'CONTRACTS', targetId: template._id, details: { name, model, copyFrom: body.copyFrom } });
  return getTemplate({ id: template._id, tenantId, companyId });
};

/** Saves the draft (name and content). Contracts keep using the published versions. */
export const updateTemplateDraft = async ({ id, tenantId, companyId, body = {}, req }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  if (template.status === 'archived') throw new AppError('La plantilla está archivada.', 409);
  if (body.name !== undefined) {
    const name = text(body.name, 150, 'El nombre').trim();
    if (!name) throw new AppError('Escribe el nombre de la plantilla.', 400);
    template.name = name;
  }
  if (body.draft !== undefined) template.draft = sanitizeContent(body.draft);
  template.draftUpdatedAt = new Date();
  template.draftUpdatedBy = req?.user?.userId;
  template.draftUpdatedByName = actorName(req);
  await template.save();
  return getTemplate({ id, tenantId, companyId });
};

export const publishTemplate = async ({ id, tenantId, companyId, body = {}, req }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  if (template.status === 'archived') throw new AppError('La plantilla está archivada.', 409);
  sanitizeContent(template.draft.toObject());
  const record = await publishContent(template, { note: body.note, req });
  await template.save();
  await logAudit(req, { action: 'PUBLISH_CONTRACT_TEMPLATE', module: 'CONTRACTS', targetId: template._id, details: { version: record.version, note: record.note } });
  return getTemplate({ id, tenantId, companyId });
};

export const listVersions = async ({ id, tenantId, companyId }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  return ContractTemplateVersion.find({ templateId: template._id, tenantId, companyId })
    .select('version name note publishedAt publishedByName').sort({ version: -1 }).lean();
};

/** Brings an earlier version back into the draft (publishing it makes a new version). */
export const restoreVersionToDraft = async ({ id, versionId, tenantId, companyId, req }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  if (!mongoose.isValidObjectId(versionId)) throw new AppError('Versión no encontrada', 404);
  const version = await ContractTemplateVersion.findOne({ _id: versionId, templateId: template._id, tenantId, companyId }).lean();
  if (!version) throw new AppError('Versión no encontrada', 404);
  template.draft = version.content;
  template.draftUpdatedAt = new Date();
  template.draftUpdatedBy = req?.user?.userId;
  template.draftUpdatedByName = actorName(req);
  await template.save();
  return getTemplate({ id, tenantId, companyId });
};

export const setDefaultTemplate = async ({ id, tenantId, companyId, req }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  if (template.status === 'archived') throw new AppError('La plantilla está archivada.', 409);
  await ContractTemplate.updateMany({ tenantId, companyId, _id: { $ne: template._id } }, { $set: { isDefault: false } });
  template.isDefault = true;
  await template.save();
  await logAudit(req, { action: 'SET_DEFAULT_CONTRACT_TEMPLATE', module: 'CONTRACTS', targetId: template._id, details: { name: template.name } });
  return getTemplate({ id, tenantId, companyId });
};

/** Archived templates stop being offered; contracts generated with them keep their version. */
export const archiveTemplate = async ({ id, tenantId, companyId, req }) => {
  const template = await findTemplate({ id, tenantId, companyId });
  template.status = 'archived';
  template.isDefault = false;
  await template.save();
  await logAudit(req, { action: 'ARCHIVE_CONTRACT_TEMPLATE', module: 'CONTRACTS', targetId: template._id, details: { name: template.name } });
  return summaryOf(template.toObject());
};

/** The version a new contract document uses: the given template's, else the project default's. */
export const currentVersionFor = async ({ tenantId, companyId, templateId }) => {
  const filter = templateId
    ? { _id: templateId, tenantId, companyId, status: 'active' }
    : { tenantId, companyId, status: 'active', isDefault: true };
  const template = mongoose.isValidObjectId(templateId) || !templateId ? await ContractTemplate.findOne(filter).lean() : null;
  if (!template?.currentVersionId) return null;
  const version = await ContractTemplateVersion.findById(template.currentVersionId).lean();
  return version ? { template, version } : null;
};

export { findTemplate };
