import express from 'express';
import { 
  createTenantWithAdmin, 
  getAllTenants, 
  updateTenant,
  getMyTenant,
  updateMyTenant
} from '../controllers/tenant.controller.js';
import { protect, restrictTo } from '../middleware/auth.js';
import AppError from '../utils/AppError.js';

const router = express.Router();

router.use(protect);

// Routes for Tenant Admin (managing their own Tenant)
router.get('/me', getMyTenant);
// The superadmin edits a tenant with PUT /:id; here only while they see the app as its owner («Ver como»),
// because their own tenant is Operix
const notOwnTenantOfSuperadmin = (req, res, next) => (
  req.user.role === 'superadmin' ? next(new AppError('You do not have permission to perform this action', 403)) : next()
);
router.put('/me', restrictTo('tenant_admin', 'superadmin'), notOwnTenantOfSuperadmin, updateMyTenant);

// Only superadmins can manage other tenants
router.use(restrictTo('superadmin'));

router.get('/all', getAllTenants);
router.post('/create-with-admin', createTenantWithAdmin);
router.put('/:id', updateTenant);

export default router;
