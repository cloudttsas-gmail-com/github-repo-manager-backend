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
import {
  getDocument,
  putDocument,
  downloadDocument,
  getAmortization,
  downloadOtrosi,
  postSignedOtrosi,
  putSignature,
} from '../controllers/contractDocument.controller.js';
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

// Contract documents (contractDocument.service.js): generated from the project template, with this
// contract's own values and clauses; legal and sales, sellers only on their own sales (service)
const DOCUMENT_PERMISSIONS = [PERMISSIONS.CONTRATOS_LEGAL, PERMISSIONS.LOTES_SALE];
router.get('/:id/document',
  companyMiddleware,
  checkAnyPermission(DOCUMENT_PERMISSIONS),
  getDocument,
);
router.put('/:id/document',
  companyMiddleware,
  checkAnyPermission(DOCUMENT_PERMISSIONS),
  putDocument,
);
router.get('/:id/document/download',
  companyMiddleware,
  checkAnyPermission(DOCUMENT_PERMISSIONS),
  downloadDocument,
);
router.put('/:id/signature',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  putSignature,
);
// The amortization table alone, also without a template; cartera too
router.get('/:id/amortization',
  companyMiddleware,
  checkAnyPermission([...DOCUMENT_PERMISSIONS, PERMISSIONS.CARTERA_FOLLOWUP]),
  getAmortization,
);
router.get('/:id/otrosi/:entryId/document',
  companyMiddleware,
  checkAnyPermission(DOCUMENT_PERMISSIONS),
  downloadOtrosi,
);
router.post('/:id/otrosi/:entryId/signed',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  postSignedOtrosi,
);

export default router;
