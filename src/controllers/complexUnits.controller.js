import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  listUnits, findUnit, createUnit, updateUnit, generateComplexUnits, unitView, unitWithBalance,
} from '../services/complex/units.service.js';
import { withContactNames, unitWithPeople, inTransaction } from '../services/complex/residents.service.js';
import { buildTemplate, readUnitFile, importUnits } from '../services/complex/unitImport.service.js';
import AppError from '../utils/AppError.js';

export const getUnits = catchAsync(async (req, res) => {
  const { units, pagination } = await listUnits(req.user, req.query);
  res.json({ success: true, data: await withContactNames(req.user, units), pagination });
});

export const getUnit = catchAsync(async (req, res) => {
  const unit = await findUnit(req.user, req.params.id);
  res.json({ success: true, data: await unitWithPeople(req.user, unit) });
});

export const postUnit = catchAsync(async (req, res) => {
  const unit = await createUnit(req.user, req.body);
  await logAudit(req, { action: 'CREATE_UNIT', module: 'COMPLEX_UNITS', targetId: String(unit._id), details: { block: unit.block, number: unit.number, kind: unit.kind } });
  res.status(201).json({ success: true, data: unitView(unit) });
});

export const postGenerateUnits = catchAsync(async (req, res) => {
  const result = await generateComplexUnits(req.user, req.body);
  await logAudit(req, { action: 'GENERATE_UNITS', module: 'COMPLEX_UNITS', details: { block: req.body.block, floors: req.body.floors, perFloor: req.body.perFloor, ...result } });
  res.json({ success: true, data: result });
});

export const putUnit = catchAsync(async (req, res) => {
  const unit = await updateUnit(req.user, req.params.id, req.body, {
    // A charge arrived while it was being inactivated: the change was put back
    onReverted: (details) => logAudit(req, { action: 'REVERT_UNIT_UPDATE', module: 'COMPLEX_UNITS', targetId: String(req.params.id), details }),
  });
  await logAudit(req, { action: 'UPDATE_UNIT', module: 'COMPLEX_UNITS', targetId: String(unit._id), details: { fields: Object.keys(req.body) } });
  res.json({ success: true, data: await unitWithBalance(req.user, unit) });
});

export const getImportTemplate = (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename=formato-unidades.xlsx');
  res.send(buildTemplate());
};

/** Reviews (`dryRun=true`) or imports the units and owners of an Excel file. */
export const postImportUnits = catchAsync(async (req, res) => {
  if (!req.file) throw new AppError('Sube el archivo de Excel con las unidades', 400);
  const rows = readUnitFile(req.file.buffer);
  const dryRun = String(req.query.dryRun ?? req.body?.dryRun ?? '') === 'true';
  const data = await importUnits(req.user, rows, {
    dryRun,
    inTransaction,
    // Counts only: the file carries personal data
    onSaved: (session, counts) => logAudit(req, {
      action: 'IMPORT_UNITS', module: 'COMPLEX_UNITS', session, details: { ...counts, rows: rows.length },
    }),
  });
  res.json({ success: true, data });
});
