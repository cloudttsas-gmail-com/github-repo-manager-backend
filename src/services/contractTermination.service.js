import mongoose from 'mongoose';
import Contract, { CONTRACT_TERMINATED, NOT_TERMINATED, TERMINATION_TYPES } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED, SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import Lot from '../models/Lot.js';
import Client from '../models/Client.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import Commission from '../models/Commission.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { parseBusinessDate } from '../utils/dates.js';
import { escapeRegex } from '../utils/regex.js';
import { bogotaDay, lotLabel, quotaPaidAmount, quotaPendingAmount } from './statementSummary.service.js';
import { terminationInputSchema } from '../validators/contract.validators.js';
import { differs, loadCompanyClauses, terminationProposal } from './contractClauses.service.js';
import { buildRefund } from './contractRefund.service.js';

/**
 * «Terminar contrato» (desistimiento, incumplimiento or mutuo acuerdo) and the historical load of
 * terminated contracts. Spec: planes/2026-12-11-importacion-marbella-terminaciones-asesores.md (1).
 *
 * Effects of a termination, all in one transaction: the contract becomes TERMINADO with its
 * `termination` and a `termination` entry in planHistory; its unpaid quotas are cancelled
 * ('anulada', keeping what was paid on them); payments and receipts are not touched; the lot is
 * available again (the contract keeps pointing at it, which is the lot's history); the notices
 * still queued for the contract are skipped; and the audit log records it.
 */

/** Contract statuses that are a sale: sold in Operix (ACTIVO) or imported as signed. */
export const TERMINABLE_STATUSES = ['ACTIVO', 'FIRMADO', 'FIRMADO SOLO RL'];

export const TERMINATION_TYPE_LABELS = {
  desistimiento: 'Desistimiento del comprador',
  incumplimiento: 'Terminación por incumplimiento',
  mutuo_acuerdo: 'Mutuo acuerdo',
  fallecimiento: 'Fallecimiento del comprador',
};

const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial', 'agent'];
const toId = (value) => new mongoose.Types.ObjectId(String(value));

export const isTerminable = (status) => TERMINABLE_STATUSES.includes(String(status || 'ACTIVO').trim().toUpperCase());

/** Refuses any change on a terminated contract (payments, plan, legal records). */
export const assertContractOpen = (contract, message = 'Este contrato está terminado: ya no se puede cambiar.') => {
  if (contract?.status === CONTRACT_TERMINATED) throw new AppError(message, 400);
};

/** Throws when the quota's contract was terminated (its quotas are cancelled). */
export const assertQuotaOpen = async (quota, message) => {
  if (!quota) return;
  if (quota.status === QUOTA_CANCELLED) throw new AppError(message, 400);
  const contract = await Contract.findById(quota.contract).select('status').lean();
  assertContractOpen(contract, message);
};

/**
 * Checks and normalizes the data of a termination. The date cannot be in the future nor before
 * the contract date; amounts default to 0.
 */
export const parseTermination = (input = {}, { contractDate, now = new Date() } = {}) => {
  const parsed = terminationInputSchema.safeParse(input || {});
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message || 'Datos de la terminación no válidos', 400);
  const data = parsed.data;
  const date = parseBusinessDate(data.date instanceof Date ? data.date : String(data.date), null);
  if (!date) throw new AppError('La fecha de la terminación no es válida', 400);
  if (bogotaDay(date) > bogotaDay(now)) throw new AppError('La fecha de la terminación no puede ser futura', 400);
  if (contractDate && bogotaDay(date) < bogotaDay(contractDate)) {
    throw new AppError('La fecha de la terminación no puede ser anterior a la fecha del contrato', 400);
  }
  return {
    type: data.type,
    date,
    reason: data.reason,
    refundAmount: data.refundAmount ?? 0,
    retainedAmount: data.retainedAmount ?? 0,
    // Whether the amounts were typed (a «Terminar contrato» without them takes the proposal)
    amountsGiven: { refund: data.refundAmount !== undefined, retained: data.retainedAmount !== undefined },
    ...(data.observations ? { observations: data.observations } : {}),
    ...(data.adjustmentReason ? { adjustmentReason: data.adjustmentReason } : {}),
    ...(data.type === 'fallecimiento' && data.heirsNote ? { heirsNote: data.heirsNote } : {}),
  };
};

/**
 * Applies the project clauses to a termination: the proposal (retained = percent × contract value,
 * never more than paid; refund = paid − retained) fills the amounts not typed, and typed amounts that
 * differ from it need a reason. Proposed and final amounts are both kept.
 */
export const applyClauses = (input, { contract, paidAmount, clauses }) => {
  const proposal = terminationProposal({ type: input.type, contract, paidAmount, clauses });
  const { amountsGiven, ...termination } = input;
  // A project without that clause: the amounts as typed (missing = 0), as before the clauses
  if (!proposal.applies) {
    const rest = { ...termination };
    delete rest.adjustmentReason;
    return rest;
  }
  const retainedAmount = amountsGiven.retained ? input.retainedAmount : proposal.retainedAmount;
  const refundAmount = amountsGiven.refund ? input.refundAmount : Math.max(0, paidAmount - retainedAmount);
  const adjusted = differs(retainedAmount, proposal.retainedAmount) || differs(refundAmount, proposal.refundAmount);
  if (adjusted && !termination.adjustmentReason) {
    throw new AppError('Los valores no son los que propone Operix con las cláusulas del proyecto: escribe el motivo del ajuste', 400);
  }
  const { adjustmentReason, ...rest } = termination;
  return {
    ...rest,
    retainedAmount,
    refundAmount,
    retentionPercent: proposal.percent,
    retentionBase: proposal.base,
    proposedRetainedAmount: proposal.retainedAmount,
    proposedRefundAmount: proposal.refundAmount,
    ...(adjusted ? { adjustmentReason } : {}),
  };
};

const money = (value) => `$${Math.round(Number(value) || 0).toLocaleString('es-CO')}`;
const displayDate = (date) => {
  const [y, m, d] = bogotaDay(date).split('-');
  return `${d}/${m}/${y}`;
};

const historyEntry = (termination) => ({
  kind: 'termination',
  summary: `${TERMINATION_TYPE_LABELS[termination.type]} el ${displayDate(termination.date)}: pagado ${money(termination.paidAmount)}, `
    + `a devolver ${money(termination.refundAmount)}, retenido ${money(termination.retainedAmount)}`,
  changes: {
    type: termination.type,
    cancelledQuotas: termination.cancelledQuotas,
    cancelledAmount: termination.cancelledAmount,
    previousStatus: termination.previousStatus,
    ...(termination.historical ? { historical: true } : {}),
  },
  reason: termination.reason,
  documentUrl: termination.documentUrl,
  recordedBy: termination.recordedBy,
  recordedByName: termination.recordedByName,
  recordedByRole: termination.recordedByRole,
  recordedAt: termination.recordedAt,
});

/** Runs `fn` inside the caller's transaction or in a new one. */
const inTransaction = async (session, fn) => {
  if (session) return fn(session);
  const own = await mongoose.startSession();
  try {
    let result;
    await own.withTransaction(async () => { result = await fn(own); });
    return result;
  } finally {
    await own.endSession();
  }
};

/**
 * «Terminar contrato»: ends a sold or signed contract and frees its lot. See the effects above.
 * Returns { contract, lot, cancelledQuotas }.
 */
export const terminateContract = async ({ contractId, tenantId, companyId, body = {}, file, req }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  if (contract.status === CONTRACT_TERMINATED) throw new AppError('Este contrato ya está terminado', 409);
  if (!isTerminable(contract.status)) {
    throw new AppError(`Solo se puede terminar un contrato vendido o firmado; este está «${contract.status}»`, 400);
  }
  const input = parseTermination(body, { contractDate: contract.contractDate || contract.createdAt });
  const clauses = await loadCompanyClauses({ tenantId, companyId });

  // A reported payment would be applied to cancelled quotas: it is reviewed first
  const pendingReports = await PaymentAttempt.countDocuments({ contractId: contract._id, tenantId, companyId, status: 'PENDIENTE' });
  if (pendingReports > 0) {
    throw new AppError('El contrato tiene pagos reportados sin revisar. Apruébalos o recházalos antes de terminarlo.', 409);
  }

  let documentUrl;
  if (file) {
    const { uploadToR2 } = await import('../utils/storage.js');
    documentUrl = await uploadToR2(file, 'contracts');
  }

  return inTransaction(null, async (session) => {
    const quotas = await Quota.find({ contract: contract._id, tenantId, companyId }).session(session);
    const unpaid = quotas.filter((q) => !SETTLED_QUOTA_STATUSES.includes(q.status));
    const lot = await Lot.findOne({ _id: contract.lot, tenantId, companyId }).session(session);

    const paidAmount = quotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    const withClauses = applyClauses(input, { contract, paidAmount, clauses });
    const refund = buildRefund({ amount: withClauses.refundAmount, terminationDate: withClauses.date, contract, clauses });
    const termination = {
      ...withClauses,
      ...(refund ? { refund } : {}),
      paidAmount,
      cancelledQuotas: unpaid.length,
      cancelledAmount: unpaid.reduce((sum, q) => sum + quotaPendingAmount(q), 0),
      previousStatus: contract.status || 'ACTIVO',
      previousLotStatus: lot?.status,
      ...(documentUrl ? { documentUrl } : {}),
      recordedBy: req?.user?.userId,
      recordedByName: req?.user?.fullName,
      recordedByRole: req?.user?.role,
      recordedAt: new Date(),
    };

    // Claimed on its current status: a second request finds it terminated and changes nothing
    const updated = await Contract.findOneAndUpdate(
      { _id: contract._id, tenantId, companyId, status: contract.status },
      { $set: { status: CONTRACT_TERMINATED, termination }, $push: { planHistory: historyEntry(termination) } },
      { new: true, session, runValidators: true },
    );
    if (!updated) throw new AppError('Este contrato ya está terminado', 409);

    if (unpaid.length > 0) {
      await Quota.updateMany(
        { _id: { $in: unpaid.map((q) => q._id) }, tenantId, companyId },
        { $set: { status: QUOTA_CANCELLED } },
        { session },
      );
    }

    // The lot is free again, unless another contract in force still holds it
    let freedLot = lot;
    const otherSale = lot && await Contract.exists({ lot: lot._id, _id: { $ne: contract._id }, status: NOT_TERMINATED }).session(session);
    if (lot && !lot.isDeleted && !otherSale) {
      freedLot = await Lot.findOneAndUpdate(
        { _id: lot._id, tenantId, companyId },
        {
          $set: { status: 'disponible' },
          $unset: { reservedAt: 1, expiresAt: 1, reservationBy: 1, reservationDetails: 1, reservationAmount: 1, sellerId: 1 },
        },
        { new: true, session },
      );
    }

    await ScheduledNotice.updateMany(
      { contractId: contract._id, status: 'queued' },
      { $set: { status: 'skipped', skipReason: 'contract_terminated', sentAt: null } },
      { session },
    );

    // The seller keeps what was already earned (available, filed, approved, paid); only the
    // installments whose milestone was not reached yet are cancelled, since those quotas are gone
    const commissions = await Commission.find({ contractId: contract._id, tenantId, companyId }).session(session);
    let cancelledCommissionInstallments = 0;
    let cancelledCommissionAmount = 0;
    for (const commission of commissions) {
      let changed = false;
      for (const installment of commission.installments) {
        if (installment.status !== 'PENDING') continue;
        installment.status = 'CANCELLED';
        installment.history.push({ action: 'CANCELLED', at: new Date(), by: req?.user?._id, note: 'Contrato terminado' });
        cancelledCommissionInstallments += 1;
        cancelledCommissionAmount += installment.amount || 0;
        changed = true;
      }
      if (changed) await commission.save({ session });
    }

    await logAudit(req, {
      action: 'TERMINATE_CONTRACT',
      module: 'CONTRACTS',
      targetId: contract._id,
      details: {
        type: termination.type,
        date: bogotaDay(termination.date),
        reason: termination.reason,
        lotId: String(contract.lot),
        clientId: String(contract.client),
        paidAmount: termination.paidAmount,
        refundAmount: termination.refundAmount,
        retainedAmount: termination.retainedAmount,
        proposedRefundAmount: termination.proposedRefundAmount,
        proposedRetainedAmount: termination.proposedRetainedAmount,
        retentionPercent: termination.retentionPercent,
        ...(termination.adjustmentReason ? { adjustmentReason: termination.adjustmentReason } : {}),
        ...(termination.refund?.deadline ? { refundDeadline: bogotaDay(termination.refund.deadline) } : {}),
        cancelledQuotas: termination.cancelledQuotas,
        cancelledAmount: termination.cancelledAmount,
        previousStatus: termination.previousStatus,
        previousLotStatus: termination.previousLotStatus,
        lotFreed: Boolean(freedLot && freedLot.status === 'disponible'),
        cancelledCommissionInstallments,
        cancelledCommissionAmount,
        ...(documentUrl ? { documentUrl } : {}),
      },
      session,
    });

    return { contract: updated, lot: freedLot, cancelledQuotas: unpaid.length, cancelledCommissionInstallments };
  });
};

const IMPORT_CONTRACT_FIELDS = [
  'totalValue', 'negotiation', 'appendix', 'initialQuotaPercentage', 'initialQuotasCount', 'installmentsCount',
  'installmentValue', 'paymentDay', 'bonus', 'bonusValue', 'commercial', 'juridicalRequirement', 'observations',
  'excelRowId', 'legalStatus', 'recaudadoSiigo2024', 'recaudadoSiigo2025',
];

const IMPORT_QUOTA_FIELDS = ['_id', 'paymentMethod', 'paymentBank', 'paymentObservations', 'receiptNumber', 'receiptUrl', 'excelRowId'];

/**
 * Historical load (DESISTIMIENTOS sheet): creates a contract that is already TERMINADO on a lot,
 * without changing the lot's current status (it may be available or sold to someone else today).
 * Paid quotas stay 'pagado'; the rest are created cancelled. It creates no payments: the importer
 * creates them for the paid quotas (with their receipts), passing each quota's _id and receipt.
 *
 * @param {Object} args
 * @param {Object} args.contract  Contract data (whitelisted fields, contractDate, startDate, sellerId, status before ending)
 * @param {Object} args.termination  { type, date, reason, refundAmount, retainedAmount, observations }
 * @param {Array}  [args.quotas]  [{ type: 'inicial'|'normal', number, value, amountPaid, dueDate, paymentDate, _id?, receiptNumber?, receiptUrl?, paymentMethod?, ... }]
 * @param {Object} [args.session]  Mongo session of the importer's transaction
 * @param {Object} [args.req]  Request of the importer, for the author and the audit log
 * @param {Object} [args.previousRefund]  Refund of the historical contract this one replaces (its payments are kept)
 */
export const importTerminatedContract = async ({
  tenantId, companyId, lotId, clientId, contract: data = {}, termination: terminationInput, quotas = [], session, req, previousRefund,
}) => {
  const contractDate = data.contractDate ? parseBusinessDate(data.contractDate, null) : null;
  const input = parseTermination(terminationInput, { contractDate });
  delete input.amountsGiven;
  const clauses = await loadCompanyClauses({ tenantId, companyId });

  if (!mongoose.isValidObjectId(lotId)) throw new AppError('Lote no encontrado', 404);
  if (!mongoose.isValidObjectId(clientId)) throw new AppError('Cliente no encontrado', 404);

  return inTransaction(session, async (tx) => {
    const lot = await Lot.findOne({ _id: lotId, tenantId, companyId }).session(tx);
    if (!lot) throw new AppError('Lote no encontrado', 404);
    const client = await Client.findOne({ _id: clientId, tenantId, companyId }).session(tx);
    if (!client) throw new AppError('Cliente no encontrado', 404);

    const quotaDocs = (quotas || []).map((q) => {
      const value = Number(q.value) || 0;
      const amountPaid = Math.max(0, Number(q.amountPaid) || 0);
      return {
        tenantId,
        companyId,
        type: q.type === 'inicial' ? 'inicial' : 'normal',
        number: Number(q.number) || 0,
        value,
        amountPaid,
        dueDate: q.dueDate ? parseBusinessDate(q.dueDate, null) : undefined,
        ...(q.paymentDate ? { paymentDate: parseBusinessDate(q.paymentDate, null) } : {}),
        // The importer gives the paid quotas their id, receipt and payment data (its payments point at them)
        ...Object.fromEntries(IMPORT_QUOTA_FIELDS.filter((key) => q[key] !== undefined).map((key) => [key, q[key]])),
        status: value > 0 && amountPaid >= value ? 'pagado' : QUOTA_CANCELLED,
      };
    });

    const fields = Object.fromEntries(IMPORT_CONTRACT_FIELDS.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]));
    const paidAmount = quotaDocs.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    // Imported amounts stay exactly as in the file; the clauses only leave their proposal next to them
    const proposal = terminationProposal({ type: input.type, contract: { totalValue: data.totalValue }, paidAmount, clauses });
    const imported = { ...input };
    delete imported.adjustmentReason;
    const refund = buildRefund({ amount: input.refundAmount, terminationDate: input.date, contract: {}, clauses });
    // A replaced historical contract keeps the refund payments the team had recorded on it
    if (refund && previousRefund?.payments?.length) {
      refund.payments = previousRefund.payments;
      refund.paidAmount = Math.min(refund.amount, previousRefund.paidAmount || 0);
      if (refund.amount - refund.paidAmount < 0.5) refund.settledAt = previousRefund.settledAt || new Date();
    }
    const termination = {
      ...imported,
      ...(proposal.applies ? {
        retentionPercent: proposal.percent,
        retentionBase: proposal.base,
        proposedRetainedAmount: proposal.retainedAmount,
        proposedRefundAmount: proposal.refundAmount,
      } : {}),
      ...(refund ? { refund } : {}),
      paidAmount,
      cancelledQuotas: quotaDocs.filter((q) => q.status === QUOTA_CANCELLED).length,
      cancelledAmount: quotaDocs.filter((q) => q.status === QUOTA_CANCELLED).reduce((sum, q) => sum + Math.max(0, q.value - q.amountPaid), 0),
      previousStatus: data.status ? String(data.status) : 'FIRMADO',
      previousLotStatus: lot.status,
      historical: true,
      recordedBy: req?.user?.userId,
      recordedByName: req?.user?.fullName,
      recordedByRole: req?.user?.role,
      recordedAt: new Date(),
    };

    const [created] = await Contract.create([{
      ...fields,
      tenantId,
      companyId,
      client: client._id,
      lot: lot._id,
      ...(contractDate ? { contractDate } : {}),
      ...(data.startDate ? { startDate: parseBusinessDate(data.startDate, null) } : {}),
      ...(mongoose.isValidObjectId(data.sellerId) ? { sellerId: data.sellerId } : {}),
      status: CONTRACT_TERMINATED,
      termination,
      planHistory: [historyEntry(termination)],
    }], { session: tx });

    if (quotaDocs.length > 0) {
      await Quota.insertMany(quotaDocs.map((q) => ({ ...q, contract: created._id })), { session: tx });
    }

    if (req) {
      await logAudit(req, {
        action: 'IMPORT_TERMINATED_CONTRACT',
        module: 'CONTRACTS',
        targetId: created._id,
        details: { lotId: String(lot._id), clientId: String(client._id), type: termination.type, date: bogotaDay(termination.date) },
        session: tx,
      });
    }
    return created;
  });
};

const terminatedRow = (contract) => ({
  _id: String(contract._id),
  clientId: contract.client?._id ? String(contract.client._id) : null,
  clientName: contract.client?.name || '',
  clientIdNumber: contract.client?.idNumber || '',
  lotId: contract.lot?._id ? String(contract.lot._id) : null,
  lotLabel: contract.lot?._id ? lotLabel(contract.lot) : '',
  lotStatus: contract.lot?.status || null,
  contractDate: contract.contractDate || null,
  totalValue: contract.totalValue || 0,
  termination: contract.termination || null,
});

/**
 * Terminated contracts of the project, latest termination first. Sellers only see their own sales.
 * Filters: `type`, `from`/`to` (termination date, YYYY-MM-DD), `search` (buyer name or id number), `lotId`.
 */
export const listTerminatedContracts = async ({ tenantId, companyId, user = {}, query = {} }) => {
  const match = { tenantId: toId(tenantId), companyId: toId(companyId), status: CONTRACT_TERMINATED };
  if (TERMINATION_TYPES.includes(query.type)) match['termination.type'] = query.type;
  if (SELLER_ROLES.includes(user.role)) match.sellerId = toId(user.userId);
  if (mongoose.isValidObjectId(query.lotId)) match.lot = toId(query.lotId);
  const from = query.from ? parseBusinessDate(String(query.from), null) : null;
  const to = query.to ? parseBusinessDate(String(query.to), null) : null;
  if (from || to) {
    match['termination.date'] = {};
    if (from) match['termination.date'].$gte = new Date(`${bogotaDay(from)}T00:00:00-05:00`);
    if (to) match['termination.date'].$lte = new Date(`${bogotaDay(to)}T23:59:59.999-05:00`);
  }
  if (query.search && String(query.search).trim()) {
    const pattern = escapeRegex(String(query.search).trim());
    const clients = await Client.find({
      tenantId, companyId, $or: [{ name: { $regex: pattern, $options: 'i' } }, { idNumber: { $regex: pattern, $options: 'i' } }],
    }).distinct('_id');
    match.client = { $in: clients };
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  const [total, contracts] = await Promise.all([
    Contract.countDocuments(match),
    Contract.find(match)
      .sort({ 'termination.date': -1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('client', 'name idNumber')
      .populate('lot', 'stage manzana lotNumber nomenclature propertyType status')
      .lean(),
  ]);
  return {
    data: contracts.map(terminatedRow),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};

/** The terminated contracts of a lot (its history), for the lot record. Sellers only see their own. */
export const lotTerminationHistory = async ({ lotId, tenantId, user = {} }) => {
  const match = { lot: lotId, tenantId, status: CONTRACT_TERMINATED };
  if (SELLER_ROLES.includes(user.role)) match.sellerId = user.userId;
  const contracts = await Contract.find(match)
    .sort({ 'termination.date': -1 })
    .populate('client', 'name idNumber')
    .select('client lot contractDate totalValue termination sellerId')
    .lean();
  return contracts.map((c) => ({
    _id: String(c._id),
    clientId: c.client?._id ? String(c.client._id) : null,
    clientName: c.client?.name || '',
    clientIdNumber: c.client?.idNumber || '',
    contractDate: c.contractDate || null,
    totalValue: c.totalValue || 0,
    termination: c.termination || null,
  }));
};

/** Lot ids of the project with at least one terminated contract, with how many. */
export const lotsWithTerminations = async ({ tenantId, companyId }) => {
  const rows = await Contract.aggregate([
    { $match: { tenantId: toId(tenantId), companyId: toId(companyId), status: CONTRACT_TERMINATED } },
    { $group: { _id: '$lot', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.count]));
};
