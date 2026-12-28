import express from 'express';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { logAudit } from '../utils/auditLogger.js';
import { simulateScheduleAdjustment, applyScheduleAdjustment, generateContractSchedule } from '../services/paymentSchedule.service.js';
import { stackForLog } from '../utils/logPrivacy.js';

const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

// POST /api/payment-schedule/simulate
router.post('/simulate', checkPermission(PERMISSIONS.CLIENTES_EDIT || 'CLIENTES_EDIT'), async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contractId, changes, strategy } = req.body;

    if (!contractId) {
      return res.status(400).json({ success: false, message: 'El contractId es requerido' });
    }

    const simulation = await simulateScheduleAdjustment({
      contractId,
      tenantId,
      companyId,
      changes,
      strategy
    });

    return res.json({ success: true, data: simulation });
  } catch (error) {
    console.error('[PAYMENT_SCHEDULE] Error simulating:', stackForLog(error));
    return res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/payment-schedule/apply
router.post('/apply', checkPermission(PERMISSIONS.CLIENTES_EDIT || 'CLIENTES_EDIT'), async (req, res) => {
  try {
    const { tenantId, companyId, _id: userId } = req.user;
    const { contractId, updatedQuotas, reason } = req.body;

    if (!contractId || !updatedQuotas || !Array.isArray(updatedQuotas)) {
      return res.status(400).json({ success: false, message: 'Datos incompletos para reestructurar el plan de pagos' });
    }

    if (!reason || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'La Nota de Ajuste es obligatoria para registrar los cambios.' });
    }

    const result = await applyScheduleAdjustment({
      contractId,
      tenantId,
      companyId,
      updatedQuotas,
      reason: reason.trim(),
      auditUser: userId
    });

    await logAudit(req, {
      action: 'RESTRUCTURA_PLAN_PAGOS',
      module: 'CONTRACTS',
      targetId: contractId,
      details: { count: updatedQuotas.length, reason: reason.trim() }
    });

    return res.json({ success: true, message: result.message });
  } catch (error) {
    console.error('[PAYMENT_SCHEDULE] Error applying adjustment:', stackForLog(error));
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
});

// POST /api/payment-schedule/generate
router.post('/generate', checkPermission(PERMISSIONS.CLIENTES_EDIT || 'CLIENTES_EDIT'), async (req, res) => {
  try {
    const { tenantId, companyId, _id: userId } = req.user;
    const {
      contractId,
      totalValue,
      installmentsCount,
      installmentValue,
      startDate,
      paymentDay,
      balloonInterval,
      balloonValue,
      initialQuotasCount,
      initialQuotaValue,
      initialQuotas,
      preserveExistingPayments,
      specialQuota,
      bonus,
      reason
    } = req.body;

    if (!contractId || !totalValue || [installmentsCount, installmentValue].some((v) => v === undefined || v === null || v === '')) {
      return res.status(400).json({
        success: false,
        message: 'Parámetros obligatorios faltantes: contractId, totalValue, installmentsCount, installmentValue'
      });
    }

    if (!reason || !reason.trim()) {
      return res.status(400).json({
        success: false,
        message: 'La Nota de Ajuste es obligatoria para registrar los cambios.'
      });
    }

    const result = await generateContractSchedule({
      contractId,
      tenantId,
      companyId,
      totalValue,
      installmentsCount,
      installmentValue,
      startDate,
      paymentDay,
      balloonInterval,
      balloonValue,
      initialQuotasCount,
      initialQuotaValue,
      initialQuotas,
      preserveExistingPayments,
      specialQuota: specialQuota && typeof specialQuota === 'object'
        ? { type: specialQuota.type === 'inicial' ? 'inicial' : 'normal', number: Number(specialQuota.number) }
        : undefined,
      bonus,
      reason: reason.trim(),
      auditUser: userId
    });

    // A seller bonus, or an initial quota left at what it already received, can complete the quota a
    // commission milestone waits for
    if (result.bonusApplied > 0 || result.initialSettled) {
      try {
        const { evaluateCommissionMilestones } = await import('../services/commission.service.js');
        await evaluateCommissionMilestones({ contractId, tenantId, companyId });
      } catch (commissionError) {
        console.error('[PAYMENT_SCHEDULE] Error evaluando hitos de comisión tras generar el plan:', stackForLog(commissionError));
      }
    }

    await logAudit(req, {
      action: 'GENERATE_PLAN_PAGOS',
      module: 'CONTRACTS',
      targetId: contractId,
      details: { totalValue, installmentsCount, installmentValue, balloonInterval, balloonValue, initialQuotas, bonus, bonusApplied: result.bonusApplied, reason: reason.trim() }
    });

    return res.json({ success: true, message: result.message, data: result });
  } catch (error) {
    console.error('[PAYMENT_SCHEDULE] Error generating schedule:', stackForLog(error));
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, ...(error.isOperational && error.data && { data: error.data }) });
  }
});

export default router;

