import express from 'express';
import {
  updateLegalStatus,
  createInitialExtension,
  updateInitialDeadline,
  createOtrosi,
} from '../controllers/contract.controller.js';
import { protect, checkPermission, checkAnyPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { companyMiddleware } from '../middleware/company.js';
import { uploadDocument } from '../middleware/upload.js';

const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);

// Legal state and plan changes registered on a contract (approved outside Operix)
router.put('/:id/legal-status',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  updateLegalStatus,
);
router.post('/:id/initial-extension',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  createInitialExtension,
);
// «Cambiar plazo de la inicial»: cartera, sales or legal; sellers only on their own clients (service)
const DEADLINE_CHANGE_PERMISSIONS = [PERMISSIONS.CARTERA_FOLLOWUP, PERMISSIONS.LOTES_SALE, PERMISSIONS.CONTRATOS_LEGAL];
router.post('/:id/initial-deadline',
  companyMiddleware,
  checkAnyPermission(DEADLINE_CHANGE_PERMISSIONS),
  updateInitialDeadline,
);
router.post('/:id/otrosi',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  createOtrosi,
);

export default router;
