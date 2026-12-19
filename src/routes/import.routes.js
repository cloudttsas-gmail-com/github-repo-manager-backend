import express from 'express';
import multer from 'multer';
import {
  importExcel, exportExcel, downloadTemplate, downloadLotsOnlyTemplate, importLotsOnly, getUpdatableColumns, updateColumnsFromFile,
} from '../controllers/import.controller.js';
import {
  downloadBehind, downloadPrepared, downloadTodo, exportClientFormat, getAnonymizeOptions, getImportFields, getImportProfile, getSyncStatus, importPrepared, inspectImportFile, prepareImport,
  previewAnonymized, saveImportProfile, saveSyncBaseline, syncPrepared,
} from '../controllers/importWizard.controller.js';
import AppError from '../utils/AppError.js';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';

const router = express.Router();

// Multer config
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      file.mimetype === 'application/vnd.ms-excel' ||
      file.mimetype === 'text/csv'
    ) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel and CSV files are allowed'), false);
    }
  },
});

// The wizard reads a client's own file: the browser's type for a CSV varies, so the extension counts too
const SHEET_FILE = /\.(xlsx|xls|csv)$/i;
const uploadSheet = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (SHEET_FILE.test(file.originalname || '')
    ? cb(null, true)
    : cb(new AppError('Sube un archivo de Excel (.xlsx o .xls) o un CSV', 400), false)),
});
const sheetFile = (req, res, next) => uploadSheet.single('file')(req, res, (error) => {
  if (error?.code === 'LIMIT_FILE_SIZE') return next(new AppError('El archivo pesa más de 10 MB', 400));
  return next(error);
});
const canImport = checkPermission(PERMISSIONS.IMPORT_MANAGE);

// Import wizard: the columns of the template explained, a first look at a file and the project's saved profile
router.get('/fields', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, getImportFields);
router.post('/inspect', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, inspectImportFile);
router.get('/profile', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, getImportProfile);
router.put('/profile', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, saveImportProfile);
// The wizard's file as it would be imported (nothing written), its import, and the normalized file to download
router.post('/prepare', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, prepareImport);
router.post('/prepared', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, importPrepared);
router.post('/prepared/download', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, downloadPrepared);
// What the client has to correct in its own file, as a PDF or a spreadsheet (step E)
router.post('/prepared/todo', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, downloadTodo);
// The portfolio of Operix written in the columns of the client's own file
router.post('/export/client', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, exportClientFormat);
// Step C: a project that already has data is compared with its last import and only what changed is applied
// Step D: the anonymized copy of a file, for tests — what can be chosen and how the copy would be
router.get('/anonymize', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, getAnonymizeOptions);
router.post('/anonymize/preview', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, previewAnonymized);
router.get('/sync', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, getSyncStatus);
router.post('/sync', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, syncPrepared);
router.post('/sync/baseline', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, saveSyncBaseline);
router.post('/sync/behind', protect, canImport, tenantMiddleware, requireBusinessType('real_estate'), sheetFile, companyMiddleware, downloadBehind);

// Route for Excel import (requires company context)
router.post('/excel', protect, checkPermission(PERMISSIONS.IMPORT_MANAGE), tenantMiddleware, requireBusinessType('real_estate'), upload.single('file'), companyMiddleware, importExcel);

// «Actualizar columnas»: change chosen columns of the contracts an imported file matches (same permission as the import)
router.get('/update-columns', protect, requireBusinessType('real_estate'), checkPermission(PERMISSIONS.IMPORT_MANAGE), getUpdatableColumns);
router.post('/update-columns', protect, checkPermission(PERMISSIONS.IMPORT_MANAGE), tenantMiddleware, requireBusinessType('real_estate'), upload.single('file'), companyMiddleware, updateColumnsFromFile);

// Route for Lot-only Excel import (requires company context)
// It creates and updates units, so it asks for the same permissions as creating and editing one
router.post('/excel-lots', protect, checkPermission(PERMISSIONS.LOTES_CREATE), checkPermission(PERMISSIONS.LOTES_EDIT), tenantMiddleware, requireBusinessType('real_estate'), upload.single('file'), companyMiddleware, importLotsOnly);

// Route for Excel export (requires company context)
// The whole project's buyers, contracts and quotas: only roles that may export clients
router.get('/export', protect, tenantMiddleware, requireBusinessType('real_estate'), companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_EXPORT), exportExcel);

// Route for Excel template download (public)
router.get('/template', downloadTemplate);

// Route for Lot-only Excel template download (public)
router.get('/template-lots', downloadLotsOnlyTemplate);

export default router;

