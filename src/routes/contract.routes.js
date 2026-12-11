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
import { uploadDocument, uploadSupportFile } from '../middleware/upload.js';
import validate from '../middleware/validate.js';
import { terminateContractValidation } from '../validators/contract.validators.js';
import { updateLegalFollowUp } from '../controllers/legalRequirement.controller.js';
import {
  getContractClauses, getRefunds, seeRefundAlerts, createRefundPayment, editRefundPayment, voidRefundPayment, transferLot,
} from '../controllers/contractClauses.controller.js';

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

// Refunds owed after a termination (contract clause): list and «visto» of my alerts
const REFUND_VIEW_PERMISSIONS = [PERMISSIONS.CARTERA_DASHBOARD, PERMISSIONS.CONTRATOS_LEGAL, PERMISSIONS.CONTRATOS_TERMINATE];
router.get('/refunds',
  companyMiddleware,
  checkAnyPermission(REFUND_VIEW_PERMISSIONS),
  getRefunds,
);
router.post('/refunds/seen',
  companyMiddleware,
  checkAnyPermission(REFUND_VIEW_PERMISSIONS),
  seeRefundAlerts,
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

// What the project clauses propose for this contract (termination by type, transfer fee)
router.get('/:id/clauses',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_TERMINATE),
  getContractClauses,
);

// A payment of the refund to the buyer or the heirs (optional support: PDF, JPG or PNG)
router.post('/:id/refund-payments',
  uploadSupportFile.single('document'),
  companyMiddleware,
  checkAnyPermission([PERMISSIONS.CONTRATOS_TERMINATE, PERMISSIONS.CONTRATOS_LEGAL]),
  createRefundPayment,
);

// Correct a refund payment (mandatory reason; replace the support or remove it with removeDocument=true)
router.patch('/:id/refund-payments/:paymentId',
  uploadSupportFile.single('document'),
  companyMiddleware,
  checkAnyPermission([PERMISSIONS.CONTRATOS_TERMINATE, PERMISSIONS.CONTRATOS_LEGAL]),
  editRefundPayment,
);

// Void a refund payment (mandatory reason): it stays in the history as «Anulado»
router.post('/:id/refund-payments/:paymentId/void',
  companyMiddleware,
  checkAnyPermission([PERMISSIONS.CONTRATOS_TERMINATE, PERMISSIONS.CONTRATOS_LEGAL]),
  voidRefundPayment,
);

// «Trasladar a otro lote»: same permission as terminating (administrators and Gerente)
router.post('/:id/transfer-lot',
  companyMiddleware,
  checkPermission(PERMISSIONS.CONTRATOS_TERMINATE),
  transferLot,
);

export default router;
