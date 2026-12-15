import mongoose from 'mongoose';
import Contract, { CONTRACT_TERMINATED, isContractClosed } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import { quotaPaidAmount, quotaPendingAmount, isOverdueAt } from './statementSummary.service.js';
import { graceRules } from './businessCalendar.service.js';
import { overdueCutoff } from '../utils/businessDays.js';

/**
 * One rule for the money of a project, used by Inicio, Cartera, Clientes, the financial report,
 * the advisor report and the statement:
 *
 * - **Paid** by a contract (`contractPaid`): what its quotas hold (partial payments included), or
 *   what Siigo recorded for 2024 and 2025 when that is more. The statement already worked this way.
 * - **Collected** in a period (the ledger): each quota's paid money, dated by the approved payments
 *   that put it there (`PaymentAttempt.quotas`, by `fechaPago` and bank). Money a quota holds that
 *   no payment explains (data migrated or imported before payments were recorded) counts on the
 *   quota's own payment date, and Siigo's extra money has no date. So the ledger always adds up to
 *   what the quotas hold, and a payment split over two months counts in each month.
 * - **Balance**: value of the contracts in force minus what they paid, split into overdue,
 *   not yet due and with no quota behind it (a plan that does not reach the contract value).
 */

const toId = (id) => new mongoose.Types.ObjectId(String(id));

/** What Siigo recorded as collected for a contract in previous years. */
export const siigoPaid = (contract) => (contract?.recaudadoSiigo2024 || 0) + (contract?.recaudadoSiigo2025 || 0);

/** What a contract paid: its quotas, or Siigo's figure when that is more (as the statement shows it). */
export const contractPaid = (contract, quotas) => {
  const fromQuotas = quotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
  return Math.max(fromQuotas, siigoPaid(contract));
};

/** The contracts a figure reads: the project's, or only a seller's own. */
const contractFilter = ({ tenantId, companyId, sellerId, contractIds }) => {
  const filter = { tenantId: toId(tenantId), companyId: toId(companyId) };
  if (sellerId) filter.sellerId = toId(sellerId);
  if (contractIds) filter._id = { $in: contractIds.map(toId) };
  return filter;
};

const QUOTA_FIELDS = 'contract companyId type number value amountPaid status dueDate paymentDate paymentBank';

/**
 * The money each contract holds, dated. Returns the contracts read and the ledger entries:
 * { contract, quota, quotaType, amount, date (null when unknown), bank, source }, where source is
 * 'payment' (an approved payment), 'quota' (money on a quota no payment explains) or 'siigo'.
 */
export const collectionLedger = async (scope) => {
  const contracts = await Contract.find(contractFilter(scope))
    .select('_id status totalValue sellerId client createdAt recaudadoSiigo2024 recaudadoSiigo2025').lean();
  const ids = contracts.map((c) => c._id);
  const [quotas, payments] = await Promise.all([
    Quota.find({ contract: { $in: ids } }).select(QUOTA_FIELDS).lean(),
    PaymentAttempt.find({ contractId: { $in: ids }, status: 'APROBADO', 'quotas.0': { $exists: true } })
      .select('contractId quotas fechaPago createdAt banco dateUnknown source').sort({ fechaPago: 1, createdAt: 1 }).lean(),
  ]);

  // The approved payments' parts, by quota, in date order
  const partsByQuota = new Map();
  for (const payment of payments) {
    const date = payment.dateUnknown ? null : (payment.fechaPago || payment.createdAt || null);
    for (const part of payment.quotas) {
      if (!part.amount || part.amount <= 0) continue;
      const key = String(part.quotaId);
      if (!partsByQuota.has(key)) partsByQuota.set(key, []);
      partsByQuota.get(key).push({ amount: part.amount, date, bank: payment.banco || null, source: payment.source === 'siigo' ? 'siigo' : 'payment' });
    }
  }

  const quotasByContract = new Map(ids.map((id) => [String(id), []]));
  const entries = [];
  for (const q of quotas) {
    quotasByContract.get(String(q.contract))?.push(q);
    let left = quotaPaidAmount(q);
    if (left <= 0) continue;
    // A payment's part never counts beyond what the quota holds today (an edit or a reversal lowers it)
    for (const part of partsByQuota.get(String(q._id)) || []) {
      if (left <= 0) break;
      const amount = Math.min(part.amount, left);
      entries.push({ contract: q.contract, quota: q._id, quotaType: q.type, amount, date: part.date, bank: part.bank, source: part.source });
      left -= amount;
    }
    if (left > 0) {
      entries.push({ contract: q.contract, quota: q._id, quotaType: q.type, amount: left, date: q.paymentDate || null, bank: q.paymentBank || null, source: 'quota' });
    }
  }

  // Siigo's money beyond the quotas has no date of its own
  for (const contract of contracts) {
    const contractQuotas = quotasByContract.get(String(contract._id)) || [];
    const fromQuotas = contractQuotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    const extra = siigoPaid(contract) - fromQuotas;
    if (extra > 0) entries.push({ contract: contract._id, quota: null, quotaType: null, amount: extra, date: null, bank: 'Siigo', source: 'siigo' });
  }

  return { contracts, quotas, quotasByContract, entries };
};

/** Money of the entries dated in [from, to). */
export const collectedBetween = (entries, from, to) => entries.reduce(
  (sum, e) => (e.date && e.date >= from && e.date < to ? sum + e.amount : sum), 0,
);

/** Money of the entries dated in [from, to), by bank (largest first). */
export const collectedByBank = (entries, from, to) => {
  const banks = new Map();
  for (const e of entries) {
    if (!e.date || e.date < from || e.date >= to) continue;
    const bank = e.bank || 'Efectivo / No especificado';
    const row = banks.get(bank) || { bank, amount: 0, count: 0 };
    row.amount += e.amount;
    row.count += 1;
    banks.set(bank, row);
  }
  return [...banks.values()].sort((a, b) => b.amount - a.amount);
};

/**
 * The balance of one contract and its split: overdue, not yet due (with its number of quotas) and
 * unscheduled (balance no quota covers: the plan must be completed). `siigoNotOnQuotas` is Siigo
 * money the quotas don't show yet (their pending amounts add up to more than the balance).
 */
export const contractBalance = (contract, quotas, now = new Date()) => {
  const cutoff = overdueCutoff(now, graceRules(contract.companyId || quotas[0]?.companyId));
  const totalValue = contract.totalValue || quotas.reduce((sum, q) => sum + (q.value || 0), 0);
  const paid = contractPaid(contract, quotas);
  const balance = Math.max(0, totalValue - paid);
  let overdue = 0;
  let upcoming = 0;
  let upcomingQuotas = 0;
  for (const q of quotas) {
    const pending = quotaPendingAmount(q);
    if (pending <= 0) continue;
    if (isOverdueAt(q, cutoff)) overdue += pending;
    else {
      upcoming += pending;
      upcomingQuotas += 1;
    }
  }
  const scheduled = overdue + upcoming;
  return {
    totalValue,
    paid,
    balance,
    overdue,
    upcoming,
    upcomingQuotas,
    // Below $1 it is rounding, not a missing quota
    unscheduled: balance > scheduled + 1 ? balance - scheduled : 0,
    siigoNotOnQuotas: scheduled > balance + 1 ? scheduled - balance : 0,
  };
};

/** Balance figures of the contracts in force (terminated ones owe nothing), added up. */
export const portfolioFigures = ({ contracts, quotasByContract }, now = new Date()) => {
  const result = {
    contracts: 0, totalValue: 0, paid: 0, balance: 0, overdue: 0, upcoming: 0, unscheduled: 0,
    siigoNotOnQuotas: 0, incompletePlans: 0, upcomingQuotas: 0,
  };
  for (const contract of contracts) {
    if (contract.status === CONTRACT_TERMINATED) continue;
    const figures = contractBalance(contract, quotasByContract.get(String(contract._id)) || [], now);
    result.contracts += 1;
    for (const key of ['totalValue', 'paid', 'balance', 'overdue', 'upcoming', 'unscheduled', 'siigoNotOnQuotas', 'upcomingQuotas']) {
      result[key] += figures[key];
    }
    if (figures.unscheduled > 0) result.incompletePlans += 1;
  }
  return result;
};

/**
 * Contracts in force whose quotas don't cover their balance: the plan has to be completed (Pendientes
 * › «Planes de pago incompletos»). Contracts with no quota at all are «sin plan» and stay apart.
 */
export const incompletePlans = ({ contracts, quotasByContract }, now = new Date()) => contracts
  .filter((contract) => !isContractClosed(contract) && (quotasByContract.get(String(contract._id)) || []).length > 0)
  .map((contract) => ({
    contract: contract._id,
    client: contract.client,
    createdAt: contract.createdAt,
    missing: contractBalance(contract, quotasByContract.get(String(contract._id)), now).unscheduled,
  }))
  .filter((row) => row.missing > 0);

/** Value of the quotas due in [from, to) (cancelled ones aside): the goal of the period. */
export const dueBetween = (quotas, from, to) => quotas.reduce(
  (sum, q) => (q.status !== QUOTA_CANCELLED && q.dueDate && q.dueDate >= from && q.dueDate < to ? sum + (q.value || 0) : sum), 0,
);

/** What is still unpaid of the quotas due in [from, to) (cancelled ones aside). */
export const unpaidOfDueBetween = (quotas, from, to) => quotas.reduce(
  (sum, q) => (q.dueDate && q.dueDate >= from && q.dueDate < to ? sum + quotaPendingAmount(q) : sum), 0,
);

/** Rounds money to whole pesos. */
export const pesos = (value) => Math.round(value || 0);
