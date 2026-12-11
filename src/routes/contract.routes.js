import express from 'express';
import {
  updateLegalStatus,
  createInitialExtension,
  updateInitialDeadline,
  listDeadlineAuthorizers,
  listMyDeadlineChanges,
  seeMyDeadlineChanges,
  createOtrosi,
  terminateContract,
  getTerminatedContracts,
  updatePazYSalvo,
} from '../controllers/contract.controller.js';
import { protect, checkPermission, checkAnyPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { companyMiddleware } from '../middleware/company.js';
import { uploadDocument } from '../middleware/upload.js';
import validate from '../middleware/validate.js';
import { terminateContractValidation } from '../validators/contract.validators.js';
import { updateLegalFollowUp } from '../controllers/legalRequirement.controller.js';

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

// Terminated contracts of the project (the lots list also filters lots with a termination)
router.get('/terminated',
  companyMiddleware,
  checkAnyPermission([PERMISSIONS.LOTES_VIEW, PERMISSIONS.CLIENTES_DETAILS]),
  getTerminatedContracts,
);

// Legal state and plan changes registered on a contract (approved outside Operix)
router.put('/:id/legal-status',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  updateLegalStatus,
);
// «Paz y salvo» issued outside Operix: whether it was and when
router.put('/:id/paz-y-salvo',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  updatePazYSalvo,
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

// «Alarma: para requerimiento»: move, set or clear the legal stage (optional PDF: the requerimiento letter)
router.put('/:id/legal-follow-up',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_LEGAL),
  updateLegalFollowUp,
);

// «Terminar contrato»: ends a sold contract and frees its lot (optional PDF: acta or letter)
router.post('/:id/terminate',
  uploadDocument.single('document'),
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_TERMINATE),
  validate(terminateContractValidation),
  terminateContract,
);

export default router;
