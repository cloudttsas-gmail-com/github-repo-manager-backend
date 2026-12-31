import mongoose from 'mongoose';
import Contract, { CONTRACT_TERMINATED } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED, QUOTA_CONCEPT_LABELS, SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import Company from '../models/Company.js';
import { issuerOf } from '../utils/agency.js';
import { publicLinkUrl } from '../utils/publicLinks.js';
import { formatStageName, withStageName } from '../utils/propertyIdentifier.js';
import { overdueCutoff, daysLate } from '../utils/businessDays.js';
import { contractLateInterest } from './lateInterest.service.js';
import { graceRules } from './businessCalendar.service.js';
import { documentLabel } from '../utils/identityDocument.js';

/**
 * One account statement for every channel (panel, portal, public page, PDF,
 * Excel, WhatsApp and email), so the buyer reads the same numbers everywhere.
 *
 * Rules:
 * - A quota counts as paid with what was applied to it (`amountPaid`); a quota
 *   marked `pagado` without an amount (older data) counts its full value.
 * - A quota is overdue when it still owes something and its due day (Bogotá)
 *   is before today. The stored `mora` status is not used: nothing updates it
 *   when a due date passes, so it is only set when a payment is rolled back.
 * - The paid total keeps the larger of the quotas and the Siigo totals loaded
 *   from Excel (`recaudadoSiigo2024/2025`), as the client detail already did.
 * - A quota cancelled with its terminated contract (`anulada`) owes nothing and keeps what was
 *   paid on it; a terminated contract has no balance, overdue or next quota.
 */

const TIME_ZONE = 'America/Bogota';

/** YYYY-MM-DD of a date in Bogotá. */
export const bogotaDay = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: TIME_ZONE })
  .replace(/^\d{1,3}(?=-)/, (y) => y.padStart(4, '0')); // a year under 1000 (a wrong imported date) keeps 4 digits

/** Midnight in Bogotá of the day `now` falls on; earlier due dates are overdue. */
export const startOfBogotaDay = (now = new Date()) => new Date(`${bogotaDay(now)}T00:00:00-05:00`);


export const quotaPaidAmount = (q) => {
  if (q.status === 'pagado') return q.amountPaid > 0 ? q.amountPaid : (q.value || 0);
  return q.amountPaid || 0;
};

export const quotaPendingAmount = (q) => {
  if (q.status === 'pagado' || q.status === QUOTA_CANCELLED) return 0;
  return Math.max(0, (q.value || 0) - (q.amountPaid || 0));
};

/** Overdue by the calendar of the quota's project (whether Saturday is a payment day). */
export const isQuotaOverdue = (q, now = new Date(), rules = graceRules(q.companyId)) =>
  isOverdueAt(q, overdueCutoff(now, rules));

/** The same rule with the cutoff already worked out: it is slow to repeat for every quota of a project. */
export const isOverdueAt = (q, cutoff) => quotaPendingAmount(q) > 0 && !!q.dueDate && new Date(q.dueDate) < cutoff;

/** pagada | mora | abonada | pendiente | anulada */
export const quotaState = (q, now = new Date(), rules = graceRules(q.companyId)) => {
  if (q.status === QUOTA_CANCELLED) return 'anulada';
  if (quotaPendingAmount(q) === 0) return 'pagada';
  if (isQuotaOverdue(q, now, rules)) return 'mora';
  if ((q.amountPaid || 0) > 0) return 'abonada';
  return 'pendiente';
};

export const QUOTA_STATE_LABELS = {
  pagada: 'PAGADA',
  mora: 'EN MORA',
  abonada: 'ABONADA',
  pendiente: 'PENDIENTE',
  anulada: 'ANULADA',
};

export const quotaLabel = (q) => {
  if (q.concept && QUOTA_CONCEPT_LABELS[q.concept]) return QUOTA_CONCEPT_LABELS[q.concept];
  // A quota the seller bonus reached says so: its value is lower than the agreed one
  const bonus = q.bonusDiscount > 0 ? ' (con bono)' : '';
  if (q.type === 'inicial') return Number(q.number) === 0 ? 'Separación' : `Cuota inicial ${q.number}${bonus}`;
  return q.special ? `Cuota ${q.number} (especial)${bonus}` : `Cuota ${q.number}${bonus}`;
};

export const lotLabel = (lot) => {
  if (!lot) return 'N/A';
  const base = `${formatStageName(lot.stage, lot.propertyType) || 'Etapa -'} - Manzana: ${lot.manzana || '-'} - Lote: ${lot.lotNumber || '-'}`;
  // The nomenclature already names stage, block and lot: never repeat them
  return withStageName(lot.nomenclature, lot.stage, lot.propertyType) || base;
};

const TITLE_NOUNS = { lotes: 'lote', casas: 'casa', apartamentos: 'apartamento', locales: 'local' };

/**
 * «Estado de cuenta lote 3 manzana 3 proyecto Marbella»: title of the statement PDF and its file,
 * as Mario asked (26 Nov 2026). The project is the company; without a lot only the project is named.
 */
export const statementTitle = (lot, company) => {
  const parts = ['Estado de cuenta'];
  if (lot?.lotNumber) {
    parts.push(`${TITLE_NOUNS[lot.propertyType || company?.propertyType] || 'inmueble'} ${lot.lotNumber}`);
    if (lot.manzana) parts.push(`manzana ${lot.manzana}`);
  }
  const project = company?.name?.trim();
  if (project) parts.push(/^proyecto\b/i.test(project) ? project : `proyecto ${project}`);
  return parts.join(' ');
};

/** Content-Disposition with the title as file name (ASCII fallback plus the UTF-8 one). */
export const fileDisposition = (kind, title, ext) => {
  const ascii = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '_').replace(/^_|_$/g, '').toLowerCase();
  return `${kind}; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(`${title}.${ext}`)}`;
};

const byTypeAndNumber = (a, b) => {
  if (a.type !== b.type) return a.type === 'inicial' ? -1 : 1;
  return (a.number || 0) - (b.number || 0);
};

const byDueDate = (a, b) => {
  const da = a.dueDate ? new Date(a.dueDate).getTime() : Infinity;
  const db = b.dueDate ? new Date(b.dueDate).getTime() : Infinity;
  return da - db || byTypeAndNumber(a, b);
};

const breakdownOf = (quotas) => ({
  count: quotas.length,
  paidCount: quotas.filter((q) => q.status !== QUOTA_CANCELLED && quotaPendingAmount(q) === 0).length,
  cancelledCount: quotas.filter((q) => q.status === QUOTA_CANCELLED).length,
  total: quotas.reduce((sum, q) => sum + (q.value || 0), 0),
  paid: quotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0),
});

/**
 * Pure calculation: the summary of a contract from its quotas.
 * `contract.lot` may be populated (for the label) or an id.
 */
export const buildStatementSummary = (contract, quotas, { now = new Date(), apiUrl, projectName } = {}) => {
  const sorted = [...quotas].sort(byTypeAndNumber);
  // The calendar of the contract's project (contract.companyId may be populated)
  const rules = graceRules(contract.companyId ?? sorted[0]?.companyId);
  const quotasTotal = sorted.reduce((sum, q) => sum + (q.value || 0), 0);
  const totalValue = contract.totalValue || quotasTotal;

  const paidFromQuotas = sorted.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
  const paidSiigo = (contract.recaudadoSiigo2024 || 0) + (contract.recaudadoSiigo2025 || 0);
  const totalPaid = Math.max(paidFromQuotas, paidSiigo);
  const terminated = contract.status === CONTRACT_TERMINATED;
  const balance = terminated ? 0 : Math.max(0, totalValue - totalPaid);

  const unpaid = terminated ? [] : sorted.filter((q) => quotaPendingAmount(q) > 0).sort(byDueDate);
  const cancelledCount = sorted.filter((q) => q.status === QUOTA_CANCELLED).length;
  const overdue = unpaid.filter((q) => isQuotaOverdue(q, now, rules));
  const next = unpaid[0] || null;
  const daysOverdue = overdue.length > 0 && overdue[0].dueDate
    ? Math.max(1, daysLate(overdue[0].dueDate, now, rules))
    : 0;

  let status = 'al_dia';
  if (terminated) status = 'terminado';
  else if (overdue.length > 0) status = 'en_mora';
  else if (sorted.length > 0 && unpaid.length === 0 && balance === 0) status = 'pagado';

  const lot = contract.lot && !(contract.lot instanceof mongoose.Types.ObjectId) ? contract.lot : null;
  const contractId = String(contract._id);

  return {
    contractId,
    lotLabel: lotLabel(lot),
    lotNumber: lot?.lotNumber || '',
    // The project the property is in (not the contract's negotiation label)
    projectName: projectName ?? (contract.companyId?.name || ''),
    negotiation: contract.negotiation || '',
    totalValue,
    totalPaid,
    balance,
    percentPaid: totalValue > 0 ? Math.round((totalPaid / totalValue) * 100) : 0,
    quotasCount: sorted.length,
    paidQuotasCount: sorted.length - unpaid.length - cancelledCount,
    cancelledQuotasCount: cancelledCount,
    termination: terminated && contract.termination ? {
      type: contract.termination.type,
      date: contract.termination.date || null,
      reason: contract.termination.reason || '',
      paidAmount: contract.termination.paidAmount || 0,
      refundAmount: contract.termination.refundAmount || 0,
      retainedAmount: contract.termination.retainedAmount || 0,
    } : null,
    nextQuota: next ? {
      id: String(next._id),
      number: next.number,
      type: next.type,
      label: quotaLabel(next),
      dueDate: next.dueDate || null,
      value: next.value || 0,
      pending: quotaPendingAmount(next),
      overdue: isQuotaOverdue(next, now, rules),
    } : null,
    overdueCount: overdue.length,
    overdueAmount: overdue.reduce((sum, q) => sum + quotaPendingAmount(q), 0),
    daysOverdue,
    status,
    breakdown: {
      initial: breakdownOf(sorted.filter((q) => q.type === 'inicial')),
      normal: breakdownOf(sorted.filter((q) => q.type !== 'inicial')),
    },
    quotas: sorted.map((q) => {
      const state = quotaState(q, now, rules);
      return {
        id: String(q._id),
        number: q.number,
        type: q.type,
        label: quotaLabel(q),
        dueDate: q.dueDate || null,
        value: q.value || 0,
        paid: quotaPaidAmount(q),
        pending: quotaPendingAmount(q),
        paymentDate: q.paymentDate || null,
        state,
        stateLabel: QUOTA_STATE_LABELS[state],
        ...(q.concept ? { concept: q.concept } : {}),
      };
    }),
    statementUrl: publicLinkUrl('statement', contractId, apiUrl),
    excelUrl: publicLinkUrl('statement-excel', contractId, apiUrl),
    generatedAt: now,
  };
};

/**
 * Adds `lateInterest` to a summary: the arrears interest «a hoy» as the project settles it, apart
 * from the capital balance (planes/2026-12-11-liquidacion-intereses-por-proyecto.md): `total` is what
 * is owed today, once the interest the payments already covered is taken off (`accrued` − `paid`).
 * The quotas are read again from the database, paid ones included. Never fails the statement: when it
 * cannot be computed it is left out (null).
 */
export const withLateInterest = async (summary, contract, _quotas, { now = new Date() } = {}) => {
  try {
    const late = await contractLateInterest(contract, { now });
    summary.lateInterest = { ...late, rows: late.rows.map((row) => ({ ...row, quotaId: String(row.quotaId), label: quotaLabel(row) })) };
  } catch (error) {
    console.error('[LATE_INTEREST] Could not compute the late interest of contract', String(contract._id), error.message);
    summary.lateInterest = null;
  }
  return summary;
};

/**
 * Loads a contract with its quotas and builds the summary. `filter` must carry
 * the scope of the caller (tenantId and companyId, or the portal client); a
 * contract outside it is not found.
 */
export const loadStatement = async (filter, { now, apiUrl } = {}) => {
  const contract = await Contract.findOne(filter).populate('client').populate('lot');
  if (!contract) return null;

  const [quotas, company] = await Promise.all([
    Quota.find({ contract: contract._id, tenantId: contract.tenantId, companyId: contract.companyId }),
    Company.findById(contract.companyId),
  ]);

  return {
    contract,
    client: contract.client,
    company,
    quotas,
    summary: await withLateInterest(buildStatementSummary(contract, quotas, { now, apiUrl, projectName: company?.name }), contract, quotas, { now }),
  };
};

/**
 * Company-wide overdue figures with the same rule as the summary.
 */
export const getCompanyOverdueStats = async (tenantId, companyId, now = new Date()) => {
  const [row] = await Quota.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(String(tenantId)),
        companyId: new mongoose.Types.ObjectId(String(companyId)),
        status: { $nin: SETTLED_QUOTA_STATUSES },
        dueDate: { $lt: overdueCutoff(now, graceRules(companyId)) },
      },
    },
    { $addFields: { pending: { $subtract: [{ $ifNull: ['$value', 0] }, { $ifNull: ['$amountPaid', 0] }] } } },
    { $match: { pending: { $gt: 0 } } },
    { $group: { _id: null, quotas: { $sum: 1 }, amount: { $sum: '$pending' }, contracts: { $addToSet: '$contract' } } },
  ]);
  return {
    overdueQuotas: row?.quotas || 0,
    overdueAmount: row?.amount || 0,
    overdueContracts: row?.contracts?.length || 0,
  };
};

/**
 * The data the PDF generator expects, taken from the summary. The inmobiliaria issues the
 * document (`issuer`); the project is where the property is.
 */
export const toStatementPdfData = async ({ contract, client, company, summary }) => ({
  title: statementTitle(contract.lot, company),
  contractId: contract._id,
  issuer: await issuerOf(company),
  projectName: company?.name || '',
  lotInfo: summary.lotLabel,
  client: {
    name: client?.name || '',
    idNumber: documentLabel(client),
    phone: client?.phone || '',
    email: client?.email || '',
  },
  summary,
});
