import mongoose from 'mongoose';
import Contract, { CONTRACT_TERMINATED, NOT_TERMINATED } from '../models/Contract.js';
import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import Lot from '../models/Lot.js';
import AppError from '../utils/AppError.js';
import { authorIdOf, realRoleOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { parseBusinessDate } from '../utils/dates.js';
import { bogotaDay, lotLabel } from './statementSummary.service.js';
import { clauseBase, differs, loadCompanyClauses, roundPeso, transferFeeProposal } from './contractClauses.service.js';
import { isTerminable } from './contractTermination.service.js';
import { documentTypeOf } from '../utils/identityDocument.js';

/**
 * «Cambio de lote / traslado» (contract clause, Marbella 10ª): a contract in force moves to another
 * available lot of the same project with its quotas, payments, receipts and history. Optionally the
 * contract value changes (new price), and only if asked the unpaid ordinary quotas absorb the
 * difference. The administrative fee (project percentage × contract value, overridable with a
 * reason) is added as a charge the buyer owes: an extra quota with `concept: 'lot_transfer_fee'`,
 * and the contract value grows by it (`chargesTotal` keeps it apart from the price). The old lot is
 * available again and keeps the contract in its history; the new one is sold. Commissions are not
 * touched. All in one transaction, with an audit entry.
 */

const DAY = 24 * 60 * 60 * 1000;
const FEE_DUE_DAYS = 30;

const displayDate = (date) => bogotaDay(date).split('-').reverse().join('/');
const money = (value) => `$${Math.round(Number(value) || 0).toLocaleString('es-CO')}`;
const optionalNumber = (value, message) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new AppError(message, 400);
  return n;
};
const truthy = (value) => value === true || value === 'true' || value === '1' || value === 1;

/** Runs `fn` in a transaction. */
const inTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await fn(session); });
    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Spreads `delta` over the unpaid ordinary quotas that have received nothing (never a charge):
 * equal parts, the rounding on the last one. Returns the new values, or throws when it cannot.
 */
export const spreadDifference = (quotas, delta) => {
  const open = quotas
    .filter((q) => q.type !== 'inicial' && !q.concept && !SETTLED_QUOTA_STATUSES.includes(q.status) && !(q.amountPaid > 0))
    .sort((a, b) => (a.number || 0) - (b.number || 0));
  if (!open.length) throw new AppError('No hay cuotas ordinarias sin pagos para repartir la diferencia de valor', 400);
  const share = roundPeso(delta / open.length);
  const changes = open.map((q, i) => {
    const add = i === open.length - 1 ? delta - share * (open.length - 1) : share;
    return { _id: q._id, number: q.number, from: q.value || 0, to: (q.value || 0) + add };
  });
  if (changes.some((c) => c.to <= 0)) throw new AppError('Con el nuevo valor alguna cuota quedaría en cero o negativa: reestructura el plan después del traslado', 400);
  return changes;
};

/**
 * POST /api/contracts/:id/transfer-lot
 * body: { targetLotId, date?, reason, fee?, feeAdjustmentReason?, feeDueDate?, newTotalValue?, recomputeQuotas? }
 */
export const transferContractLot = async ({ contractId, tenantId, companyId, body = {}, req, now = new Date() }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  if (contract.status === CONTRACT_TERMINATED) throw new AppError('Este contrato está terminado: no se puede trasladar', 400);
  if (!isTerminable(contract.status)) {
    throw new AppError(`Solo se traslada un contrato vendido o firmado; este está «${contract.status}»`, 400);
  }

  if (!mongoose.isValidObjectId(body.targetLotId)) throw new AppError('Elige el lote al que pasa el contrato', 400);
  if (String(body.targetLotId) === String(contract.lot)) throw new AppError('El contrato ya está en ese lote', 400);
  const reason = String(body.reason || '').trim();
  if (!reason) throw new AppError('Escribe el motivo del traslado', 400);
  if (reason.length > 1000) throw new AppError('El motivo no puede pasar de 1000 caracteres', 400);

  const date = body.date ? parseBusinessDate(String(body.date), null) : parseBusinessDate(bogotaDay(now));
  if (!date) throw new AppError('La fecha del traslado no es válida', 400);
  if (bogotaDay(date) > bogotaDay(now)) throw new AppError('La fecha del traslado no puede ser futura', 400);
  const contractDate = contract.contractDate || contract.createdAt;
  if (contractDate && bogotaDay(date) < bogotaDay(contractDate)) throw new AppError('La fecha del traslado no puede ser anterior a la del contrato', 400);

  // Contract value: the price part may change; the charges already added stay
  const base = clauseBase(contract);
  const newBase = optionalNumber(body.newTotalValue, 'El nuevo valor del contrato debe ser un número');
  if (newBase !== undefined && !(newBase > 0)) throw new AppError('El nuevo valor del contrato debe ser mayor a 0', 400);
  const delta = newBase !== undefined ? newBase - base : 0;
  const recompute = truthy(body.recomputeQuotas) && Math.abs(delta) >= 0.5;

  // Fee: the project percentage of the value before the transfer, unless typed (then a reason)
  const clauses = await loadCompanyClauses({ tenantId, companyId });
  const proposal = transferFeeProposal({ contract, clauses });
  const typedFee = optionalNumber(body.fee, 'Los gastos del traslado deben ser un número');
  if (typedFee !== undefined && typedFee < 0) throw new AppError('Los gastos del traslado no pueden ser negativos', 400);
  const fee = typedFee !== undefined ? typedFee : proposal.fee;
  const feeAdjustmentReason = String(body.feeAdjustmentReason || '').trim();
  const feeAdjusted = proposal.applies && differs(fee, proposal.fee);
  if (feeAdjusted && !feeAdjustmentReason) {
    throw new AppError('Los gastos no son los que propone Operix con las cláusulas del proyecto: escribe el motivo del ajuste', 400);
  }
  let feeDueDate;
  if (fee > 0) {
    feeDueDate = body.feeDueDate ? parseBusinessDate(String(body.feeDueDate), null) : parseBusinessDate(bogotaDay(new Date(date.getTime() + FEE_DUE_DAYS * DAY)));
    if (!feeDueDate) throw new AppError('La fecha de pago de los gastos no es válida', 400);
    if (bogotaDay(feeDueDate) < bogotaDay(date)) throw new AppError('Los gastos no pueden vencer antes del traslado', 400);
  }

  return inTransaction(async (session) => {
    const fromLot = await Lot.findOne({ _id: contract.lot, tenantId, companyId }).session(session);
    // Claimed on its status: two transfers or a sale at once never take the same lot
    const toLot = await Lot.findOneAndUpdate(
      { _id: body.targetLotId, tenantId, companyId, status: 'disponible', isDeleted: { $ne: true } },
      {
        $set: { status: 'vendido', ...(contract.sellerId ? { sellerId: contract.sellerId } : {}) },
        $unset: { reservedAt: 1, expiresAt: 1, reservationBy: 1, reservationDetails: 1, reservationAmount: 1, ...(contract.sellerId ? {} : { sellerId: 1 }) },
      },
      { new: true, session },
    );
    if (!toLot) {
      const exists = await Lot.exists({ _id: body.targetLotId, tenantId, companyId }).session(session);
      throw new AppError(exists ? 'Ese lote ya no está disponible' : 'Lote no encontrado en este proyecto', exists ? 409 : 404);
    }

    const quotas = await Quota.find({ contract: contract._id, tenantId, companyId }).session(session);
    const changes = recompute ? spreadDifference(quotas, delta) : [];
    for (const change of changes) {
      await Quota.updateOne({ _id: change._id, tenantId, companyId }, { $set: { value: change.to } }, { session });
    }

    let feeQuota = null;
    if (fee > 0) {
      const lastNumber = quotas.filter((q) => q.type !== 'inicial').reduce((max, q) => Math.max(max, q.number || 0), 0);
      [feeQuota] = await Quota.create([{
        tenantId, companyId, contract: contract._id, type: 'normal', number: lastNumber + 1,
        value: fee, dueDate: feeDueDate, status: 'pendiente', amountPaid: 0, concept: 'lot_transfer_fee',
        paymentObservations: `Gastos administrativos del traslado al ${lotLabel(toLot)}`,
      }], { session });
    }

    const previousTotalValue = contract.totalValue || 0;
    const newTotalValue = previousTotalValue + delta + fee;
    const transfer = {
      fromLot: contract.lot,
      toLot: toLot._id,
      fromLotLabel: fromLot ? lotLabel(fromLot) : '',
      toLotLabel: lotLabel(toLot),
      date,
      reason,
      previousTotalValue,
      newTotalValue,
      recomputedQuotas: changes.length,
      feePercent: proposal.percent,
      proposedFee: proposal.fee,
      fee,
      ...(feeAdjusted ? { feeAdjustmentReason } : {}),
      ...(feeQuota ? { feeQuotaId: feeQuota._id, feeDueDate } : {}),
      recordedBy: authorIdOf(req?.user),
      recordedByName: req?.user?.fullName,
      recordedByRole: realRoleOf(req?.user),
      recordedAt: now,
    };
    const parts = [`Del ${transfer.fromLotLabel || 'lote anterior'} al ${transfer.toLotLabel} el ${displayDate(date)}`];
    if (Math.abs(delta) >= 0.5) parts.push(`valor ${money(base)} → ${money(base + delta)}${changes.length ? ` (${changes.length} cuotas ajustadas)` : ' (cuotas sin cambiar)'}`);
    if (fee > 0) parts.push(`gastos de traslado ${money(fee)}`);

    const updated = await Contract.findOneAndUpdate(
      { _id: contract._id, tenantId, companyId, lot: contract.lot, status: contract.status },
      {
        $set: { lot: toLot._id, totalValue: newTotalValue, ...(fee > 0 ? { chargesTotal: (contract.chargesTotal || 0) + fee } : {}) },
        $push: {
          lotTransfers: transfer,
          planHistory: {
            kind: 'lot_transfer',
            summary: parts.join('; '),
            changes: {
              fromLot: String(contract.lot), toLot: String(toLot._id), previousTotalValue, newTotalValue,
              proposedFee: proposal.fee, fee, quotas: changes.map((c) => ({ number: c.number, from: c.from, to: c.to })),
            },
            reason: feeAdjusted ? `${reason} · Ajuste de gastos: ${feeAdjustmentReason}` : reason,
            recordedBy: transfer.recordedBy,
            recordedByName: transfer.recordedByName,
            recordedByRole: transfer.recordedByRole,
            recordedAt: now,
          },
        },
      },
      { new: true, session, runValidators: true },
    );
    if (!updated) throw new AppError('Alguien más cambió este contrato. Recarga y vuelve a intentarlo.', 409);

    // The old lot is free again (its history keeps the contract), unless another contract in force holds it
    let freedLot = fromLot;
    const otherSale = fromLot && await Contract.exists({ lot: fromLot._id, _id: { $ne: contract._id }, status: NOT_TERMINATED }).session(session);
    if (fromLot && !fromLot.isDeleted && !otherSale) {
      freedLot = await Lot.findOneAndUpdate(
        { _id: fromLot._id, tenantId, companyId },
        { $set: { status: 'disponible' }, $unset: { reservedAt: 1, expiresAt: 1, reservationBy: 1, reservationDetails: 1, reservationAmount: 1, sellerId: 1 } },
        { new: true, session },
      );
    }

    await logAudit(req, {
      action: 'TRANSFER_CONTRACT_LOT',
      module: 'CONTRACTS',
      targetId: contract._id,
      details: {
        fromLotId: String(contract.lot), toLotId: String(toLot._id), fromLot: transfer.fromLotLabel, toLot: transfer.toLotLabel,
        date: bogotaDay(date), reason, previousTotalValue, newTotalValue, recomputedQuotas: changes.length,
        feePercent: proposal.percent, proposedFee: proposal.fee, fee,
        ...(feeAdjusted ? { feeAdjustmentReason } : {}),
        oldLotFreed: Boolean(freedLot && freedLot.status === 'disponible'),
      },
      session,
    });

    const warnings = [];
    if (Math.abs(delta) >= 0.5 && !changes.length) {
      warnings.push('El valor del contrato cambió y las cuotas no: el plan no suma el nuevo valor. Reestructura las cuotas si hace falta.');
    }
    return { contract: updated, fromLot: freedLot, toLot, feeQuota, transfer, warnings };
  });
};

/** Contracts that left this lot by a transfer (the lot's history). Sellers only see their own. */
export const lotTransferHistory = async ({ lotId, tenantId, user = {} }) => {
  const match = { tenantId, 'lotTransfers.fromLot': lotId };
  if (['vendedor', 'ejecutivo_comercial', 'agent'].includes(user.role)) match.sellerId = user.userId;
  const contracts = await Contract.find(match)
    .populate('client', 'name documentType idNumber')
    .select('client lot status lotTransfers')
    .lean();
  return contracts.flatMap((c) => (c.lotTransfers || [])
    .filter((t) => String(t.fromLot) === String(lotId))
    .map((t) => ({
      _id: String(c._id),
      transferId: String(t._id),
      clientId: c.client?._id ? String(c.client._id) : null,
      clientName: c.client?.name || '',
      clientDocumentType: c.client ? documentTypeOf(c.client) : null,
      clientIdNumber: c.client?.idNumber || '',
      date: t.date,
      toLotId: String(t.toLot),
      toLotLabel: t.toLotLabel,
      reason: t.reason,
      fee: t.fee || 0,
      contractStatus: c.status,
    })))
    .sort((a, b) => new Date(b.date) - new Date(a.date));
};
