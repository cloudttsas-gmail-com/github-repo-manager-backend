import express from 'express';
import multer from 'multer';
import { getPayments, approvePayment, rejectPayment, registerManualPayment, resendReceipt, exportSiigoExcel, editPayment, voidPayment } from '../controllers/payment.controller.js';
import { getOverdueStats } from '../controllers/statement.controller.js';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { correctQuotaPaidAmount, spreadQuotaExcess } from '../services/quotaPaidAmount.service.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();

// All payment routes require auth and tenant context
router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

// Multer config for manual payment captures (images)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
});

// Company-scoped routes
router.get('/all', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_VIEW), 
  getPayments
);
router.get('/siigo-export',
  companyMiddleware,
  checkPermission(PERMISSIONS.PAGOS_VIEW),
  exportSiigoExcel
);
router.get('/overdue-stats',
  companyMiddleware,
  checkPermission(PERMISSIONS.PAGOS_VIEW),
  getOverdueStats
);
router.post('/manual', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_CREATE), 
  upload.single('capture'), 
  registerManualPayment
);
// «Corregir valor pagado» of one quota (superadmin for now: CUOTAS_EDIT_PAID)
router.put('/quotas/:quotaId/paid-amount',
  companyMiddleware,
  checkPermission(PERMISSIONS.CUOTAS_EDIT_PAID),
  async (req, res, next) => {
    try {
      const { tenantId, companyId } = req.user;
      const { quota, from, to } = await correctQuotaPaidAmount({
        quotaId: req.params.quotaId, tenantId, companyId, amountPaid: req.body?.amountPaid, reason: req.body?.reason, user: req.user,
      });
      await logAudit(req, {
        action: 'CORRECT_QUOTA_PAID_AMOUNT',
        module: 'PAYMENTS',
        targetId: quota._id,
        details: { contractId: quota.contract, cuotaNumber: quota.number, type: quota.type, value: quota.value, from, to, reason: req.body.reason.trim() },
      });
      res.json({ success: true, message: 'Valor pagado corregido', data: { quota } });
    } catch (error) {
      next(error);
    }
  }
);
// «Llevar el excedente a las siguientes cuotas» of one quota (same permission as the correction)
router.put('/quotas/:quotaId/spread-excess',
  companyMiddleware,
  checkPermission(PERMISSIONS.CUOTAS_EDIT_PAID),
  async (req, res, next) => {
    try {
      const { tenantId, companyId } = req.user;
      const { quota, moves, left } = await spreadQuotaExcess({
        quotaId: req.params.quotaId, tenantId, companyId, reason: req.body?.reason, user: req.user,
      });
      await logAudit(req, {
        action: 'SPREAD_QUOTA_EXCESS',
        module: 'PAYMENTS',
        targetId: quota._id,
        details: { contractId: quota.contract, cuotaNumber: quota.number, type: quota.type, value: quota.value, moves, left, reason: req.body.reason.trim() },
      });
      res.json({ success: true, message: 'Excedente llevado a las siguientes cuotas', data: { moves, left } });
    } catch (error) {
      next(error);
    }
  }
);
router.put('/:id/approve', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_APPROVE), 
  approvePayment
);
router.put('/:id/edit', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_EDIT), 
  editPayment
);
router.put('/:id/void', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_EDIT), 
  voidPayment
);
router.post('/:id/resend-receipt', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_RECEIPT), 
  resendReceipt
);

router.put('/:id/reject', 
  companyMiddleware, 
  checkPermission(PERMISSIONS.PAGOS_REJECT), 
  rejectPayment
);

export default router;
