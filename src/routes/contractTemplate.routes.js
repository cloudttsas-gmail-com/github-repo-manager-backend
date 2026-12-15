import express from 'express';
import {
  getFields,
  getTemplates,
  getOneTemplate,
  postTemplate,
  putTemplate,
  postPublish,
  getVersions,
  postRestore,
  postDefault,
  deleteTemplate,
  previewTemplate,
} from '../controllers/contractDocument.controller.js';
import { protect, checkPermission, checkAnyPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';

const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));
router.use(companyMiddleware);

// Contract templates of the active project: whoever configures the project edits them; those who
// generate contracts (legal, sales) read them
const READ = checkAnyPermission([PERMISSIONS.CONFIG_TENANT, PERMISSIONS.CONTRATOS_LEGAL, PERMISSIONS.LOTES_SALE]);
const WRITE = checkPermission(PERMISSIONS.CONFIG_TENANT);

router.get('/fields', READ, getFields);
router.get('/', READ, getTemplates);
router.post('/', WRITE, postTemplate);
router.get('/:id', READ, getOneTemplate);
router.put('/:id', WRITE, putTemplate);
router.delete('/:id', WRITE, deleteTemplate);
router.post('/:id/publish', WRITE, postPublish);
router.get('/:id/versions', READ, getVersions);
router.post('/:id/restore', WRITE, postRestore);
router.post('/:id/default', WRITE, postDefault);
router.post('/:id/preview', READ, previewTemplate);

export default router;
