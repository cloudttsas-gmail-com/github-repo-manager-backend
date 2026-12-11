import {
  listModels,
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplateDraft,
  publishTemplate,
  listVersions,
  restoreVersionToDraft,
  setDefaultTemplate,
  archiveTemplate,
  findTemplate,
} from '../services/contractTemplate.service.js';
import {
  getContractDocument,
  updateContractDocument,
  generateContractFile,
  amortizationFile,
  otrosiFile,
  uploadSignedOtrosi,
  setSignatureStatus,
  sampleContext,
  FORMATS,
} from '../services/contractDocument.service.js';
import { composeContract } from '../services/contractDocs/compose.js';
import { fieldCatalog } from '../services/contractDocs/fields.js';
import { renderDocx } from '../services/contractDocs/renderDocx.js';
import { renderPdf } from '../services/contractDocs/renderPdf.js';
import { sanitizeContent } from '../services/contractTemplate.service.js';
import { fileDisposition } from '../services/statementSummary.service.js';
import ContractTemplateVersion from '../models/ContractTemplateVersion.js';
import AppError from '../utils/AppError.js';

const scope = (req) => ({ tenantId: req.user.tenantId, companyId: req.user.companyId, user: req.user, req });
const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

const sendFile = (res, { buffer, mime, disposition }) => {
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', disposition);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
};

const formatOf = (req, allowed = ['docx', 'pdf']) => {
  const format = String(req.query.format || '').toLowerCase();
  if (!allowed.includes(format)) throw new AppError(`Elige el formato: ${allowed.join(', ')}.`, 400);
  return format;
};

// Templates (Configuración › Contratos)
export const getFields = wrap(async (req, res) => res.json({ success: true, data: { fields: fieldCatalog(), models: listModels() } }));
export const getTemplates = wrap(async (req, res) => res.json({ success: true, data: await listTemplates({ ...scope(req), includeArchived: req.query.archived === 'true' }) }));
export const getOneTemplate = wrap(async (req, res) => res.json({ success: true, data: await getTemplate({ id: req.params.id, ...scope(req) }) }));
export const postTemplate = wrap(async (req, res) => res.status(201).json({ success: true, message: 'Plantilla creada', data: await createTemplate({ ...scope(req), body: req.body }) }));
export const putTemplate = wrap(async (req, res) => res.json({ success: true, message: 'Borrador guardado', data: await updateTemplateDraft({ id: req.params.id, ...scope(req), body: req.body }) }));
export const postPublish = wrap(async (req, res) => res.json({ success: true, message: 'Versión publicada', data: await publishTemplate({ id: req.params.id, ...scope(req), body: req.body }) }));
export const getVersions = wrap(async (req, res) => res.json({ success: true, data: await listVersions({ id: req.params.id, ...scope(req) }) }));
export const postRestore = wrap(async (req, res) => res.json({ success: true, message: 'Versión copiada al borrador', data: await restoreVersionToDraft({ id: req.params.id, versionId: req.body.versionId, ...scope(req) }) }));
export const postDefault = wrap(async (req, res) => res.json({ success: true, message: 'Plantilla por defecto del proyecto', data: await setDefaultTemplate({ id: req.params.id, ...scope(req) }) }));
export const deleteTemplate = wrap(async (req, res) => res.json({ success: true, message: 'Plantilla archivada', data: await archiveTemplate({ id: req.params.id, ...scope(req) }) }));

/**
 * Preview with a synthetic sale and the project's own data: the draft sent in the body (unsaved
 * editor), the saved draft or a published version. JSON blocks, or a Word/PDF file with ?format=.
 */
export const previewTemplate = wrap(async (req, res) => {
  const { tenantId, companyId } = scope(req);
  const template = await findTemplate({ id: req.params.id, tenantId, companyId });
  let content;
  if (req.body?.draft) content = sanitizeContent(req.body.draft);
  else if (req.body?.versionId) content = (await ContractTemplateVersion.findOne({ _id: req.body.versionId, templateId: template._id, tenantId, companyId }).lean())?.content;
  else content = template.draft.toObject();
  if (!content) throw new AppError('Versión no encontrada', 404);
  const ctx = await sampleContext({ tenantId, companyId, settings: content.settings, req });
  const model = composeContract(content, ctx);
  if (!req.query.format) {
    return res.json({ success: true, data: { blocks: model.blocks, clauses: model.clauses, missingFields: model.missingFields, unknownFields: model.unknownFields } });
  }
  const format = formatOf(req);
  const title = `Ejemplo ${template.name}`;
  const buffer = format === 'docx' ? await renderDocx(model, { title }) : await renderPdf(model, { title });
  return sendFile(res, { buffer, mime: FORMATS[format].mime, disposition: fileDisposition('attachment', title, format) });
});

// One contract
export const getDocument = wrap(async (req, res) => res.json({ success: true, data: await getContractDocument({ contractId: req.params.id, ...scope(req), withPreview: req.query.preview === 'true' }) }));
export const putDocument = wrap(async (req, res) => res.json({ success: true, message: 'Datos del contrato guardados', data: await updateContractDocument({ contractId: req.params.id, ...scope(req), body: req.body }) }));
export const downloadDocument = wrap(async (req, res) => {
  const file = await generateContractFile({ contractId: req.params.id, ...scope(req), format: formatOf(req) });
  if (file.missingFields.length) res.setHeader('X-Missing-Fields', String(file.missingFields.length));
  sendFile(res, file);
});
export const getAmortization = wrap(async (req, res) => {
  const format = String(req.query.format || 'json').toLowerCase();
  if (!['json', 'docx', 'pdf', 'xlsx'].includes(format)) throw new AppError('Elige el formato: docx, pdf o xlsx.', 400);
  const file = await amortizationFile({ contractId: req.params.id, ...scope(req), format, query: req.query });
  if (format === 'json') return res.json({ success: true, data: file.json });
  return sendFile(res, file);
});
export const downloadOtrosi = wrap(async (req, res) => sendFile(res, await otrosiFile({ contractId: req.params.id, entryId: req.params.entryId, ...scope(req), format: formatOf(req) })));
export const postSignedOtrosi = wrap(async (req, res) => {
  const contract = await uploadSignedOtrosi({ contractId: req.params.id, entryId: req.params.entryId, ...scope(req), file: req.file });
  res.json({ success: true, message: 'Otrosí firmado guardado', data: { contract } });
});
export const putSignature = wrap(async (req, res) => res.json({ success: true, message: 'Estado de firma actualizado', data: await setSignatureStatus({ contractId: req.params.id, ...scope(req), status: req.body.status }) }));

