import express from 'express';
import multer from 'multer';
import { protect, checkPermission, checkAnyPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getUnits, getUnit, getUnitStatement, postUnit, postGenerateUnits, putUnit, getImportTemplate, postImportUnits,
} from '../controllers/complexUnits.controller.js';
import { MAX_IMPORT_BYTES } from '../services/complex/unitImport.service.js';
import AppError from '../utils/AppError.js';
import {
  getConcepts, postConcept, postConceptPreview, putConcept, postConceptIncrease,
  getRuns, getRunDetail, postDraftRun, postIssueRun, postVoidRun, getCharges, postCharge, postVoidCharge, getSettings, putSettings,
} from '../controllers/complexBilling.controller.js';
import { getPeople, postResident, putResident, postEndResident, postChangeOwner } from '../controllers/complexResidents.controller.js';
import {
  getPayments, getPaymentReceipt, postPaymentPreview, postPayment, postReversePayment,
} from '../controllers/complexPayments.controller.js';
import { getSummary, getOverdueReport, getCollectionsReport } from '../controllers/complexReports.controller.js';

// Residential complex: apartments, charges and payments. Only a residential_complex tenant can use it.
const router = express.Router();

const SHEET_TYPES = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel', 'text/csv', 'application/octet-stream',
];
const sheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_BYTES },
  fileFilter: (req, file, cb) => {
    if (SHEET_TYPES.includes(file.mimetype) || /\.(xlsx|xls|csv)$/i.test(file.originalname || '')) cb(null, true);
    else cb(new AppError('Sube un archivo de Excel (.xlsx)', 400), false);
  },
}).single('file');

/** The units file, in memory; a file over the limit is a 400 the screen can show. */
const uploadSheet = (req, res, next) => sheetUpload(req, res, (error) => {
  if (error instanceof multer.MulterError) {
    return next(new AppError(error.code === 'LIMIT_FILE_SIZE' ? 'El archivo pesa más de 5 MB' : 'No pudimos recibir el archivo', 400));
  }
  return next(error);
});

router.use(protect, tenantMiddleware, requireBusinessType('residential_complex'), companyMiddleware);

router.get('/units', checkPermission(PERMISSIONS.UNIDADES_VIEW), getUnits);
router.get('/units/import/template', checkPermission(PERMISSIONS.UNIDADES_VIEW), getImportTemplate);
router.post('/units/import', checkPermission(PERMISSIONS.UNIDADES_MANAGE), uploadSheet, postImportUnits);
router.get('/units/:id', checkPermission(PERMISSIONS.UNIDADES_VIEW), getUnit);
router.get('/units/:id/statement', checkAnyPermission([PERMISSIONS.COBROS_VIEW, PERMISSIONS.RECAUDOS_VIEW]), getUnitStatement);
router.post('/units/generate', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postGenerateUnits);
router.post('/units', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postUnit);
router.put('/units/:id', checkPermission(PERMISSIONS.UNIDADES_MANAGE), putUnit);
router.get('/people', checkPermission(PERMISSIONS.UNIDADES_VIEW), getPeople);
router.post('/units/:id/residents', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postResident);
router.post('/units/:id/change-owner', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postChangeOwner);
router.put('/residents/:id', checkPermission(PERMISSIONS.UNIDADES_MANAGE), putResident);
router.post('/residents/:id/end', checkPermission(PERMISSIONS.UNIDADES_MANAGE), postEndResident);
router.get('/concepts', checkPermission(PERMISSIONS.COBROS_VIEW), getConcepts);
router.post('/concepts/preview', checkPermission(PERMISSIONS.COBROS_VIEW), postConceptPreview);
router.post('/concepts', checkPermission(PERMISSIONS.COBROS_MANAGE), postConcept);
router.put('/concepts/:id', checkPermission(PERMISSIONS.COBROS_MANAGE), putConcept);
router.post('/concepts/:id/increase', checkPermission(PERMISSIONS.COBROS_MANAGE), postConceptIncrease);
router.get('/runs', checkPermission(PERMISSIONS.COBROS_VIEW), getRuns);
router.post('/runs/draft', checkPermission(PERMISSIONS.COBROS_MANAGE), postDraftRun);
router.get('/runs/:id', checkPermission(PERMISSIONS.COBROS_VIEW), getRunDetail);
router.post('/runs/:id/issue', checkPermission(PERMISSIONS.COBROS_MANAGE), postIssueRun);
router.post('/runs/:id/void', checkPermission(PERMISSIONS.COBROS_MANAGE), postVoidRun);
router.get('/charges', checkPermission(PERMISSIONS.COBROS_VIEW), getCharges);
router.post('/charges', checkPermission(PERMISSIONS.COBROS_MANAGE), postCharge);
router.post('/charges/:id/void', checkPermission(PERMISSIONS.COBROS_MANAGE), postVoidCharge);
router.get('/settings', checkPermission(PERMISSIONS.COBROS_VIEW), getSettings);
router.put('/settings', checkPermission(PERMISSIONS.COBROS_MANAGE), putSettings);
router.get('/payments', checkPermission(PERMISSIONS.RECAUDOS_VIEW), getPayments);
router.get('/payments/:id/receipt', checkPermission(PERMISSIONS.RECAUDOS_VIEW), getPaymentReceipt);
router.post('/payments/preview', checkPermission(PERMISSIONS.RECAUDOS_VIEW), postPaymentPreview);
router.post('/payments', checkPermission(PERMISSIONS.RECAUDOS_MANAGE), postPayment);
router.post('/payments/:id/reverse', checkPermission(PERMISSIONS.RECAUDOS_MANAGE), postReversePayment);
// Summary and reports: whoever sees the charges or the payments (the contador included)
const REPORT_VIEW = checkAnyPermission([PERMISSIONS.COBROS_VIEW, PERMISSIONS.RECAUDOS_VIEW]);
router.get('/summary', REPORT_VIEW, getSummary);
router.get('/reports/overdue', REPORT_VIEW, getOverdueReport);
router.get('/reports/collections', REPORT_VIEW, getCollectionsReport);

export default router;
