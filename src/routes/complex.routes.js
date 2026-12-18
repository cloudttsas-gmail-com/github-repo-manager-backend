import express from 'express';
import { protect, checkPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import { getUnits, getUnit, postUnit, postGenerateUnits, putUnit } from '../controllers/complexUnits.controller.js';
import { getPeople, postResident, putResident, postEndResident, postChangeOwner } from '../controllers/complexResidents.controller.js';

// Residential complex: apartments, charges and payments. Only a residential_complex tenant can use it.
const router = express.Router();

router.use(protect, tenantMiddleware, requireBusinessType('residential_complex'), companyMiddleware);

router.get('/units', checkPermission(PERMISSIONS.UNIDADES_VIEW), getUnits);
router.get('/units/:id', checkPermission(PERMISSIONS.UNIDADES_VIEW), getUnit);
router.post('/units/generate', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postGenerateUnits);
router.post('/units', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postUnit);
router.put('/units/:id', checkPermission(PERMISSIONS.UNIDADES_MANAGE), putUnit);
router.get('/people', checkPermission(PERMISSIONS.UNIDADES_VIEW), getPeople);
router.post('/units/:id/residents', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postResident);
router.post('/units/:id/change-owner', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postChangeOwner);
router.put('/residents/:id', checkPermission(PERMISSIONS.UNIDADES_MANAGE), putResident);
router.post('/residents/:id/end', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postEndResident);

export default router;
