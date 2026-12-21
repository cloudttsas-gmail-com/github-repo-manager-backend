import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Contract, { TERMINATION_TYPES } from '../models/Contract.js';
import Quota from '../models/Quota.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  CLAUSE_DEFAULTS, clauseBase, resolveContractClauses, storedClauses, terminationProposal, transferFeeProposal, validateContractClauses,
} from '../services/contractClauses.service.js';
import {
  communicationDate, listRefunds, markRefundAlertsSeen, recordRefundPayment, updateRefundPayment, voidRefundPayment as voidPayment, refundView, addMonths,
} from '../services/contractRefund.service.js';
import { transferContractLot } from '../services/lotTransfer.service.js';
import { quotaPaidAmount } from '../services/statementSummary.service.js';

/** Contract clauses of the project: settings, proposals, refunds and lot transfers. */

const loadCompany = async (req) => {
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};

const settingsAnswer = (company) => ({ clauses: storedClauses(company), resolved: resolveContractClauses(company), defaults: CLAUSE_DEFAULTS });

/** GET /api/contract-clauses/settings (CONFIG_TENANT) */
export const getClauseSettings = async (req, res, next) => {
  try {
    res.json({ success: true, data: settingsAnswer(await loadCompany(req)) });
  } catch (error) { next(error); }
};

/** PUT /api/contract-clauses/settings (CONFIG_TENANT) */
export const updateClauseSettings = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const before = storedClauses(company);
    const after = validateContractClauses(req.body || {}, company);
    company.contractClauses = after;
    await company.save();
    await logAudit(req, { action: 'UPDATE_CONTRACT_CLAUSES', module: 'COMPANIES', targetId: company._id, details: { before, after } });
    res.json({ success: true, message: 'Cláusulas del contrato guardadas', data: settingsAnswer(company) });
  } catch (error) { next(error); }
};

/**
 * GET /api/contracts/:id/clauses: what the project clauses propose for this contract today, for
 * «Terminar contrato» (by type) and «Trasladar a otro lote» (the fee).
 */
export const getContractClauses = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    if (!mongoose.isValidObjectId(req.params.id)) throw new AppError('Contrato no encontrado', 404);
    const contract = await Contract.findOne({ _id: req.params.id, tenantId, companyId }).select('totalValue chargesTotal legalFollowUp status').lean();
    if (!contract) throw new AppError('Contrato no encontrado', 404);
    const company = await loadCompany(req);
    const clauses = resolveContractClauses(company);
    const quotas = await Quota.find({ contract: contract._id, tenantId, companyId }).lean();
    const paidAmount = quotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    const termination = Object.fromEntries(TERMINATION_TYPES.map((type) => [type, terminationProposal({ type, contract, paidAmount, clauses })]));
    const sentAt = communicationDate(contract);
    res.json({
      success: true,
      data: {
        clauses,
        base: clauseBase(contract),
        paidAmount,
        termination,
        refund: {
          termMonths: clauses.refundTermMonths,
          startFrom: sentAt ? 'communication' : 'termination',
          communicationDate: sentAt,
          // With the communication date the deadline is known already; otherwise it counts from the termination date
          deadline: sentAt && clauses.refundTermMonths ? addMonths(sentAt, clauses.refundTermMonths) : null,
        },
        transfer: transferFeeProposal({ contract, clauses }),
      },
    });
  } catch (error) { next(error); }
};

/** GET /api/contracts/refunds?status=&search=&page=&limit= */
export const getRefunds = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    res.json({ success: true, ...(await listRefunds({ tenantId, companyId, user: req.user, query: req.query })) });
  } catch (error) { next(error); }
};

/** POST /api/contracts/refunds/seen: opening the list marks my refund alerts as seen. */
export const seeRefundAlerts = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    // Looking at the panel as someone in «Ver como» does not mark their notices as seen
    res.json({ success: true, data: { seen: req.user.viewAs?.userId ? 0 : await markRefundAlertsSeen({ tenantId, companyId, userId }) } });
  } catch (error) { next(error); }
};

/** POST /api/contracts/:id/refund-payments (multipart: date, amount, method, note, document) */
export const createRefundPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { refund, payment } = await recordRefundPayment({ contractId: req.params.id, tenantId, companyId, body: req.body || {}, file: req.file, req });
    res.status(201).json({
      success: true,
      message: refund.status === 'devuelto' ? 'Devolución registrada: ya se devolvió todo' : 'Devolución registrada',
      data: { refund, payment },
    });
  } catch (error) { next(error); }
};

/** PATCH /api/contracts/:id/refund-payments/:paymentId (multipart: date, amount, method, note, reason, document, removeDocument) */
export const editRefundPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { refund, payment } = await updateRefundPayment({
      contractId: req.params.id, paymentId: req.params.paymentId, tenantId, companyId, body: req.body || {}, file: req.file, req,
    });
    res.json({ success: true, message: 'Devolución corregida', data: { refund, payment } });
  } catch (error) { next(error); }
};

/** POST /api/contracts/:id/refund-payments/:paymentId/void { reason } */
export const voidRefundPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { refund, payment } = await voidPayment({
      contractId: req.params.id, paymentId: req.params.paymentId, tenantId, companyId, body: req.body || {}, req,
    });
    res.json({ success: true, message: 'Devolución anulada', data: { refund, payment } });
  } catch (error) { next(error); }
};

/** POST /api/contracts/:id/transfer-lot */
export const transferLot = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contract, toLot, fromLot, feeQuota, transfer, warnings } = await transferContractLot({
      contractId: req.params.id, tenantId, companyId, body: req.body || {}, req,
    });
    res.json({
      success: true,
      message: `Contrato trasladado al ${transfer.toLotLabel}`,
      data: {
        contract: { _id: contract._id, lot: contract.lot, totalValue: contract.totalValue, chargesTotal: contract.chargesTotal },
        transfer,
        toLot: { _id: toLot._id, status: toLot.status },
        fromLot: fromLot ? { _id: fromLot._id, status: fromLot.status } : null,
        feeQuota: feeQuota ? { _id: feeQuota._id, value: feeQuota.value, dueDate: feeQuota.dueDate, number: feeQuota.number } : null,
        warnings,
      },
    });
  } catch (error) { next(error); }
};

export { refundView };
