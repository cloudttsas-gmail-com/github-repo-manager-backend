import mongoose from 'mongoose';
import Quota from '../models/Quota.js';
import Contract from '../models/Contract.js';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import { getNextSequence } from '../models/Counter.js';
import AppError from '../utils/AppError.js';
import { sendEmail } from '../utils/notifications.js';
import { agencyName, inProject } from '../utils/agency.js';
import { quotaLabel } from '../services/statementSummary.service.js';
import { sendCompanyNotice, money, shortDate, propertyName } from '../services/whatsappTemplates.service.js';
import { logAudit } from '../utils/auditLogger.js';
import { generateSiigoExcel } from '../utils/siigoExport.js';
import { publicLinkUrl, signReceiptUrl } from '../utils/publicLinks.js';
import { parseBusinessDate } from '../utils/dates.js';
import { resolveBankChoice } from '../utils/bankAccounts.js';
import { claimPaymentRequest } from '../utils/idempotency.js';
import { recalculatePlanAfterInitialPayment } from '../services/paymentPlan.service.js';
import { applyPaymentToQuotas, isAppliedToQuotas, revertAppliedPayment } from '../services/paymentApplication.service.js';
import { splitLateInterest } from '../services/latePayment.service.js';
import { evaluateContractLegalFollowUp } from '../services/legalFollowUp.service.js';
import { parsePositiveAmount } from '../utils/math.js';
import { escapeRegex } from '../utils/regex.js';
import { formatStageName, withStageName } from '../utils/propertyIdentifier.js';
import { assertContractOpen, assertQuotaOpen } from '../services/contractTermination.service.js';
import { errorForLog, stackForLog } from '../utils/logPrivacy.js';
import { documentTypeOf } from '../utils/identityDocument.js';

const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial', 'agent'];

// A seller only sees the payments of their own sales: the listing and the Siigo export
const sellerContractFilter = async ({ tenantId, companyId, role, userId }) => {
  if (!SELLER_ROLES.includes(role)) return null;
  const sellerContracts = await Contract.find({ tenantId, companyId, sellerId: userId }).select('_id');
  return { $in: sellerContracts.map((c) => c._id) };
};

/**
 * Get all quotas (payments) for a given company with server-side pagination and filtering.
 * Uses the Quota model since each quota represents a payment record.
 */
export const getPayments = async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    // The listing no longer creates payments from quotas with money and no payment: those
    // quotas are now mostly the cascade of an approval, and it created phantom payments

    const { page = 1, limit = 12, search, status, sortBy, order, clientId } = req.query;

    // Bounded: one request never returns the whole collection
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(Math.max(1, parseInt(limit) || 12), 500);
    const skip = (pageNum - 1) * limitNum;

    // Build dynamic sort
    let sortObj = { fechaPago: -1, status: -1, createdAt: -1 }; // Default: sorted by payment date
    if (sortBy) {
      const sortField = {
        'amount': 'amount',
        'cuotaNumber': 'createdAt', // Default sorting for populated/calculated values to createdAt
        'fechaPago': 'fechaPago',
        'status': 'status',
        'createdAt': 'createdAt',
        'banco': 'banco',
      }[sortBy] || 'createdAt'; // only the known columns, never an arbitrary field name

      sortObj = { [sortField]: order === 'asc' ? 1 : -1 };
    }

    // Base filter by tenant and company
    let query = { 
      tenantId, 
      companyId,
    };

    // If seller/executive role, restrict to their own sales' attempts
    const sellerContracts = await sellerContractFilter({ tenantId, companyId, role, userId });
    if (sellerContracts) query.contractId = sellerContracts;

    const scope = { ...query };

    // Map frontend status names to PaymentAttempt status values
    if (status && status !== 'ALL') {
      const statusMap = {
        'PENDIENTE': 'PENDIENTE',
        'PAGADO': 'APROBADO',
        'RECHAZADO': 'RECHAZADO',
        'ANULADO': 'ANULADO',
      };
      const requestedStatus = statusMap[status] || status.toUpperCase();
      query.status = requestedStatus;
    }

    // One client's payments (the client's record) takes the place of the search
    if (clientId) {
      if (!mongoose.isValidObjectId(clientId)) return next(new AppError('Cliente no encontrado', 404));
      query.clientId = new mongoose.Types.ObjectId(clientId);
      scope.clientId = query.clientId;
    } else if (search && search.trim()) {
      // Search by client name or idNumber
      const pattern = escapeRegex(search.trim());
      const matchingClients = await Client.find({
        tenantId,
        companyId,
        $or: [
          { name: { $regex: pattern, $options: 'i' } },
          { idNumber: { $regex: pattern, $options: 'i' } },
        ],
      }).select('_id');

      query.clientId = { $in: matchingClients.map((c) => c._id) };
      scope.clientId = query.clientId;
    }

    // The Pendientes and Pagados cards count every payment of the search, whatever status is shown
    const [total, pendingCount, approvedCount, rejectedCount, voidedCount] = await Promise.all([
      PaymentAttempt.countDocuments(query),
      PaymentAttempt.countDocuments({ ...scope, status: 'PENDIENTE' }),
      PaymentAttempt.countDocuments({ ...scope, status: 'APROBADO' }),
      PaymentAttempt.countDocuments({ ...scope, status: 'RECHAZADO' }),
      PaymentAttempt.countDocuments({ ...scope, status: 'ANULADO' }),
    ]);
    const attempts = await PaymentAttempt.find(query)
      .populate({
        path: 'contractId',
        populate: {
          path: 'lot',
          select: 'lotNumber stage nomenclature area manzana',
        },
      })
      .populate('clientId', 'name documentType idNumber phone')
      .populate('quotas.quotaId', 'number type receiptUrl receiptNumber value')
      .sort(sortObj)
      .skip(skip)
      .limit(limitNum)
      .lean();

    // Format for frontend expectations
    const formattedPayments = attempts.map((qObj) => {
      const firstQuota = qObj.quotas?.[0]?.quotaId;

      return {
        id: qObj._id,
        cuotaNumber: firstQuota?.number || 0,
        receiptNumber: qObj.receiptNumber || firstQuota?.receiptNumber || null,
        amount: qObj.amount || 0,
        lateInterestPaid: qObj.lateInterestPaid || 0,
        paymentType: qObj.paymentType || 'TOTAL',
        quotaValue: qObj.quotaValue || firstQuota?.value || null,
        banco: qObj.banco || 'N/A',
        fechaPago: qObj.fechaPago || qObj.createdAt,
        comprobante: qObj.comprobante || null,
        status: { APROBADO: 'PAGADO', RECHAZADO: 'RECHAZADO', ANULADO: 'ANULADO' }[qObj.status] || 'PENDIENTE',
        observacion: qObj.status === 'RECHAZADO' ? (qObj.rejectedReason || '') : '',
        observations: qObj.observations || '',
        approvalNotes: qObj.approvalNotes || '',
        rejectedReason: qObj.rejectedReason || '',
        voidReason: qObj.voidReason || '',
        voidedAt: qObj.voidedAt || null,
        type: firstQuota?.type || 'normal',
        contract: {
          client: {
            fullName: qObj.clientId?.name || 'Sin nombre',
            documentType: qObj.clientId ? documentTypeOf(qObj.clientId) : null,
            cedula: qObj.clientId?.idNumber || '',
            phone: qObj.clientId?.phone || '',
          },
          lot: {
            project: {
              name: formatStageName(qObj.contractId?.lot?.stage) || 'Sin proyecto',
            },
            manzana: qObj.contractId?.lot?.manzana || '-',
            nomenclatura: withStageName(qObj.contractId?.lot?.nomenclature, qObj.contractId?.lot?.stage) || '-',
            lotNumber: qObj.contractId?.lot?.lotNumber || '-',
          },
        },
        createdAt: qObj.createdAt,
        updatedAt: qObj.updatedAt,
        receiptUrl: signReceiptUrl(firstQuota?.receiptUrl) || null,
      };
    });

    res.json({
      success: true,
      data: {
        payments: formattedPayments,
        statusCounts: { PENDIENTE: pendingCount, PAGADO: approvedCount, RECHAZADO: rejectedCount, ANULADO: voidedCount },
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          pages: Math.ceil(total / limitNum),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Helper to send payment notifications (SMS and Email)
 */
const sendPaymentNotifications = async (req, quotaId, companyId) => {
  const fullQuota = await Quota.findById(quotaId).populate({
    path: 'contract',
    populate: [
      { path: 'client' },
      { path: 'lot' },
    ],
  });
  
  const company = await Company.findById(companyId);
  
  if (fullQuota && fullQuota.contract && fullQuota.contract.client) {
    const apiUrl = process.env.API_URL || `${req.protocol}://${req.get('host')}`;
    const receiptUrl = publicLinkUrl('receipt', quotaId, apiUrl);
    const statementUrl = publicLinkUrl('statement', fullQuota.contract._id, apiUrl);
    
    // Update quota with receiptUrl if not set
    if (fullQuota.receiptUrl !== receiptUrl) {
      await Quota.findByIdAndUpdate(quotaId, { receiptUrl });
    }
    
    // WhatsApp from the company's number, with the receipt attached
    const clientPhone = fullQuota.contract.client.phone;
    if (clientPhone) {
      await sendCompanyNotice({
        company,
        to: clientPhone,
        clientId: fullQuota.contract.client._id,
        contractId: fullQuota.contract._id,
        notice: 'pago_recibido',
        values: {
          clientName: fullQuota.contract.client.name,
          amount: money(fullQuota.amountPaid || fullQuota.value),
          date: shortDate(fullQuota.paymentDate || new Date()),
          property: propertyName(fullQuota.contract.lot, company?.propertyType),
          receiptNumber: fullQuota.receiptNumber,
          receiptUrl,
          statementUrl,
        },
      });
    }

    // Send Email
    const clientEmail = fullQuota.contract.client.email;
    if (clientEmail) {
      const agency = await agencyName(company, 'Inmobiliaria');
      const quotaName = quotaLabel(fullQuota).toLowerCase();
      const property = [propertyName(fullQuota.contract.lot, company?.propertyType), inProject(company, agency)].filter(Boolean).join(' ');
      const subject = `Recibo de pago: ${quotaName} - ${agency}`;
      const htmlMessage = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
          <h2 style="color: #007cba;">Confirmación de Pago</h2>
          <p>Hola <strong>${fullQuota.contract.client.name}</strong>,</p>
          <p>Te enviamos el recibo oficial de tu pago de la <strong>${quotaName}</strong> y tu estado de cuenta actualizado.</p>
          
          <div style="background: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
            <p style="margin: 0;"><strong>Monto:</strong> $${(fullQuota.amountPaid || fullQuota.value).toLocaleString('es-CO', { maximumFractionDigits: 0 })}</p>
            <p style="margin: 5px 0 0 0;"><strong>Concepto:</strong> Pago de ${quotaName} de ${property}</p>
          </div>

          <p>Puedes descargar tu recibo de caja oficial y consultar tu estado de cuenta en línea utilizando los siguientes botones:</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${receiptUrl}" style="background: #007cba; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block; margin: 5px; font-size: 14px;">
              VER RECIBO DE CAJA
            </a>
            <a href="${statementUrl}" style="background: #2e7d32; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block; margin: 5px; font-size: 14px;">
              VER ESTADO DE CUENTA
            </a>
          </div>

          <p style="font-size: 12px; color: #777; border-top: 1px solid #eee; pt: 15px; margin-top: 25px;">
            Gracias por tu puntualidad.<br>
            <strong>${agency}</strong>
          </p>
        </div>
      `;
      await sendEmail(clientEmail, subject, htmlMessage);
    }
    return true;
  }
  return false;
};

const STATUS_LABELS = { APROBADO: 'aprobado', RECHAZADO: 'rechazado', ANULADO: 'anulado', PENDIENTE: 'pendiente' };

/**
 * Mark a PaymentAttempt as "APROBADO" and apply its amount to the target quotas in cascade.
 * Only a pending payment can be approved, and the change of status is atomic, so the same
 * payment cannot be approved twice or approved after being rejected.
 */
export const approvePayment = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const { id: attemptId } = req.params;
    const { observacion } = req.body;

    const attempt = await PaymentAttempt.findOne({ _id: attemptId, tenantId, companyId });
    if (!attempt) {
      return next(new AppError('Intento de pago no encontrado', 404));
    }
    if (attempt.status !== 'PENDIENTE') {
      return next(new AppError(`Este pago ya fue ${STATUS_LABELS[attempt.status] || 'procesado'}`, 400));
    }
    const entriesValid = attempt.quotas.length > 0 && attempt.quotas.every((q) => parsePositiveAmount(q.amount) !== null);
    if (!parsePositiveAmount(attempt.amount) || !entriesValid) {
      return next(new AppError('El monto de este pago no es válido. Recházalo y pide al cliente que lo reporte de nuevo.', 400));
    }
    // A terminated contract takes no payments: its unpaid quotas are cancelled
    assertContractOpen(await Contract.findOne({ _id: attempt.contractId, tenantId, companyId }).select('status').lean(),
      'Este contrato está terminado: ya no recibe pagos. Rechaza este pago.');

    // Claim the payment atomically before touching any quota
    const claimed = await PaymentAttempt.findOneAndUpdate(
      { _id: attempt._id, tenantId, companyId, status: 'PENDIENTE' },
      // The approver's note goes apart: the buyer's observations stay as they reported them
      { $set: { status: 'APROBADO', approvedBy: userId, approvedAt: new Date(), ...(observacion?.trim() ? { approvalNotes: observacion.trim() } : {}) } },
      { new: true },
    );
    if (!claimed) {
      return next(new AppError('Este pago ya fue procesado por otra persona', 409));
    }

    const applied = [];
    let unapplied = 0;
    try {
      if (!claimed.receiptNumber) {
        claimed.receiptNumber = await getNextSequence(companyId, tenantId, 'RECEIPT');
      }

      if (isAppliedToQuotas(attempt)) {
        // A payment created from quotas that already had the money (legacy migration):
        // approving it only confirms it
        applied.push(...attempt.quotas.map((q) => ({ quotaId: q.quotaId, amount: q.amount })));
        await Quota.updateMany(
          { _id: { $in: applied.map((entry) => entry.quotaId) }, tenantId, companyId },
          { $set: { receiptNumber: claimed.receiptNumber } },
        );
      } else {
        // The late interest owed on the payment date is paid first; the quotas get the rest
        const reported = attempt.quotas.reduce((sum, entry) => sum + entry.amount, 0);
        const { lateInterest } = await splitLateInterest({
          contractId: attempt.contractId, tenantId, companyId, amount: reported, date: claimed.fechaPago || new Date(), excludeAttemptId: attempt._id,
        });
        claimed.lateInterestPaid = lateInterest;
        let interestLeft = lateInterest;
        for (const entry of attempt.quotas) {
          const startQuota = await Quota.findOne({ _id: entry.quotaId, tenantId, companyId, contract: attempt.contractId });
          if (!startQuota) {
            throw new AppError('Una de las cuotas de este pago ya no existe. Recházalo y registra el pago de nuevo.', 400);
          }
          const toInterest = Math.min(interestLeft, entry.amount);
          interestLeft -= toInterest;
          if (entry.amount - toInterest <= 0) {
            // All of it went to interest: the payment still points to the quota it was made for
            applied.push({ quotaId: startQuota._id, amount: 0 });
            continue;
          }
          const result = await applyPaymentToQuotas({
            startQuota,
            amount: entry.amount - toInterest,
            tenantId,
            companyId,
            applied,
            payment: {
              bank: claimed.banco,
              method: claimed.paymentMethod,
              observations: claimed.observations,
              date: claimed.fechaPago || new Date(),
              capture: claimed.comprobante,
              receiptNumber: claimed.receiptNumber,
            },
          });
          unapplied += result.unapplied;
        }
      }

      // The payment records every quota it reached, cascade included, so rejecting,
      // editing, the receipt and Siigo use what was really applied
      claimed.quotas = applied;
      claimed.appliedToQuotas = true;
      claimed.unappliedAmount = unapplied;
      await claimed.save();
    } catch (applyError) {
      // Leave the payment as it was: pending and off the quotas
      await revertAppliedPayment({ entries: applied, tenantId, companyId });
      const original = attempt.toObject();
      await PaymentAttempt.collection.updateOne(
        { _id: attempt._id },
        {
          $set: { status: 'PENDIENTE', quotas: original.quotas, lateInterestPaid: 0 },
          $unset: { approvedBy: 1, approvedAt: 1, approvalNotes: 1 },
        },
      );
      throw applyError;
    }

    // Initial quota fully paid: the ordinary quotas follow its completion date (new plan rules only)
    await recalculatePlanAfterInitialPayment({ contractId: claimed.contractId, tenantId, companyId, req });

    // Evaluate commission milestones (comisiones Fase 3)
    try {
      const { evaluateCommissionMilestones } = await import('../services/commission.service.js');
      await evaluateCommissionMilestones({ contractId: claimed.contractId, tenantId, companyId });
    } catch (commissionError) {
      console.error('[LOG][APPROVE_PAYMENT] Error evaluando hitos de comisión:', stackForLog(commissionError));
    }

    // Send notifications
    try {
      const { sendConsolidatedPaymentNotifications } = await import('../utils/consolidatedNotifications.js');
      await sendConsolidatedPaymentNotifications(req, applied.map((entry) => entry.quotaId), companyId, claimed);
    } catch (notificationError) {
      console.error('[LOG][APPROVE_PAYMENT] Error al enviar notificaciones consolidadas:', stackForLog(notificationError));
    }

    // «Alarma: para requerimiento»: the contract may have got current or fallen behind
    await evaluateContractLegalFollowUp({ contractId: claimed.contractId, tenantId, companyId });

    await logAudit(req, {
      action: 'APPROVE_PAYMENT',
      module: 'PAYMENTS',
      targetId: claimed._id,
      details: { amount: claimed.amount, quotasCount: applied.length, unappliedAmount: unapplied, lateInterestPaid: claimed.lateInterestPaid || 0 },
    });

    res.json({
      success: true,
      message: unapplied > 0
        ? `Pago aprobado. $${unapplied.toLocaleString('es-CO')} superan el saldo del contrato y quedaron sin aplicar a ninguna cuota.`
        : claimed.lateInterestPaid > 0
          ? `Pago aprobado. $${claimed.lateInterestPaid.toLocaleString('es-CO')} cubrieron intereses de mora y el resto se aplicó a las cuotas.`
          : 'Intento de pago aprobado y cuotas actualizadas exitosamente',
      data: { unappliedAmount: unapplied, lateInterestPaid: claimed.lateInterestPaid || 0 },
    });
  } catch (error) {
    console.error('[LOG][APPROVE_PAYMENT] Error crítico en aprobación:', stackForLog(error));
    next(error);
  }
};

// A rejected or edited payment may undo the quota that earned a seller's commission
const revokeCommissionsAfterRevert = async ({ attempt, tenantId, companyId, entries }) => {
  try {
    const { revokeUnmetCommissionMilestones } = await import('../services/commission.service.js');
    return await revokeUnmetCommissionMilestones({
      contractId: attempt.contractId,
      tenantId,
      companyId,
      revertedQuotaIds: (entries || []).map((e) => e.quotaId?._id || e.quotaId).filter(Boolean),
    });
  } catch (commissionError) {
    console.error('[LOG][COMMISSIONS] Error revisando comisiones tras revertir un pago:', stackForLog(commissionError));
    return { revoked: [], toReview: [] };
  }
};

const commissionWarning = ({ revoked, toReview }) => {
  const parts = [];
  if (revoked.length) parts.push(`${revoked.length} comisión(es) del asesor volvieron a pendiente porque la cuota ya no está pagada`);
  if (toReview.length) parts.push(`${toReview.length} comisión(es) ya radicada(s) o aprobada(s) dependen de esta cuota: revíselas en Comisiones`);
  return parts.length ? `${parts.join('. ')}.` : null;
};

/**
 * Mark a pending PaymentAttempt as "RECHAZADO" (rejected).
 * A client report was never applied to its quotas, so rejecting it leaves them untouched.
 * An approved payment is corrected with "Editar", not rejected.
 */
export const rejectPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const { id: attemptId } = req.params;
    const { rejectedReason, observacion } = req.body;

    const attempt = await PaymentAttempt.findOne({ _id: attemptId, tenantId, companyId });
    if (!attempt) {
      return next(new AppError('Intento de pago no encontrado', 404));
    }
    if (attempt.status !== 'PENDIENTE') {
      return next(new AppError(`Este pago ya fue ${STATUS_LABELS[attempt.status] || 'procesado'}. Un pago aprobado se corrige con «Editar».`, 400));
    }

    const claimed = await PaymentAttempt.findOneAndUpdate(
      { _id: attempt._id, tenantId, companyId, status: 'PENDIENTE' },
      {
        $set: {
          status: 'RECHAZADO',
          rejectedReason: rejectedReason || observacion || 'Rechazado por el administrador',
          rejectedBy: userId,
          rejectedAt: new Date(),
          appliedToQuotas: false,
        },
      },
      { new: true },
    );
    if (!claimed) {
      return next(new AppError('Este pago ya fue procesado por otra persona', 409));
    }

    // Only a pending payment created from quotas that already had the money takes it back
    const reverted = isAppliedToQuotas(attempt);
    let commissions = { revoked: [], toReview: [] };
    if (reverted) {
      await revertAppliedPayment({ entries: attempt.quotas, tenantId, companyId });
      commissions = await revokeCommissionsAfterRevert({ attempt, tenantId, companyId, entries: attempt.quotas });
    }

    // The buyer learns why, by WhatsApp inside the contact hours; it never holds back the answer
    try {
      const { queueRejectedPaymentNotice } = await import('../services/automaticNotices.service.js');
      await queueRejectedPaymentNotice(claimed);
    } catch (noticeError) {
      console.error('[LOG][PAYMENTS] Error queuing the rejected payment notice:', errorForLog(noticeError));
    }

    // «Alarma: para requerimiento»: the contract may have got current or fallen behind
    await evaluateContractLegalFollowUp({ contractId: claimed.contractId, tenantId, companyId });

    await logAudit(req, {
      action: 'REJECT_PAYMENT',
      module: 'PAYMENTS',
      targetId: claimed._id,
      details: {
        amount: claimed.amount,
        rejectedReason: claimed.rejectedReason,
        revertedQuotas: reverted,
        commissionsRevoked: commissions.revoked,
        commissionsToReview: commissions.toReview,
      },
    });

    res.json({
      success: true,
      message: 'Pago rechazado',
      data: { commissionWarning: commissionWarning(commissions) },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Manually register a payment for a quota (Auto-approved)
 */
export const registerManualPayment = async (req, res, next) => {
  let releaseRequest = async () => {};
  let quotasChanged = false;
  try {
    const { tenantId, companyId } = req.user;
    const { quotaId, amount, bank, bankAccountId, observations, paymentDate, fechaPago, paymentMethod, paymentOption, requestId } = req.body;

    // Cash and account crosses are open to everyone who may register payments (decided 8 Nov)
    const file = req.file;

    console.log('[LOG][REGISTER_MANUAL_PAYMENT] Solicitud de pago manual recibida:', {
      quotaId,
      paymentMethod,
      tenantId,
      companyId,
      hasFile: !!file
    });

    // Use regular Quota.findOne with companyId for scoping
    const quota = await Quota.findOne({ _id: quotaId, tenantId, companyId });
    if (!quota) {
      console.warn('[LOG][REGISTER_MANUAL_PAYMENT] Error: Cuota no encontrada para el ID y empresa provistos:', { quotaId, companyId });
      return next(new AppError('Cuota no encontrada', 404));
    }
    await assertQuotaOpen(quota, 'Este contrato está terminado: ya no recibe pagos.');

    // Validate everything that can fail before any quota changes, and claim the
    // form's operation id so a double click cannot record the payment twice
    // Only cash or an account cross may come without a bank; a transfer without one
    // used to be recorded as cash
    const isCash = paymentMethod === 'Efectivo' || String(bank || '').toUpperCase() === 'EFECTIVO';
    const isCross = paymentMethod === 'Cruce de cuentas' || bank === 'Cruce de cuentas';
    if (!bank && !bankAccountId && !isCash && !isCross) {
      return next(new AppError('Indica el banco o la cuenta a la que llegó el pago', 400));
    }
    const paidAmount = parsePositiveAmount(amount);
    if (paidAmount === null) {
      return next(new AppError('El monto del pago debe ser un número mayor a 0', 400));
    }
    // A manual payment never goes beyond what the contract still owes: the cascade
    // would leave the rest applied to no quota
    const contractQuotas = await Quota.find({ contract: quota.contract, tenantId, companyId, status: { $in: ['pendiente', 'mora'] } }).select('value amountPaid');
    const owed = [quota, ...contractQuotas.filter((q) => !q._id.equals(quota._id))]
      .reduce((sum, q) => sum + Math.max(0, q.value - (q.amountPaid || 0)), 0);
    if (owed <= 0) {
      return next(new AppError('Este contrato no tiene saldo pendiente', 400));
    }
    // The late interest owed on the payment date is paid first; the quotas get the rest
    const finalPaymentDate = parseBusinessDate(paymentDate || fechaPago);
    const { lateInterest, rest: toQuotas, owed: lateOwed } = await splitLateInterest({
      contractId: quota.contract, tenantId, companyId, amount: paidAmount, date: finalPaymentDate,
    });
    if (paidAmount > owed + lateOwed) {
      const withInterest = lateOwed > 0 ? `, con $${lateOwed.toLocaleString('es-CO')} de intereses de mora` : '';
      return next(new AppError(`El pago supera lo pendiente del contrato ($${(owed + lateOwed).toLocaleString('es-CO')}${withInterest}). Registra como máximo ese valor.`, 400));
    }
    const fallbackBank = isCash ? 'Efectivo' : 'Cruce de cuentas';
    const bankChoice = await resolveBankChoice(companyId, { bankAccountId, bank: bank || fallbackBank });
    releaseRequest = await claimPaymentRequest(`manual:${companyId}`, requestId);

    console.log('[LOG][REGISTER_MANUAL_PAYMENT] Cuota inicial encontrada para registrar pago:', {
      quotaId: quota._id,
      contract: quota.contract,
      number: quota.number,
      value: quota.value,
      status: quota.status,
      amountPaid: quota.amountPaid
    });

    let captureUrl = null;
    if (file) {
      const { uploadToR2 } = await import('../utils/storage.js');
      captureUrl = await uploadToR2(file, 'payments');
    }

    console.log('[LOG][REGISTER_MANUAL_PAYMENT] Fecha determinada para registro de pago:', finalPaymentDate);
    // From here on quotas change: a failure must not free the operation id for a retry
    quotasChanged = true;

    // Generate atomic receipt number for this manual payment
    const manualReceiptNumber = await getNextSequence(companyId, tenantId, 'RECEIPT');

    // Admin payments are auto-approved. If there is a payment excess, it cascades sequentially.
    const quotaPendingValue = quota.value - (quota.amountPaid || 0);
    const { applied: quotasToRecord, unapplied } = toQuotas > 0
      ? await applyPaymentToQuotas({
        startQuota: quota,
        amount: toQuotas,
        tenantId,
        companyId,
        payment: {
          bank: bankChoice.banco,
          method: paymentMethod,
          observations,
          date: finalPaymentDate,
          capture: captureUrl,
          receiptNumber: manualReceiptNumber,
        },
      })
      // All of it went to interest: the payment still points to the quota it was made for
      : { applied: [{ quotaId: quota._id, amount: 0 }], unapplied: 0 };

    // Immediately create the PaymentAttempt as approved
    let manualAttempt = null;
    try {
      const contract = await Contract.findById(quota.contract);
      const OPTION_TO_TYPE = { minimo: 'MINIMO', total: 'TOTAL', otro: 'OTRO' };
      manualAttempt = await PaymentAttempt.create({
        tenantId,
        companyId,
        contractId: contract._id,
        clientId: contract.client,
        quotas: quotasToRecord,
        amount: paidAmount,
        paymentType: OPTION_TO_TYPE[paymentOption] || (paidAmount >= quotaPendingValue ? 'TOTAL' : 'PARCIAL'),
        quotaValue: quota.value,
        ...bankChoice,
        paymentMethod: paymentMethod || 'Efectivo',
        fechaPago: finalPaymentDate,
        comprobante: captureUrl || undefined,
        observations: observations,
        receiptNumber: manualReceiptNumber,
        appliedToQuotas: true,
        unappliedAmount: unapplied,
        lateInterestPaid: lateInterest,
        status: 'APROBADO',
        approvedBy: req.user.userId,
        approvedAt: new Date()
      });
    } catch (attemptError) {
      console.error('[LOG][REGISTER_MANUAL_PAYMENT] Error creating PaymentAttempt:', stackForLog(attemptError));
    }

    // Initial quota fully paid: the ordinary quotas follow its completion date (new plan rules only)
    await recalculatePlanAfterInitialPayment({ contractId: quota.contract, tenantId, companyId, req });

    try {
      const { sendConsolidatedPaymentNotifications } = await import('../utils/consolidatedNotifications.js');
      await sendConsolidatedPaymentNotifications(req, quotasToRecord.map((entry) => entry.quotaId), companyId, manualAttempt);
    } catch (error) {
      console.error('[LOG][REGISTER_MANUAL_PAYMENT] Error sending consolidated notifications:', stackForLog(error));
    }

    // Activate commission milestones after a manual payment (quota inicial or quota #N paid)
    try {
      const { evaluateCommissionMilestones } = await import('../services/commission.service.js');
      await evaluateCommissionMilestones({ contractId: quota.contract, tenantId, companyId });
    } catch (error) {
      console.error('[LOG][REGISTER_MANUAL_PAYMENT] Error evaluando hitos de comisión:', stackForLog(error));
    }

    // «Alarma: para requerimiento»: the contract may have got current or fallen behind
    await evaluateContractLegalFollowUp({ contractId: quota.contract, tenantId, companyId });

    await logAudit(req, {
      action: 'REGISTER_MANUAL_PAYMENT',
      module: 'PAYMENTS',
      targetId: quota._id,
      details: { 
        amount: quota.amountPaid, 
        bank, 
        cuotaNumber: quota.number,
        paymentMethod,
        approvedCount: quotasToRecord.length
      }
    });

    res.json({
      success: true,
      message: lateInterest > 0
        ? `Pago registrado. $${lateInterest.toLocaleString('es-CO')} cubrieron intereses de mora y $${toQuotas.toLocaleString('es-CO')} se aplicaron a las cuotas.`
        : 'Pago registrado y aprobado exitosamente',
      data: { lateInterestPaid: lateInterest },
    });
  } catch (error) {
    if (!quotasChanged) await releaseRequest();
    console.error('[LOG][REGISTER_MANUAL_PAYMENT] Error crítico:', stackForLog(error));
    next(error);
  }
};

/**
 * Resend payment receipt to client
 */
export const resendReceipt = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { id: paramId } = req.params;

    const quota = await Quota.findOne({ _id: paramId, tenantId, companyId });
    let attempt = null;

    if (!quota) {
      // Check if paramId belongs to a PaymentAttempt
      attempt = await PaymentAttempt.findOne({ _id: paramId, tenantId, companyId });
      if (attempt) {
        if (attempt.status !== 'APROBADO') {
          return next(new AppError('Solo se pueden reenviar recibos de pagos aprobados', 400));
        }
      }
    }

    if (!quota && !attempt) {
      return next(new AppError('Pago no encontrado', 404));
    }

    if (quota && quota.status !== 'pagado') {
      return next(new AppError('Solo se pueden reenviar recibos de pagos aprobados', 400));
    }

    // A payment is resent whole, with every quota it reached
    const { sendConsolidatedPaymentNotifications } = await import('../utils/consolidatedNotifications.js');
    const sent = attempt
      ? await sendConsolidatedPaymentNotifications(req, attempt.quotas.map((entry) => entry.quotaId), companyId, attempt)
      : await sendPaymentNotifications(req, quota._id, companyId);
    
    if (!sent) {
      return next(new AppError('No se pudo enviar el recibo. Verifique que el cliente tenga datos de contacto.', 400));
    }

    await logAudit(req, {
      action: 'RESEND_RECEIPT',
      module: 'PAYMENTS',
      targetId: (quota || attempt)._id,
      details: quota ? { cuotaNumber: quota.number } : { amount: attempt.amount, receiptNumber: attempt.receiptNumber },
    });

    res.json({
      success: true,
      message: 'Recibo reenviado exitosamente',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Export approved payments as a Siigo Excel file
 */
export const exportSiigoExcel = async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    const { 
      startDate, 
      endDate, 
      comprobanteTipo = '14', 
      cuentaCartera = '13050502', 
      centroCostos = '001', 
      defaultCuentaBanco = '11200501',
      cuentaIntereses,
    } = req.query;

    const query = {
      tenantId,
      companyId,
      status: 'APROBADO',
      // Siigo's own money of previous years (Salud de datos) is already in Siigo: never sent back
      source: { $ne: 'siigo' },
    };
    const sellerContracts = await sellerContractFilter({ tenantId, companyId, role, userId });
    if (sellerContracts) query.contractId = sellerContracts;

    // The range is in Bogotá days: a date-only value covers that whole day in Colombia
    const dayBound = (value, time) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T${time}-05:00`) : new Date(value));
    if (startDate || endDate) {
      query.fechaPago = {};
      if (startDate) {
        query.fechaPago.$gte = dayBound(startDate, '00:00:00.000');
      }
      if (endDate) {
        query.fechaPago.$lte = dayBound(endDate, '23:59:59.999');
      }
    }

    // Load company config for bank accounts
    const company = await Company.findOne({ _id: companyId, tenantId }).select('bankAccounts');

    // Fetch and populate payment attempts
    const attempts = await PaymentAttempt.find(query)
      .populate({
        path: 'contractId',
        populate: [
          { path: 'client', select: 'name documentType idNumber' },
          { path: 'lot', select: 'lotNumber stage manzana propertyType tower floor' },
          { path: 'companyId', select: 'name' }
        ]
      })
      .populate('clientId', 'name documentType idNumber')
      .populate('quotas.quotaId')
      .sort({ fechaPago: 1 });

    const buffer = generateSiigoExcel(attempts, {
      comprobanteTipo,
      cuentaCartera,
      centroCostos,
      defaultCuentaBanco,
      ...(cuentaIntereses ? { cuentaIntereses } : {}),
      companyBankAccounts: company ? company.bankAccounts : []
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=siigo-import-pagos.xlsx');
    res.send(buffer);
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Edit an existing payment (reversing prior quota applications and reapplying with the new amount/data).
 */
export const editPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const { id: attemptId } = req.params;
    const { amount, bank, bankAccountId, paymentMethod, paymentDate, observations, reason } = req.body;

    const attempt = await PaymentAttempt.findOne({ _id: attemptId, tenantId, companyId });
    if (!attempt) {
      return next(new AppError('Intento de pago no encontrado', 404));
    }
    // Only an approved payment is on the quotas; a pending one is approved or rejected first
    if (attempt.status !== 'APROBADO') {
      return next(new AppError('Solo se pueden editar pagos aprobados. Aprueba o rechaza primero este pago.', 400));
    }
    // The payments of a terminated contract stay as they were (its quotas are cancelled)
    assertContractOpen(await Contract.findOne({ _id: attempt.contractId, tenantId, companyId }).select('status').lean(),
      'Este contrato está terminado: sus pagos se conservan como estaban y no se pueden corregir.');

    const oldAmount = attempt.amount;
    const newAmount = amount !== undefined && amount !== null && amount !== '' ? parsePositiveAmount(amount) : oldAmount;

    if (newAmount === null) {
      return next(new AppError('El nuevo monto del pago debe ser un número válido mayor a 0', 400));
    }
    const bankChoice = bankAccountId ? await resolveBankChoice(companyId, { bankAccountId }) : null;

    // 1. Take back everything this payment applied, cascade included
    const previousEntries = attempt.quotas.map((q) => ({ quotaId: q.quotaId, amount: q.amount }));
    await revertAppliedPayment({ entries: attempt.quotas, tenantId, companyId });

    // 2. The payment is applied again from the quota it was made for
    const primaryQuotaId = attempt.quotas.length > 0 ? attempt.quotas[0].quotaId : null;
    let primaryQuota = primaryQuotaId ? await Quota.findOne({ _id: primaryQuotaId, tenantId, companyId }) : null;

    if (!primaryQuota) {
      // Fallback to first pending quota of the contract
      primaryQuota = await Quota.findOne({ contract: attempt.contractId, tenantId, companyId, status: { $in: ['pendiente', 'mora'] } }).sort({ type: 1, number: 1 });
    }

    if (!primaryQuota) {
      return next(new AppError('No se encontró una cuota asociada al contrato para aplicar el pago', 404));
    }

    const finalBank = bankChoice?.banco || bank || attempt.banco || 'Efectivo';
    const finalMethod = paymentMethod || attempt.paymentMethod || 'Efectivo';
    const finalDate = parseBusinessDate(paymentDate, attempt.fechaPago || new Date());
    const finalObservations = observations !== undefined ? observations : attempt.observations;
    const finalReceiptNumber = attempt.receiptNumber || (await getNextSequence(companyId, tenantId, 'RECEIPT'));

    // 3. The late interest owed on the payment date is paid first; the rest goes in cascade from primaryQuota
    const { lateInterest, rest: toQuotas } = await splitLateInterest({
      contractId: attempt.contractId, tenantId, companyId, amount: newAmount, date: finalDate, excludeAttemptId: attempt._id,
    });
    const { applied: newQuotasToRecord, unapplied } = toQuotas > 0
      ? await applyPaymentToQuotas({
        startQuota: primaryQuota,
        amount: toQuotas,
        tenantId,
        companyId,
        payment: {
          bank: finalBank,
          method: finalMethod,
          observations: finalObservations,
          date: finalDate,
          capture: attempt.comprobante,
          receiptNumber: finalReceiptNumber,
        },
      })
      : { applied: [{ quotaId: primaryQuota._id, amount: 0 }], unapplied: 0 };

    // 4. Update the PaymentAttempt document
    attempt.amount = newAmount;
    if (bankChoice) attempt.bankAccountId = bankChoice.bankAccountId;
    else if (bank && bank !== attempt.banco) attempt.bankAccountId = null;
    attempt.banco = finalBank;
    attempt.paymentMethod = finalMethod;
    attempt.fechaPago = finalDate;
    attempt.observations = finalObservations;
    attempt.quotas = newQuotasToRecord;
    attempt.appliedToQuotas = true;
    attempt.unappliedAmount = unapplied;
    attempt.lateInterestPaid = lateInterest;
    attempt.receiptNumber = finalReceiptNumber;
    attempt.editedBy = userId;
    attempt.editedAt = new Date();
    attempt.editReason = reason || 'Ajuste administrativo de monto/datos';
    await attempt.save();

    // Initial quota fully paid: the ordinary quotas follow its completion date (new plan rules only)
    await recalculatePlanAfterInitialPayment({ contractId: primaryQuota.contract, tenantId, companyId, req });

    // 5. Milestones the lower amount no longer meets go back to pending; new ones are activated
    const commissions = await revokeCommissionsAfterRevert({ attempt, tenantId, companyId, entries: previousEntries });
    try {
      const { evaluateCommissionMilestones } = await import('../services/commission.service.js');
      await evaluateCommissionMilestones({ contractId: attempt.contractId, tenantId, companyId });
    } catch (commissionError) {
      console.error('[LOG][EDIT_PAYMENT] Error evaluando hitos de comisión:', stackForLog(commissionError));
    }

    // «Alarma: para requerimiento»: the contract may have got current or fallen behind
    await evaluateContractLegalFollowUp({ contractId: attempt.contractId, tenantId, companyId });

    await logAudit(req, {
      action: 'EDIT_PAYMENT',
      module: 'PAYMENTS',
      targetId: attempt._id,
      details: {
        oldAmount,
        newAmount,
        reason: attempt.editReason,
        affectedQuotasCount: newQuotasToRecord.length,
        commissionsRevoked: commissions.revoked,
        commissionsToReview: commissions.toReview,
      }
    });

    res.json({
      success: true,
      message: 'Pago corregido y cuotas recalculadas exitosamente',
      data: {
        paymentId: attempt._id,
        newAmount,
        receiptNumber: finalReceiptNumber,
        affectedQuotas: newQuotasToRecord,
        lateInterestPaid: lateInterest,
        commissionWarning: commissionWarning(commissions),
      }
    });
  } catch (error) {
    console.error('[LOG][EDIT_PAYMENT] Error editando pago:', stackForLog(error));
    next(error);
  }
};

/**
 * PUT /api/payments/:id/void { reason }: takes an approved payment back (repeated, or it never came in).
 * Its quotas owe that money again and the payment stays in the list as ANULADO with the reason.
 */
export const voidPayment = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
    if (reason.length < 5) return next(new AppError('Escribe por qué se anula el pago', 400));

    const scope = { _id: req.params.id, tenantId, companyId };
    if (!mongoose.isValidObjectId(req.params.id)) return next(new AppError('Pago no encontrado', 404));
    const attempt = await PaymentAttempt.findOne(scope);
    if (!attempt) return next(new AppError('Pago no encontrado', 404));
    if (attempt.status !== 'APROBADO') {
      return next(new AppError(`Solo se anulan pagos aprobados; este está ${STATUS_LABELS[attempt.status] || 'sin aprobar'}.`, 400));
    }
    assertContractOpen(await Contract.findOne({ _id: attempt.contractId, tenantId, companyId }).select('status').lean(),
      'Este contrato está terminado: sus pagos se conservan como estaban y no se pueden anular.');

    // Claimed first: two people voiding it at once never take the money off twice
    const claimed = await PaymentAttempt.findOneAndUpdate(
      { ...scope, status: 'APROBADO' },
      { $set: { status: 'ANULADO', voidReason: reason, voidedBy: userId, voidedAt: new Date(), appliedToQuotas: false } },
      { new: true },
    );
    if (!claimed) return next(new AppError('Otra persona ya cambió este pago', 409));

    await revertAppliedPayment({ entries: attempt.quotas, tenantId, companyId });
    // A quota that still has money from another payment shows that payment, not the voided one
    for (const { quotaId } of attempt.quotas) {
      const quota = await Quota.findOne({ _id: quotaId, tenantId, companyId, amountPaid: { $gt: 0 }, receiptNumber: attempt.receiptNumber });
      const last = quota && await PaymentAttempt.findOne({ tenantId, companyId, 'quotas.quotaId': quotaId, status: 'APROBADO' }).sort({ fechaPago: -1 }).lean();
      if (!last) continue;
      quota.receiptNumber = last.receiptNumber;
      quota.paymentDate = last.fechaPago;
      quota.paymentBank = last.banco;
      quota.paymentMethod = last.paymentMethod;
      quota.paymentObservations = last.observations;
      quota.paymentCapture = last.comprobante;
      await quota.save();
    }

    const commissions = await revokeCommissionsAfterRevert({ attempt, tenantId, companyId, entries: attempt.quotas });
    await evaluateContractLegalFollowUp({ contractId: attempt.contractId, tenantId, companyId });

    await logAudit(req, {
      action: 'VOID_PAYMENT',
      module: 'PAYMENTS',
      targetId: attempt._id,
      details: {
        amount: attempt.amount,
        receiptNumber: attempt.receiptNumber,
        reason,
        affectedQuotasCount: attempt.quotas.length,
        commissionsRevoked: commissions.revoked,
        commissionsToReview: commissions.toReview,
      },
    });

    res.json({ success: true, message: 'Pago anulado. Sus cuotas vuelven a deber ese valor.', data: { commissionWarning: commissionWarning(commissions) } });
  } catch (error) {
    next(error);
  }
};
