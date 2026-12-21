import mongoose from 'mongoose';
import Contract, { CONTRACT_TERMINATED, isContractClosed } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED, SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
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

/** The ids of the contracts a figure reads, terminated ones included. */
export const contractIdsOf = async (scope) => (await Contract.find(contractFilter(scope)).select('_id').lean()).map((c) => c._id);

const QUOTA_FIELDS = 'contract companyId type number value amountPaid status dueDate paymentDate paymentBank';

const CONTRACT_FIELDS = '_id status totalValue sellerId client createdAt recaudadoSiigo2024 recaudadoSiigo2025';
const PAYMENT_FIELDS = 'contractId quotas fechaPago createdAt banco dateUnknown source';

/** The approved payments of some contracts that went to quotas, in date order. */
const approvedPayments = (match) => PaymentAttempt.find({ ...match, status: 'APROBADO', 'quotas.0': { $exists: true } })
  .select(PAYMENT_FIELDS).sort({ fechaPago: 1, createdAt: 1 }).lean();

/** The ledger entries of some quotas; `payments` are all the approved ones that touched them, in date order. */
const quotaEntries = (quotas, payments) => {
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

  const entries = [];
  for (const q of quotas) {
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
  return entries;
};

/**
 * The money each contract holds, dated. Returns the contracts read and the ledger entries:
 * { contract, quota, quotaType, amount, date (null when unknown), bank, source }, where source is
 * 'payment' (an approved payment), 'quota' (money on a quota no payment explains) or 'siigo'.
 */
export const collectionLedger = async (scope) => {
  const contracts = await Contract.find(contractFilter(scope)).select(CONTRACT_FIELDS).lean();
  const ids = contracts.map((c) => c._id);
  const [quotas, payments] = await Promise.all([
    Quota.find({ contract: { $in: ids } }).select(QUOTA_FIELDS).lean(),
    approvedPayments({ contractId: { $in: ids } }),
  ]);

  const quotasByContract = new Map(ids.map((id) => [String(id), []]));
  for (const q of quotas) quotasByContract.get(String(q.contract))?.push(q);
  const entries = quotaEntries(quotas, payments);

  // Siigo's money beyond the quotas has no date of its own
  for (const contract of contracts) {
    const contractQuotas = quotasByContract.get(String(contract._id)) || [];
    const fromQuotas = contractQuotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    const extra = siigoPaid(contract) - fromQuotas;
    if (extra > 0) entries.push({ contract: contract._id, quota: null, quotaType: null, amount: extra, date: null, bank: 'Siigo', source: 'siigo' });
  }

  return { contracts, quotas, quotasByContract, entries };
};

/**
 * The entries of `collectionLedger` dated in [from, to), reading only the quotas that got money then.
 * Inicio opens with this one: the whole ledger of a large project is several MB on every visit.
 */
export const periodEntries = async (contractIds, from, to) => {
  const range = { $gte: from, $lt: to };
  const inPeriod = await PaymentAttempt.distinct('quotas.quotaId', {
    contractId: { $in: contractIds },
    status: 'APROBADO',
    dateUnknown: { $ne: true },
    $or: [{ fechaPago: range }, { fechaPago: null, createdAt: range }],
  });
  const quotas = await Quota.find({ contract: { $in: contractIds }, $or: [{ _id: { $in: inPeriod } }, { paymentDate: range }] })
    .select(QUOTA_FIELDS).lean();
  // Every payment of those quotas, whatever its date: the earlier ones fill the quota first
  const payments = await approvedPayments({ contractId: { $in: contractIds }, 'quotas.quotaId': { $in: quotas.map((q) => q._id) } });
  return quotaEntries(quotas, payments).filter((e) => e.date && e.date >= from && e.date < to);
};

/** `dueBetween` of each period ([{ start, end }]) added up by the database, in the same order. */
export const dueByPeriod = (contractIds, periods) => Promise.all(periods.map(async ({ start, end }) => {
  const [row] = await Quota.aggregate([
    { $match: { contract: { $in: contractIds }, status: { $ne: QUOTA_CANCELLED }, dueDate: { $gte: start, $lt: end } } },
    { $group: { _id: null, value: { $sum: '$value' } } },
  ]);
  return row?.value || 0;
}));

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

/** What the balance of a contract needs from its quotas. `quotaTotalsByContract` gives the same from the database. */
const quotaTotals = (quotas, cutoff) => {
  const totals = { quotas: quotas.length, value: 0, paid: 0, overdue: 0, upcoming: 0, upcomingQuotas: 0 };
  for (const q of quotas) {
    totals.value += q.value || 0;
    totals.paid += quotaPaidAmount(q);
    const pending = quotaPendingAmount(q);
    if (pending <= 0) continue;
    if (isOverdueAt(q, cutoff)) totals.overdue += pending;
    else {
      totals.upcoming += pending;
      totals.upcomingQuotas += 1;
    }
  }
  return totals;
};
const NO_QUOTAS = quotaTotals([]);

const balanceOf = (contract, totals) => {
  const { overdue, upcoming, upcomingQuotas } = totals;
  const totalValue = contract.totalValue || totals.value;
  const paid = Math.max(totals.paid, siigoPaid(contract));
  const balance = Math.max(0, totalValue - paid);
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

/**
 * The balance of one contract and its split: overdue, not yet due (with its number of quotas) and
 * unscheduled (balance no quota covers: the plan must be completed). `siigoNotOnQuotas` is Siigo
 * money the quotas don't show yet (their pending amounts add up to more than the balance).
 */
export const contractBalance = (contract, quotas, now = new Date()) => balanceOf(
  contract, quotaTotals(quotas, overdueCutoff(now, graceRules(contract.companyId || quotas[0]?.companyId))),
);

/**
 * `quotaTotals` of every contract, added up by the database: a few numbers per contract instead of all
 * its quotas. The expressions are quotaPaidAmount, quotaPendingAmount and isOverdueAt
 * (statementSummary.service.js): change both together.
 */
const quotaTotalsByContract = async (contractIds, cutoff) => {
  const value = { $ifNull: ['$value', 0] };
  const amountPaid = { $ifNull: ['$amountPaid', 0] };
  const rows = await Quota.aggregate([
    { $match: { contract: { $in: contractIds } } },
    {
      $project: {
        contract: 1,
        value,
        paid: { $cond: [{ $and: [{ $eq: ['$status', 'pagado'] }, { $lte: [amountPaid, 0] }] }, value, amountPaid] },
        pending: { $cond: [{ $in: ['$status', SETTLED_QUOTA_STATUSES] }, 0, { $max: [0, { $subtract: [value, amountPaid] }] }] },
        // A quota with no date is never overdue (without one, the comparison alone would say it is)
        late: { $and: [{ $gt: ['$dueDate', null] }, { $lt: ['$dueDate', cutoff] }] },
      },
    },
    {
      $group: {
        _id: '$contract',
        quotas: { $sum: 1 },
        value: { $sum: '$value' },
        paid: { $sum: '$paid' },
        overdue: { $sum: { $cond: ['$late', '$pending', 0] } },
        upcoming: { $sum: { $cond: ['$late', 0, '$pending'] } },
        upcomingQuotas: { $sum: { $cond: [{ $and: [{ $not: ['$late'] }, { $gt: ['$pending', 0] }] }, 1, 0] } },
      },
    },
  ]);
  return new Map(rows.map(({ _id, ...totals }) => [String(_id), totals]));
};

/**
 * The contracts of a project (or a seller's own) with the totals of their quotas, for `portfolioFigures`
 * and `incompletePlans`. What Inicio and Pendientes read; the reports, which list payments, read the ledger.
 */
export const projectBalances = async (scope, now = new Date()) => {
  const contracts = await Contract.find(contractFilter(scope)).select(CONTRACT_FIELDS).lean();
  const totalsByContract = await quotaTotalsByContract(contracts.map((c) => c._id), overdueCutoff(now, graceRules(scope.companyId)));
  return { contracts, totalsByContract };
};

// The balance of a contract of `projectBalances` or of `collectionLedger`, and how many quotas it has
const balanceIn = ({ totalsByContract, quotasByContract }, contract, now) => {
  const id = String(contract._id);
  return totalsByContract
    ? balanceOf(contract, totalsByContract.get(id) || NO_QUOTAS)
    : contractBalance(contract, quotasByContract.get(id) || [], now);
};
const quotaCountIn = ({ totalsByContract, quotasByContract }, contract) => {
  const id = String(contract._id);
  return totalsByContract ? totalsByContract.get(id)?.quotas || 0 : (quotasByContract.get(id) || []).length;
};

/** Balance figures of the contracts in force (terminated ones owe nothing), added up. */
export const portfolioFigures = (source, now = new Date()) => {
  const result = {
    contracts: 0, totalValue: 0, paid: 0, balance: 0, overdue: 0, upcoming: 0, unscheduled: 0,
    siigoNotOnQuotas: 0, incompletePlans: 0, upcomingQuotas: 0,
  };
  for (const contract of source.contracts) {
    if (contract.status === CONTRACT_TERMINATED) continue;
    const figures = balanceIn(source, contract, now);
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
export const incompletePlans = (source, now = new Date()) => source.contracts
  .filter((contract) => !isContractClosed(contract) && quotaCountIn(source, contract) > 0)
  .map((contract) => ({
    contract: contract._id,
    client: contract.client,
    createdAt: contract.createdAt,
    missing: balanceIn(source, contract, now).unscheduled,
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
