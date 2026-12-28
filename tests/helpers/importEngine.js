import cookieParser from 'cookie-parser';
import express from 'express';
import multer from 'multer';
import XLSX from 'xlsx';
import { importPreparedWorkbook } from '../../src/controllers/import.controller.js';
import { protect } from '../../src/middleware/auth.js';
import { companyMiddleware } from '../../src/middleware/company.js';
import { tenantMiddleware } from '../../src/middleware/tenant.js';

/**
 * The importer without the check of POST /api/import/excel, which refuses a project that already has
 * sales. Its rows still go over existing sales when the import wizard synchronizes a project
 * (importSync.service.js): what importing a row again does is tested through here, with the same
 * address, file and answer.
 */
const engine = express();
engine.use(express.json(), cookieParser());
engine.post('/api/import/excel', protect, tenantMiddleware, multer({ storage: multer.memoryStorage() }).single('file'), companyMiddleware, async (req, res, next) => {
  try {
    const { status, body } = await importPreparedWorkbook(req, {
      workbook: XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true }), fileName: req.file.originalname, pauseNotices: req.query.pauseNotices !== 'false',
      dryRun: req.query.dryRun === 'true',
    });
    res.status(status).json(body);
  } catch (error) { next(error); }
});

export default engine;
