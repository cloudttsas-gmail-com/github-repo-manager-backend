import express from 'express';
import { protect, checkPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';

// Residential complex: apartments, charges and payments. Only a residential_complex tenant can use it.
const router = express.Router();

router.use(protect, tenantMiddleware, requireBusinessType('residential_complex'), companyMiddleware);

// Placeholder until the units service replaces it
router.get('/units', checkPermission(PERMISSIONS.UNIDADES_VIEW), (req, res) => {
  res.json({ success: true, data: [] });
});

export default router;
