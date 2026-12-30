import express from 'express';
import { protect, checkPermission, teamOnly } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  changeContractBuyer, changeContractDates, chooseMode, downloadReviewRows, downloadReviewTodo, getImportReview, listIssues, listReviewItems, listReviewRows, markAsRight,
  fixIssue, getIssue, mergeProjectBuyers, pauseReview, removeMark, resolveImportIssue, resumeReview,
} from '../controllers/importReview.controller.js';

// Review of the active project after an import: its wrong data, the fixes and the pause of its messages
const router = express.Router();

router.use(protect);
router.use(teamOnly);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

const canImport = checkPermission(PERMISSIONS.IMPORT_MANAGE);
const canEditClients = checkPermission(PERMISSIONS.CLIENTES_EDIT);

// Any member of the project sees the state; the lists carry buyers' data and are for whoever can fix them
router.get('/', getImportReview);
router.get('/rows', canEditClients, listReviewRows);
router.get('/rows/file', canEditClients, checkPermission(PERMISSIONS.CLIENTES_EXPORT), downloadReviewRows);
router.get('/todo', canEditClients, downloadReviewTodo);
router.get('/items', canEditClients, listReviewItems);
router.get('/issues', canEditClients, listIssues);
router.get('/issues/:id', canEditClients, getIssue);

router.put('/mode', canImport, chooseMode);
router.post('/resume', canImport, resumeReview);
router.post('/pause', canImport, pauseReview);
router.post('/marks', canImport, markAsRight);
router.delete('/marks/:id', canImport, removeMark);
router.post('/issues/:id/resolve', canImport, resolveImportIssue);
router.post('/issues/:id/fix', canImport, fixIssue);

router.put('/contracts/:id/buyer', canEditClients, changeContractBuyer);
router.put('/contracts/:id/dates', canEditClients, changeContractDates);
router.post('/buyers/merge', canEditClients, mergeProjectBuyers);

export default router;
