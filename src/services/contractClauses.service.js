import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';

/**
 * Clauses of the project's sale contract, each one configured per project (Configuración › Cláusulas
 * del contrato, CONFIG_TENANT). Nothing is applied until a project sets it: 0 % and no refund term,
 * so a project without clauses works as before. Spec: planes/2026-12-11-importacion-marbella-
 * terminaciones-asesores.md (7). Marbella's values (20 %, 20 %, 24 months, 6 %) are entered as its
 * settings when the project is created; they are never written here.
 *
 * - withdrawalPenaltyPercent: kept on a desistimiento or retracto (% of the contract value).
 * - penaltyClausePercent: penalty clause on a termination for breach (% of the contract value).
 * - refundTermMonths: months to pay back the refund, from the «comunicación de incumplimiento»
 *   (or the termination date when there is none). Empty: no deadline.
 * - refundAlertDaysBefore: days before that deadline when the team is told (30 by default).
 * An empty percentage is «no aplica»: it proposes 0 and the team types the amounts freely.
 * - lotTransferFeePercent: administrative fee of a lot transfer (% of the contract value).
 */

export const CLAUSE_DEFAULTS = {
  withdrawalPenaltyPercent: 0,
  penaltyClausePercent: 0,
  refundTermMonths: null,
  refundAlertDaysBefore: 30,
  lotTransferFeePercent: 0,
};

const PERCENT_FIELDS = ['withdrawalPenaltyPercent', 'penaltyClausePercent', 'lotTransferFeePercent'];

const plain = (value) => (value?.toObject ? value.toObject() : value) || {};
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * The clauses in force for a project: its own values over the defaults, and `set` telling which
 * percentages the project configured. A percentage that was never set proposes 0 but is not
 * enforced (the team types the amounts freely, as before the clauses existed).
 */
export const resolveContractClauses = (company) => {
  const own = plain(company?.contractClauses);
  const percent = (value) => isNumber(value) && value >= 0 && value <= 100;
  const pick = (key, ok) => (ok(own[key]) ? own[key] : CLAUSE_DEFAULTS[key]);
  return {
    withdrawalPenaltyPercent: pick('withdrawalPenaltyPercent', percent),
    penaltyClausePercent: pick('penaltyClausePercent', percent),
    refundTermMonths: pick('refundTermMonths', (v) => Number.isInteger(v) && v >= 1),
    refundAlertDaysBefore: pick('refundAlertDaysBefore', (v) => Number.isInteger(v) && v >= 1),
    lotTransferFeePercent: pick('lotTransferFeePercent', percent),
    set: Object.fromEntries(PERCENT_FIELDS.map((key) => [key, percent(own[key])])),
  };
};

const LIMITS = {
  withdrawalPenaltyPercent: { label: 'La penalidad por desistimiento', min: 0, max: 100 },
  penaltyClausePercent: { label: 'La cláusula penal', min: 0, max: 100 },
  lotTransferFeePercent: { label: 'Los gastos de traslado', min: 0, max: 100 },
  refundTermMonths: { label: 'El plazo de devolución', min: 1, max: 120, integer: true },
  refundAlertDaysBefore: { label: 'Los días de aviso', min: 1, max: 365, integer: true },
};

/** The stored values of a project (null = not set). */
export const storedClauses = (company) => {
  const own = plain(company?.contractClauses);
  return Object.fromEntries(Object.keys(LIMITS).map((key) => [key, isNumber(own[key]) ? own[key] : null]));
};

/**
 * Checks what the settings screen sends and returns the values to store: a number, or null (empty)
 * for «no aplica» (the alert days then go back to 30).
 */
export const validateContractClauses = (input = {}, company) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('Las cláusulas no son válidas', 400);
  const next = storedClauses(company);
  for (const [key, rule] of Object.entries(LIMITS)) {
    if (input[key] === undefined) continue;
    const raw = input[key];
    if (raw === null || raw === '') { next[key] = null; continue; }
    const n = Number(raw);
    const unit = PERCENT_FIELDS.includes(key) ? ' %' : '';
    if (!Number.isFinite(n) || n < rule.min || n > rule.max || (rule.integer && !Number.isInteger(n))) {
      throw new AppError(`${rule.label} debe ser un número${rule.integer ? ' entero' : ''} entre ${rule.min} y ${rule.max}${unit}`, 400);
    }
    next[key] = n;
  }
  return next;
};

export const loadCompanyClauses = async ({ tenantId, companyId }) => {
  const company = await Company.findOne({ _id: companyId, tenantId }).select('contractClauses');
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return resolveContractClauses(company);
};

// ---------------------------------------------------------------- proposals

/** Money rounded to the peso (the proposals; stored values typed by the team stay as typed). */
export const roundPeso = (value) => Math.round(Number(value) || 0);

/**
 * Base of the clause percentages: the contract value without the administrative charges added to it
 * (lot transfer fees), so a fee never grows the next penalty or fee.
 */
export const clauseBase = (contract) => Math.max(0, (Number(contract?.totalValue) || 0) - (Number(contract?.chargesTotal) || 0));

/**
 * Percentage kept by termination type and whether the project set it: mutuo acuerdo and fallecimiento
 * keep nothing, enforced once the project set any termination clause.
 */
export const retentionPercentFor = (type, clauses) => {
  const set = clauses.set || {};
  if (type === 'desistimiento') return { percent: clauses.withdrawalPenaltyPercent, applies: Boolean(set.withdrawalPenaltyPercent) };
  if (type === 'incumplimiento') return { percent: clauses.penaltyClausePercent, applies: Boolean(set.penaltyClausePercent) };
  return { percent: 0, applies: Boolean(set.withdrawalPenaltyPercent || set.penaltyClausePercent) };
};

/**
 * What Operix proposes on a termination: retained = percent × contract value, never more than what
 * was paid; refund = paid − retained.
 */
export const terminationProposal = ({ type, contract, paidAmount, clauses }) => {
  const { percent, applies } = retentionPercentFor(type, clauses);
  const base = clauseBase(contract);
  const paid = Math.max(0, Number(paidAmount) || 0);
  const retained = Math.min(roundPeso((percent / 100) * base), paid);
  return { percent, applies, base, retainedAmount: retained, refundAmount: Math.max(0, paid - retained) };
};

/** Administrative fee of a lot transfer: percent × contract value (enforced once the project set it). */
export const transferFeeProposal = ({ contract, clauses }) => {
  const percent = clauses.lotTransferFeePercent;
  const base = clauseBase(contract);
  return { percent, applies: Boolean(clauses.set?.lotTransferFeePercent), base, fee: roundPeso((percent / 100) * base) };
};

/** Whether a typed amount differs from the proposal (half a peso of tolerance). */
export const differs = (value, proposed) => Math.abs((Number(value) || 0) - (Number(proposed) || 0)) >= 0.5;
