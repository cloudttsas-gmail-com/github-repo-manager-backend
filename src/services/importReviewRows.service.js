import Company from '../models/Company.js';
import Contract from '../models/Contract.js';
import Client from '../models/Client.js';
import ImportIssue, { ISSUE_KINDS } from '../models/ImportIssue.js';
import ImportReviewMark from '../models/ImportReviewMark.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota from '../models/Quota.js';
import { graceRules } from './businessCalendar.service.js';
import { bogotaYmd } from '../utils/dates.js';
import { evaluateImportReview, isUnderReview, PROBLEMS, reviewCounts } from './importReviewChecks.service.js';
import { listedIssues } from './importIssues.service.js';
import { rowFields } from './importRowFix.service.js';

/**
 * Everything an import left to correct, one row per lot: what is wrong in its contract
 * (importReviewChecks.service.js) together with what its row of the file left out (ImportIssue).
 */

// What is finished with the form of the lot; the other issues are corrected on their contract
export const FORM_KINDS = [ISSUE_KINDS.AVAILABLE_WITH_PAYMENTS, ISSUE_KINDS.RESERVED_WITH_PAYMENTS, ISSUE_KINDS.ERROR, ISSUE_KINDS.SOLD_WITHOUT_BUYER];

/** `lots`: their sale is not in Operix, or not whole. The order is the one of the list. */
export const ROW_LEVELS = ['critical', 'lots', 'confirm', 'complete'];

const ISSUE_LABELS = {
  [ISSUE_KINDS.AVAILABLE_WITH_PAYMENTS]: 'Disponible con pagos',
  [ISSUE_KINDS.RESERVED_WITH_PAYMENTS]: 'Apartado con pagos',
  [ISSUE_KINDS.ERROR]: 'No entró',
  [ISSUE_KINDS.SOLD_WITHOUT_BUYER]: 'Vendido sin comprador',
  [ISSUE_KINDS.WARNING]: 'Aviso al importar',
};
const ISSUE_LEVEL = (kind) => (FORM_KINDS.includes(kind) ? 'lots' : 'complete');

const shownIssue = (issue) => ({
  id: String(issue._id), kind: issue.kind, label: ISSUE_LABELS[issue.kind], level: ISSUE_LEVEL(issue.kind), message: issue.message,
  canComplete: FORM_KINDS.includes(issue.kind) && Boolean(issue.lot),
  note: issue.note, resolvedBy: issue.resolvedBy?.name, resolvedAt: issue.resolvedAt,
});

// A screen asks for the list, the state and the pending items at once, and each needs every contract of
// the project checked: the ones that arrive together wait for the same check. Short, so whoever reloads
// after a fix never gets a check from before it
const SHARED_MS = 500;
const running = new Map();

// The last check of each project, with the state of the data it was made from. The menu counters ask for it
// every two minutes from every open tab, and reading it all again takes several MB
const MAX_KEPT = 20;
const kept = new Map();

/**
 * Changes whenever something the check reads does: how many documents there are and the sum of when each
 * was last changed, worked out by the database (a corrected contract always gives a fresh check).
 */
const reviewStamp = async (company) => {
  const companyId = company._id;
  const states = await Promise.all([Contract, Quota, PaymentAttempt, Client, Lot, ImportIssue, ImportReviewMark].map((Model) => Model.aggregate([
    { $match: { companyId } },
    { $group: { _id: null, count: { $sum: 1 }, changed: { $sum: { $toLong: '$updatedAt' } } } },
  ])));
  const { pausedAt, activatedAt, lastImportAt } = company.importReview;
  return JSON.stringify([states.map(([row]) => [row?.count, String(row?.changed)]), pausedAt, activatedAt, lastImportAt, graceRules(companyId), bogotaYmd()]);
};

const checkProject = async (company) => {
  const key = String(company._id);
  // Before reading: a change made while it checks leaves a stamp that no longer matches
  const stamp = await reviewStamp(company);
  if (kept.get(key)?.stamp === stamp) return kept.get(key).rows;
  const rows = await evaluateImportReview(company);
  kept.delete(key);
  kept.set(key, { stamp, rows });
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
  return rows;
};

/** evaluateImportReview of the whole project for the screens; empty when it is not under review. */
export const evaluateForScreens = (company) => {
  if (!isUnderReview(company.importReview)) return Promise.resolve(new Map());
  const key = String(company._id);
  const current = running.get(key);
  if (current && Date.now() - current.startedAt < SHARED_MS) return current.result;
  const entry = { startedAt: Date.now(), result: checkProject(company) };
  running.set(key, entry);
  const forget = () => { if (running.get(key) === entry) running.delete(key); };
  entry.result.then(forget, forget);
  return entry.result;
};

const levelOf = ({ level, issues }) => {
  if (level === 'critical' || level === 'confirm') return level;
  return issues.some((issue) => issue.level === 'lots') ? 'lots' : 'complete';
};

/**
 * The rows, the worst first. `marked`: instead of what is left, what someone said is right or solved.
 * `evaluated` is evaluateImportReview's answer, when the caller already has it.
 */
export const importReviewRows = async (company, { marked = false, evaluated } = {}) => {
  const contracts = evaluated || await evaluateForScreens(company);
  const issues = await ImportIssue.find({ ...listedIssues(company._id), status: marked ? 'resolved' : 'open' }).select('-contracts').sort({ row: 1 }).lean();
  const sales = await Contract.find({ companyId: company._id, lot: { $in: issues.map((issue) => issue.lotId).filter(Boolean) }, status: { $ne: 'TERMINADO' } })
    .select('lot client').populate('client', 'name idNumber').lean();
  const saleOf = new Map(sales.map((sale) => [String(sale.lot), sale]));

  const rows = new Map();
  for (const contract of contracts.values()) {
    const problems = contract.problems.filter((p) => Boolean(p.mark) === marked).map(({ fingerprint: _fingerprint, ...p }) => p);
    rows.set(contract.contractId, { ...contract, key: contract.contractId, problems, issues: [] });
  }
  for (const issue of issues) {
    const sale = saleOf.get(String(issue.lotId));
    const key = sale ? String(sale._id) : String(issue.lotId || issue.lot || issue._id);
    if (!rows.has(key)) {
      rows.set(key, {
        key, contractId: sale ? key : null, clientId: sale?.client ? String(sale.client._id) : null, name: sale?.client?.name || '', idNumber: '',
        lot: issue.lot || (issue.row ? `Fila ${issue.row}` : ''), lotId: issue.lotId ? String(issue.lotId) : null, level: null, held: false, problems: [], issues: [],
      });
    }
    const row = rows.get(key);
    row.issues.push(shownIssue(issue));
    // Without a contract, the buyer the file had: the form of the lot starts with it
    if (!sale && issue.rowData?.length) row.fileBuyer = rowFields(issue.rowData).name || row.fileBuyer;
  }
  return [...rows.values()]
    .filter((row) => row.problems.length || row.issues.length)
    .map((row) => ({ ...row, level: levelOf(row) }))
    .sort((a, b) => ROW_LEVELS.indexOf(a.level) - ROW_LEVELS.indexOf(b.level) || a.lot.localeCompare(b.lot, 'es', { numeric: true }));
};

/** Rows per level. */
export const rowCounts = (rows) => Object.fromEntries(ROW_LEVELS.map((level) => [level, rows.filter((row) => row.level === level).length]));

/** Whether a row has a problem of this key: one of the contract or a kind of issue. */
export const hasProblem = (row, key) => row.problems.some((p) => p.key === key) || row.issues.some((issue) => issue.kind === key);

/** The problems the rows have, to filter by one: [{ key, level, label, count }]. */
export const rowProblems = (rows) => [
  ...Object.entries(PROBLEMS).map(([key, { level, label }]) => ({ key, level, label })),
  ...Object.entries(ISSUE_LABELS).map(([key, label]) => ({ key, level: ISSUE_LEVEL(key), label })),
].map((problem) => ({ ...problem, count: rows.filter((row) => hasProblem(row, problem.key)).length })).filter((problem) => problem.count);

/**
 * The review in «Pendientes»: contracts to review and lots to finish. A project that waits for
 * everything (mode «all») and has nothing left gets «ready to activate» instead.
 */
export const reviewPending = async (companyId) => {
  const company = await Company.findById(companyId).select('tenantId importReview').lean();
  if (!company) return [{ key: 'import_issues', count: 0 }];
  const review = company.importReview;
  const evaluated = await evaluateForScreens(company);
  const items = [{ key: 'import_issues', count: rowCounts(await importReviewRows(company, { evaluated })).lots }];
  if (!isUnderReview(review)) return items;
  const { held } = reviewCounts(evaluated);
  items.push({ key: 'import_review', count: held });
  if (review.pausedAt && review.mode === 'all' && !held) items.push({ key: 'import_review_ready', count: 1 });
  return items;
};
