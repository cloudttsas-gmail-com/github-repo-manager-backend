import mongoose from 'mongoose';
import XLSX from 'xlsx';
import Company from '../models/Company.js';
import ImportIssue, { ISSUE_KINDS } from '../models/ImportIssue.js';
import Contract from '../models/Contract.js';
import ImportReviewMark from '../models/ImportReviewMark.js';
import AppError from '../utils/AppError.js';
import { actorOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { errorForLog } from '../utils/logPrivacy.js';
import { syncPortalAccount } from '../utils/portalAccount.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { normalizeHeader, paidInRow, plain } from '../utils/portfolioSheet.js';
import {
  ACTIVATION_MODES, importReviewOverdue, importReviewPreview, pauseAgain, resumeImportReview, setActivationMode,
} from '../services/importReview.service.js';
import {
  evaluateImportReview, isUnderReview, PROBLEMS, reviewCounts, REVIEW_LEVELS,
} from '../services/importReviewChecks.service.js';
import { listedIssues, resolveIssue } from '../services/importIssues.service.js';
import { evaluateForScreens, FORM_KINDS, hasProblem, importReviewRows, rowCounts, rowProblems, ROW_LEVELS } from '../services/importReviewRows.service.js';
import { reviewRowsWorkbook } from '../services/importReviewFile.service.js';
import { reviewTodo } from '../services/importReviewTodo.service.js';
import { todoWorkbook } from '../services/importTodo.service.js';
import { mergeBuyers, moveContractToBuyer } from '../services/buyerMerge.service.js';
import { editImportedDates } from '../services/importedContractDates.service.js';
import { evaluateContractLegalFollowUp } from '../services/legalFollowUp.service.js';
import { kickNotices, planProjectReminders } from '../services/automaticNotices.service.js';
import { kickCampaigns } from '../services/campaignSender.service.js';
import { applyRowFix, completeFromProject, parseRowFix, rowFieldsOf, rowOfIssue } from '../services/importRowFix.service.js';
import { importCorrectedRow } from './import.controller.js';
import { fileNameOf, longDay, sendFile, XLSX_TYPE } from './importWizard.controller.js';

/**
 * Review of the active project after an import: what is wrong in the imported data, which contracts get no
 * automatic message because of it, how the messages are activated and the fixes that live only here.
 */

const MIN_NOTE = 3;

const loadCompany = async (req) => {
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};

const can = (req, permission) => hasPermission(req.user.role, permission, req.user.businessType);

const noteOf = (req) => {
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
  if (note.length < MIN_NOTE) throw new AppError('Escribe una nota que explique por qué está bien', 400);
  return note;
};

const idOf = (value, message) => {
  if (!mongoose.isValidObjectId(value)) throw new AppError(message, 404);
  return value;
};

const pageOf = (req) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 25), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const paginationOf = ({ page, limit }, total) => ({ page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });

/**
 * GET /api/import-review: the state of the review, with how much is `left` per level. `?light=1` (the strip of every page) only says whether
 * the project is paused or active, without checking its contracts. Otherwise, with a review: the contracts per level and, while paused, what would go
 * out once activated.
 */
export const getImportReview = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const review = company.importReview;
    const paused = Boolean(review?.pausedAt);
    if (req.query.light === '1') return res.json({ success: true, data: { paused, active: !paused && isUnderReview(review), canResume: can(req, PERMISSIONS.IMPORT_MANAGE) } });

    const issues = await ImportIssue.countDocuments({ ...listedIssues(company._id), status: 'open' });
    if (!isUnderReview(review)) return res.json({ success: true, data: { paused: false, issues, left: rowCounts(await importReviewRows(company)) } });

    const now = new Date();
    const rows = await evaluateForScreens(company);
    const data = {
      paused,
      active: !paused,
      mode: review.mode || null,
      pausedAt: review.pausedAt,
      by: { name: review.by?.name || '', role: review.by?.role || '' },
      file: review.file || '',
      activatedAt: review.activatedAt,
      activatedBy: { name: review.activatedBy?.name || '' },
      canResume: can(req, PERMISSIONS.IMPORT_MANAGE),
      counts: reviewCounts(rows),
      issues,
      // The same rows the review lists, so every screen says the same figures
      left: rowCounts(await importReviewRows(company, { evaluated: rows })),
    };
    if (paused) data.preview = await importReviewPreview(company, now, { overdue: await importReviewOverdue(company, now), rows });
    res.json({ success: true, data });
  } catch (error) { next(error); }
};

/**
 * GET /api/import-review/items?level=&problem=&q=&marked=&page=&limit=: the contracts with something to
 * look at, the worst first. `contract=` only one, with whether it is held. `marked=1` lists the ones with something marked «Está bien así».
 */
export const listReviewItems = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const scope = mongoose.isValidObjectId(req.query.contract) ? { contractIds: [req.query.contract] } : {};
    const rows = isUnderReview(company.importReview) ? await evaluateImportReview(company, scope) : new Map();
    const { level, problem, marked } = req.query;
    const search = plain(req.query.q || '');
    const matches = (p) => (marked === '1' ? Boolean(p.mark) : !p.mark)
      && (!PROBLEMS[problem] || p.key === problem);
    const found = [...rows.values()]
      // By the worst level of the contract, like the counts
      .filter((row) => !REVIEW_LEVELS.includes(level) || row.level === level)
      .filter((row) => row.problems.some(matches))
      .filter((row) => !search || [row.name, row.lot, row.idNumber].some((text) => plain(text).includes(search)))
      .sort((a, b) => (REVIEW_LEVELS.indexOf(a.level) + 1 || 9) - (REVIEW_LEVELS.indexOf(b.level) + 1 || 9)
        || a.lot.localeCompare(b.lot, 'es', { numeric: true }));
    const paging = pageOf(req);
    res.json({
      success: true,
      data: found.slice(paging.skip, paging.skip + paging.limit)
        .map((row) => ({ ...row, problems: row.problems.map(({ fingerprint: _fingerprint, ...p }) => p) })),
      counts: reviewCounts(rows),
      problems: Object.entries(PROBLEMS).map(([key, { level: of, label }]) => ({ key, level: of, label })),
      pagination: paginationOf(paging, found.length),
    });
  } catch (error) { next(error); }
};

/** The rows of a level, and of them the ones that match the problem and the text of the request */
const filterRows = (rows, { level, problem, q, marked }) => {
  const search = plain(q || '');
  const inLevel = rows.filter((row) => marked === '1' || !ROW_LEVELS.includes(level) || row.level === level);
  const found = inLevel
    .filter((row) => !problem || hasProblem(row, problem))
    .filter((row) => !search || [row.name, row.fileBuyer, row.lot, row.idNumber, ...row.issues.map((issue) => issue.message)].some((text) => plain(text || '').includes(search)));
  return { inLevel, found };
};

/**
 * GET /api/import-review/rows?level=&problem=&q=&marked=&page=&limit=: everything left to correct in one
 * list, a row per lot. `marked=1` lists what someone said is right or solved.
 */
export const listReviewRows = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const marked = req.query.marked === '1';
    const evaluated = await evaluateForScreens(company);
    const left = await importReviewRows(company, { evaluated });
    const rows = marked ? await importReviewRows(company, { evaluated, marked }) : left;
    const { inLevel, found } = filterRows(rows, req.query);
    const paging = pageOf(req);
    res.json({
      success: true,
      data: found.slice(paging.skip, paging.skip + paging.limit),
      counts: { ready: reviewCounts(evaluated).ready, ...rowCounts(left) },
      problems: rowProblems(inLevel),
      pagination: paginationOf(paging, found.length),
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/import-review/todo: everything left to correct as a spreadsheet, with the row and the column of
 * the project's own file, to correct it there and upload it again. Never a buyer's data.
 */
export const downloadReviewTodo = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const todo = await reviewTodo(company);
    if (!todo.points) throw new AppError('No queda nada por corregir en este proyecto.', 409);
    const { project, name } = await fileNameOf(req, 'PENDIENTES');
    await logAudit(req, { action: 'IMPORT_FILE_DOWNLOAD', module: 'IMPORT', targetId: company._id, details: { file: name, data: 'pending', points: todo.points } });
    const workbook = todoWorkbook(todo, { project, file: todo.file, date: longDay(new Date()) });
    sendFile(res, name, XLSX_TYPE, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) { next(error); }
};

/**
 * GET /api/import-review/rows/file?level=&problem=&q=: the lots the list shows with those filters, as whole
 * rows to correct in Excel and upload again. An export of buyers' data.
 */
export const downloadReviewRows = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const { found } = filterRows(await importReviewRows(company), { ...req.query, marked: undefined });
    if (!found.length) throw new AppError('Ningún lote por corregir coincide con estos filtros.', 409);
    const { workbook, count, leftOut } = await reviewRowsWorkbook(company, found);
    if (!count) throw new AppError('Operix no tiene las filas de estos lotes. Corrígelos en Revisión de datos.', 409);
    const { name } = await fileNameOf(req, 'POR-CORREGIR');
    const { level, problem } = req.query;
    await logAudit(req, {
      action: 'IMPORT_FILE_DOWNLOAD', module: 'IMPORT', targetId: company._id,
      details: { file: name, data: 'real', rows: count, leftOut: leftOut.length, ...(ROW_LEVELS.includes(level) && { level }), ...(PROBLEMS[problem] && { problem }) },
    });
    sendFile(res, name, XLSX_TYPE, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true }));
  } catch (error) { next(error); }
};

/** PUT /api/import-review/mode { mode }: how the project wants to activate its messages. */
export const chooseMode = async (req, res, next) => {
  try {
    const { mode } = req.body || {};
    if (!ACTIVATION_MODES.includes(mode)) throw new AppError('Elige cómo se activan los avisos', 400);
    const company = await loadCompany(req);
    if (!(await setActivationMode(company._id, mode))) throw new AppError('Este proyecto no está en pausa por una importación', 409);
    await logAudit(req, { action: 'IMPORT_REVIEW_MODE', module: 'IMPORT', targetId: company._id, details: { before: company.importReview?.mode, after: mode } });
    res.json({ success: true, data: { mode } });
  } catch (error) { next(error); }
};

/**
 * POST /api/import-review/resume { mode }: «Activar». With «ready» the messages go out for the contracts
 * that are ready; with «all», only when nothing critical or to confirm is left.
 */
export const resumeReview = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const mode = req.body?.mode || company.importReview?.mode || 'ready';
    if (!ACTIVATION_MODES.includes(mode)) throw new AppError('Elige cómo se activan los avisos', 400);
    const counts = isUnderReview(company.importReview) ? reviewCounts(await evaluateImportReview(company)) : null;
    if (mode === 'all' && counts?.held) {
      throw new AppError(counts.held === 1 ? 'Falta 1 contrato por revisar' : `Faltan ${counts.held} contratos por revisar`, 409, { counts });
    }
    const { resumed, review } = await resumeImportReview(company._id, { actor: actorOf(req), mode });
    if (resumed) {
      await logAudit(req, {
        action: 'IMPORT_REVIEW_RESUME', module: 'IMPORT', targetId: company._id,
        details: { pausedAt: review?.pausedAt, pausedBy: review?.by?.name, file: review?.file, mode, ready: counts?.ready, held: counts?.held },
      });
      // Today's reminders are queued now instead of at the next hourly round, and the held sends go on
      planProjectReminders(company._id);
      kickCampaigns();
    } else {
      kickNotices();
    }
    res.json({ success: true, data: { resumed } });
  } catch (error) { next(error); }
};

/** POST /api/import-review/pause: stops again the automatic messages of a project activated after an import. */
export const pauseReview = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const paused = await pauseAgain(company._id, { actor: actorOf(req) });
    if (paused) {
      await logAudit(req, { action: 'IMPORT_REVIEW_PAUSE', module: 'IMPORT', targetId: company._id, details: { again: true, activatedAt: company.importReview?.activatedAt } });
    }
    res.json({ success: true, data: { paused: paused || Boolean(company.importReview?.pausedAt) } });
  } catch (error) { next(error); }
};

// ---------------------------------------------------------------- «Está bien así»

/** POST /api/import-review/marks { contractId, problem, note }: a doubtful figure is right as it is. */
export const markAsRight = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const { contractId, problem } = req.body || {};
    const note = noteOf(req);
    if (!PROBLEMS[problem]) throw new AppError('Ese aviso no existe', 400);
    if (PROBLEMS[problem].level !== 'confirm') throw new AppError('Este dato hay que corregirlo: no se puede dejar así', 400);
    const rows = isUnderReview(company.importReview)
      ? await evaluateImportReview(company, { contractIds: [idOf(contractId, 'Contrato no encontrado')] }) : new Map();
    const found = rows.get(String(contractId))?.problems.find((p) => p.key === problem && !p.mark);
    if (!found) throw new AppError('Ese aviso ya no está en el contrato', 409);

    const by = actorOf(req);
    const mark = await ImportReviewMark.findOneAndUpdate(
      { companyId: company._id, problem, fingerprint: found.fingerprint },
      { $set: { tenantId: company.tenantId, note, by } },
      { new: true, upsert: true },
    );
    await logAudit(req, { action: 'IMPORT_REVIEW_MARK', module: 'IMPORT', targetId: contractId, details: { problem, detail: found.detail, note } });
    // Confirmed figures count again: a contract far behind may have to go to para_requerimiento now
    await evaluateContractLegalFollowUp({ contractId, tenantId: company.tenantId, companyId: company._id });
    res.json({ success: true, data: { id: String(mark._id), problem, note, by: by.name } });
  } catch (error) { next(error); }
};

/** DELETE /api/import-review/marks/:id: the figure is in doubt again. */
export const removeMark = async (req, res, next) => {
  try {
    const mark = await ImportReviewMark.findOneAndDelete({ _id: idOf(req.params.id, 'Marca no encontrada'), tenantId: req.user.tenantId, companyId: req.user.companyId });
    if (!mark) throw new AppError('Marca no encontrada', 404);
    await logAudit(req, { action: 'IMPORT_REVIEW_UNMARK', module: 'IMPORT', targetId: mark._id, details: { problem: mark.problem, note: mark.note, markedBy: mark.by?.name } });
    res.json({ success: true });
  } catch (error) { next(error); }
};

// ---------------------------------------------------------------- lots that did not get in complete

/** GET /api/import-review/issues?status=&q=&page=&limit=: the tab «Lotes por completar». */
export const listIssues = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const filter = { ...listedIssues(company._id), status: req.query.status === 'resolved' ? 'resolved' : 'open' };
    const search = plain(req.query.q || '');
    const paging = pageOf(req);
    // At most a few hundred per project; the money first, then the errors, then by row
    const order = [...FORM_KINDS, ISSUE_KINDS.WARNING];
    const all = (await ImportIssue.find(filter).select('-rowData -contracts').lean())
      .filter((issue) => !search || [issue.lot, issue.message, issue.row].some((text) => plain(text).includes(search)))
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.row || 0) - (b.row || 0));
    const shown = all.slice(paging.skip, paging.skip + paging.limit);
    const contracts = await Contract.find({ companyId: company._id, lot: { $in: shown.map((issue) => issue.lotId).filter(Boolean) }, status: { $ne: 'TERMINADO' } })
      .select('lot client').populate('client', 'name').lean();
    const contractOf = new Map(contracts.map((contract) => [String(contract.lot), contract]));
    // Without a contract, the buyer the file had: the form of the lot starts with it
    const rowsLeftOut = await ImportIssue.find({ _id: { $in: shown.map((issue) => issue._id) }, rowData: { $exists: true } }).select('rowData').lean();
    const fileBuyerOf = new Map(rowsLeftOut.map((issue) => [String(issue._id), rowFieldsOf(issue.rowData).name]));
    res.json({
      success: true,
      data: shown.map((issue) => {
        const contract = contractOf.get(String(issue.lotId));
        return {
          id: String(issue._id), kind: issue.kind, message: issue.message, file: issue.file, row: issue.row, lot: issue.lot, lotId: issue.lotId, amount: issue.amount,
          canComplete: FORM_KINDS.includes(issue.kind) && Boolean(issue.lot),
          contract: contract && { id: String(contract._id), clientId: String(contract.client?._id || ''), buyer: contract.client?.name || '' },
          fileBuyer: (!contract && fileBuyerOf.get(String(issue._id))) || undefined,
          status: issue.status, note: issue.note, resolvedBy: issue.resolvedBy?.name, resolvedAt: issue.resolvedAt,
        };
      }),
      pagination: paginationOf(paging, all.length),
    });
  } catch (error) { next(error); }
};

/** POST /api/import-review/issues/:id/resolve { note } */
export const resolveImportIssue = async (req, res, next) => {
  try {
    const note = noteOf(req);
    const issue = await resolveIssue({ companyId: req.user.companyId, issueId: idOf(req.params.id, 'Aviso no encontrado'), note, actor: actorOf(req) });
    if (!issue) throw new AppError('Este aviso ya estaba resuelto', 409);
    await logAudit(req, { action: 'IMPORT_ISSUE_RESOLVE', module: 'IMPORT', targetId: issue._id, details: { kind: issue.kind, lot: issue.lot, row: issue.row, note } });
    res.json({ success: true });
  } catch (error) { next(error); }
};

const openIssue = (req) => ({
  _id: idOf(req.params.id, 'Aviso no encontrado'), ...listedIssues(req.user.companyId), kind: { $in: FORM_KINDS }, status: 'open',
});

/** GET /api/import-review/issues/:id: the lot's form, filled with what the file had. */
export const getIssue = async (req, res, next) => {
  try {
    const issue = await ImportIssue.findOne(openIssue(req)).lean();
    if (!issue) throw new AppError('Este aviso ya estaba resuelto', 409);
    const rowData = await rowOfIssue(issue);
    if (!rowData) throw new AppError('Este aviso no guarda los datos del lote: créalo desde Lotes', 409);
    res.json({ success: true, data: { id: String(issue._id), lot: issue.lot, message: issue.message, paid: paidInRow(Object.fromEntries(rowData)), fields: rowFieldsOf(rowData) } });
  } catch (error) { next(error); }
};

/**
 * POST /api/import-review/issues/:id/fix { state, name, documentType, idNumber, phone, email, contractDate, totalValue,
 * installmentsCount, installmentValue, startDate, paymentDay }: finishes a lot that did not get in
 * complete. Its row is imported again with these data, so its payments, advisor and notes come too; the
 * contract then goes through the same checks as the others.
 */
export const fixIssue = async (req, res, next) => {
  try {
    const { companyId } = req.user;
    const filter = openIssue(req);
    const pending = await ImportIssue.findOne(filter).lean();
    if (!pending) throw new AppError('Este aviso ya estaba resuelto', 409);
    const rowData = await rowOfIssue(pending);
    if (!rowData) throw new AppError('Este aviso no guarda los datos del lote: créalo desde Lotes', 409);
    const fields = parseRowFix(req.body, { paid: paidInRow(Object.fromEntries(rowData)) });
    const buyerCells = await completeFromProject(fields, { companyId, lotId: pending.lotId });
    const corrected = applyRowFix(rowData.filter(([header]) => !buyerCells.some(([own]) => normalizeHeader(own) === normalizeHeader(header))), fields).concat(buyerCells);

    // Claimed first, so two clicks never register it twice; given back if the row is refused
    const issue = await ImportIssue.findOneAndUpdate(filter, { $set: { status: 'resolved' } }).lean();
    if (!issue) throw new AppError('Este aviso ya estaba resuelto', 409);
    const giveBack = () => ImportIssue.updateOne({ _id: issue._id }, { $set: { status: 'open', rowData: issue.rowData } });
    let body;
    try {
      ({ body } = await importCorrectedRow(req, { rowData: corrected, rowNumber: issue.row || 2, fileName: issue.file }));
    } catch (error) {
      await giveBack();
      throw error;
    }
    if (!body.success || body.errors.length) {
      await giveBack();
      throw new AppError(body.errors?.[0] || body.message || 'No se pudo guardar el lote', 409);
    }
    const payments = body.summary.paymentsRegistered;
    const done = { vendido: payments ? `vendido a ${fields.name}, con ${payments} pagos` : `vendido a ${fields.name}`, apartado: `apartado por ${fields.name}`, disponible: 'disponible' }[fields.state];
    await ImportIssue.updateOne({ _id: issue._id }, {
      $set: { status: 'resolved', note: `Quedó ${done}`, resolvedBy: actorOf(req), resolvedAt: new Date() }, $unset: { rowData: 1 },
    });
    await logAudit(req, {
      action: 'IMPORT_ISSUE_FIX', module: 'IMPORT', targetId: issue.lotId, details: { lot: issue.lot, row: issue.row, kind: issue.kind, state: fields.state, idNumber: fields.idNumber, payments },
    });
    res.json({ success: true, message: `${issue.lot} quedó ${done}`, data: { payments, warnings: body.warnings } });
  } catch (error) { next(error); }
};

// ---------------------------------------------------------------- fixes

/** PUT /api/import-review/contracts/:id/buyer { clientId } or { buyer: { name, documentType, idNumber, phone, email } } */
export const changeContractBuyer = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const { clientId, buyer } = req.body || {};
    const { contract, from, to, created } = await moveContractToBuyer({
      tenantId, companyId, userId, clientId, buyer, contractId: idOf(req.params.id, 'Contrato no encontrado'),
    });
    await logAudit(req, {
      action: 'CHANGE_CONTRACT_BUYER', module: 'CONTRACTS', targetId: contract._id, details: { from, to: to._id, name: to.name, idNumber: to.idNumber, created },
    });
    res.json({ success: true, message: `El contrato quedó a nombre de ${to.name}`, data: { clientId: String(to._id), created } });
  } catch (error) { next(error); }
};

/** POST /api/import-review/buyers/merge { keepId, removeIds }: buyers that are the same person become one. */
export const mergeProjectBuyers = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { keepId, removeIds } = req.body || {};
    const { kept, removed, contracts } = await mergeBuyers({ tenantId, companyId, keepId, removeIds });
    // The access it may have taken over follows its cédula and email
    await syncPortalAccount(kept, { previousEmail: removed.find((r) => r.email)?.email })
      .catch((error) => console.error('[IMPORT_REVIEW] Could not update the portal account:', errorForLog(error)));
    await logAudit(req, { action: 'MERGE_CLIENTS', module: 'CLIENTS', targetId: kept._id, details: { kept: { name: kept.name, idNumber: kept.idNumber }, removed: removed.map(({ _id, name, idNumber }) => ({ _id, name, idNumber })), contracts } });
    res.json({ success: true, message: `${kept.name} quedó con todos los contratos`, data: { clientId: String(kept._id), contracts } });
  } catch (error) { next(error); }
};

/** PUT /api/import-review/contracts/:id/dates { contractDate, startDate, paymentDay } */
export const changeContractDates = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contractDate, startDate, paymentDay } = req.body || {};
    const { contract, changes, movedQuotas, movedPayments } = await editImportedDates({
      tenantId, companyId, contractId: idOf(req.params.id, 'Contrato no encontrado'), contractDate, startDate, paymentDay, req,
    });
    await evaluateContractLegalFollowUp({ contractId: contract._id, tenantId, companyId });
    await logAudit(req, { action: 'EDIT_IMPORTED_DATES', module: 'CONTRACTS', targetId: contract._id, details: { ...changes, movedQuotas, movedPayments } });
    res.json({ success: true, message: 'Fechas corregidas', data: { movedQuotas, movedPayments } });
  } catch (error) { next(error); }
};
