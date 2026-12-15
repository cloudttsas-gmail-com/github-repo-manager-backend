import express from 'express';
import { protect, checkPermission, checkAnyPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getSettings, updateSettings, evaluateNow, getSummary, getContracts, seeAlerts, exportContracts,
} from '../controllers/legalRequirement.controller.js';

// «Alarma: para requerimiento» of the active project (the manual stage change lives in contract.routes.js)
const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

const canFollow = checkAnyPermission([PERMISSIONS.CARTERA_DASHBOARD, PERMISSIONS.CONTRATOS_LEGAL]);

// The rule, the recipients and «Evaluar ahora»: project configuration (CONFIG_TENANT)
router.get('/settings', checkPermission(PERMISSIONS.CONFIG_TENANT), getSettings);
router.put('/settings', checkPermission(PERMISSIONS.CONFIG_TENANT), updateSettings);
router.post('/evaluate', checkPermission(PERMISSIONS.CONFIG_TENANT), evaluateNow);

router.get('/summary', canFollow, getSummary);
router.get('/contracts', canFollow, getContracts);
router.get('/export', checkPermission(PERMISSIONS.CARTERA_EXPORT), exportContracts);
router.post('/alerts/seen', canFollow, seeAlerts);

export default router;
