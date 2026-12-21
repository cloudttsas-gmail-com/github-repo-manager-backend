import express from 'express';
import { 
  getBanks, 
  createBank, 
  updateBank, 
  deleteBank, 
  bulkCreateBanks,
  importBanksExcel,
  toggleAllBanks,
} from '../controllers/bank.controller.js';
import multer from 'multer';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { companyMiddleware } from '../middleware/company.js';
import { asksViewAs } from '../services/viewAs.service.js';

const router = express.Router();

// Publicly accessible bank listing (context resolved inside controller via query params)
// In «Ver como» the list is the team's: the view is checked as in every other route
router.get('/', (req, res, next) => (asksViewAs(req) ? protect(req, res, next) : next()), getBanks);

// Management routes
router.use(protect, tenantMiddleware, companyMiddleware);

const upload = multer({ storage: multer.memoryStorage() });

router.post('/', checkPermission(PERMISSIONS.BANCOS_MANAGE), createBank);
router.post('/bulk', checkPermission(PERMISSIONS.BANCOS_MANAGE), bulkCreateBanks);
router.post('/import', checkPermission(PERMISSIONS.BANCOS_MANAGE), upload.single('file'), importBanksExcel);
router.put('/toggle-all', checkPermission(PERMISSIONS.BANCOS_MANAGE), toggleAllBanks);
router.put('/:id', checkPermission(PERMISSIONS.BANCOS_MANAGE), updateBank);
router.delete('/:id', checkPermission(PERMISSIONS.BANCOS_DELETE), deleteBank);

export default router;
