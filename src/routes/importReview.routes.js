import express from 'express';
import { protect, checkPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import { getImportReview, resumeReview } from '../controllers/importReview.controller.js';

// Review of the active project after an import (pause of its automatic messages)
const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

// Any member of the project sees the review; only follow-up activates the messages again
router.get('/', getImportReview);
router.post('/resume', checkPermission(PERMISSIONS.CARTERA_FOLLOWUP), resumeReview);

export default router;
