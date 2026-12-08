import express from 'express';
import {
  updateLegalStatus,
  createInitialExtension,
  updateInitialDeadline,
  listDeadlineAuthorizers,
  listMyDeadlineChanges,
  seeMyDeadlineChanges,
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

// «Cambiar plazo de la inicial»: cartera, sales or legal; sellers only on their own clients (service).
// Static paths go before the /:id ones.
const DEADLINE_CHANGE_PERMISSIONS = [PERMISSIONS.CARTERA_FOLLOWUP, PERMISSIONS.LOTES_SALE, PERMISSIONS.CONTRATOS_LEGAL];
router.get('/deadline-authorizers',
  companyMiddleware,
  checkAnyPermission(DEADLINE_CHANGE_PERMISSIONS),
  listDeadlineAuthorizers,
);
router.get('/deadline-changes/mine',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  listMyDeadlineChanges,
);
router.post('/deadline-changes/seen',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  seeMyDeadlineChanges,
);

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
