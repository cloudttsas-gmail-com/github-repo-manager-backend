import express from 'express';
import { protect, checkPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import { getClauseSettings, updateClauseSettings } from '../controllers/contractClauses.controller.js';

// Clauses of the project's sale contract (percentages and terms); the contract actions live in contract.routes.js
const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

router.get('/settings', checkPermission(PERMISSIONS.CONFIG_TENANT), getClauseSettings);
router.put('/settings', checkPermission(PERMISSIONS.CONFIG_TENANT), updateClauseSettings);

export default router;
