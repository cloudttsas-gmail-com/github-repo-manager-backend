import XLSX from 'xlsx';
import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  evaluateProject,
  legalSettingsAnswer,
  legalStageCounts,
  listLegalFollowUp,
  markLegalAlertsSeen,
  resolveLegalRule,
  resolveRecipients,
  setLegalStage,
  stageLabel,
  validateLegalSettings,
} from '../services/legalFollowUp.service.js';
import { documentLabel } from '../utils/identityDocument.js';

/** «Alarma: para requerimiento»: settings, evaluation, lists and the manual stage changes. */

const loadCompany = async (req) => {
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};

/** GET /api/legal-requirement/settings */
export const getSettings = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    res.json({ success: true, data: await legalSettingsAnswer(company) });
  } catch (error) { next(error); }
};

/** PUT /api/legal-requirement/settings { rule?, recipients? } */
export const updateSettings = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const before = { rule: resolveLegalRule(company), recipients: resolveRecipients(company) };
    const changes = await validateLegalSettings(req.body || {}, { company });
    if (changes.legalRequirementRule) company.legalRequirementRule = changes.legalRequirementRule;
    if (changes.legalRequirementRecipients) {
      company.legalRequirementRecipients = changes.legalRequirementRecipients;
      company.markModified('legalRequirementRecipients');
    }
    await company.save();
    await logAudit(req, {
      action: 'UPDATE_LEGAL_REQUIREMENT_SETTINGS', module: 'COMPANIES', targetId: company._id,
      details: { before, after: { rule: resolveLegalRule(company), recipients: resolveRecipients(company) } },
    });
    res.json({ success: true, message: 'Alarma de requerimiento guardada', data: await legalSettingsAnswer(company) });
  } catch (error) { next(error); }
};

// «Evaluar ahora» on a project paused for the review after an import
const PAUSED_EVALUATION_MESSAGE = 'Envío automático en pausa por revisión de datos importados: no se marcaron contratos nuevos.';

/** POST /api/legal-requirement/evaluate: «Evaluar ahora», the whole project today (paused: only clears). */
export const evaluateNow = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const result = await evaluateProject({ tenantId, companyId });
    const failed = result.alerts.flatMap((a) => a.recipients).filter((r) => r.whatsapp === 'failed').length;
    await logAudit(req, {
      action: 'EVALUATE_LEGAL_REQUIREMENT', module: 'CONTRACTS', targetId: companyId,
      details: { evaluated: result.evaluated, triggered: result.triggered, cleared: result.cleared, whatsappFailed: failed },
    });
    res.json({
      success: true,
      ...(result.paused && { message: PAUSED_EVALUATION_MESSAGE }),
      data: {
        paused: result.paused,
        evaluated: result.evaluated,
        triggered: result.triggered,
        cleared: result.cleared,
        released: result.released,
        alerts: result.alerts,
        counts: await legalStageCounts({ tenantId, companyId }),
      },
    });
  } catch (error) { next(error); }
};

/** GET /api/legal-requirement/summary: contracts by stage (dashboard). */
export const getSummary = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    res.json({ success: true, data: await legalStageCounts({ tenantId, companyId, user: req.user }) });
  } catch (error) { next(error); }
};

/** GET /api/legal-requirement/contracts?stage=&page=&limit= */
export const getContracts = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const result = await listLegalFollowUp({ tenantId, companyId, user: req.user, query: req.query });
    res.json({ success: true, ...result });
  } catch (error) { next(error); }
};

/** POST /api/legal-requirement/alerts/seen: opening the list marks my alerts as seen. */
export const seeAlerts = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    // Looking at the panel as someone in «Ver como» does not mark their notices as seen
    const seen = req.user.viewAs?.userId ? 0 : await markLegalAlertsSeen({ tenantId, companyId, userId });
    res.json({ success: true, data: { seen } });
  } catch (error) { next(error); }
};

const lotLabel = (lot) => [lot?.stage && `Etapa ${lot.stage}`, lot?.manzana && `Mz ${lot.manzana}`, lot?.tower && `Torre ${lot.tower}`, lot?.lotNumber]
  .filter(Boolean).join(' · ');
const bogotaDate = (date) => (date ? new Date(date).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' }) : '');

/** GET /api/legal-requirement/export?stage=: the contracts in follow-up as an Excel with the stage column. */
export const exportContracts = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { data } = await listLegalFollowUp({ tenantId, companyId, user: req.user, query: { ...req.query, page: 1, limit: 500 } });
    const headers = ['INMUEBLE', 'COMPRADOR', 'DOCUMENTO', 'ETAPA JURIDICA', 'DESDE', 'ORIGEN', 'CUOTAS VENCIDAS AL ENTRAR', 'CUOTAS VENCIDAS HOY', 'DIAS DE MORA', 'PROCESO JURIDICO'];
    const rows = data.map((row) => [
      lotLabel(row.lot),
      row.client?.name || '',
      documentLabel(row.client),
      stageLabel(row.legalFollowUp.stage),
      bogotaDate(row.legalFollowUp.since),
      row.legalFollowUp.triggeredBy === 'auto' ? 'Automático' : 'Manual',
      row.legalFollowUp.overdueQuotasAtTrigger ?? '',
      row.overdueQuotas,
      row.daysLate,
      row.juridicalRequirement,
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Seguimiento juridico');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="seguimiento-juridico.xlsx"');
    res.send(buffer);
  } catch (error) { next(error); }
};

/** PUT /api/contracts/:id/legal-follow-up (multipart: stage, date, note, document) */
export const updateLegalFollowUp = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contract, entry, from } = await setLegalStage({
      contractId: req.params.id, tenantId, companyId, body: req.body || {}, file: req.file, req,
    });
    await logAudit(req, {
      action: 'UPDATE_LEGAL_FOLLOW_UP', module: 'CONTRACTS', targetId: contract._id,
      details: { from, to: entry.stage, date: entry.at, note: entry.note, document: Boolean(entry.documentUrl) },
    });
    res.json({
      success: true,
      message: entry.stage ? `Contrato en «${stageLabel(entry.stage)}»` : 'Se quitó la etapa jurídica',
      data: { legalFollowUp: contract.legalFollowUp },
    });
  } catch (error) { next(error); }
};
