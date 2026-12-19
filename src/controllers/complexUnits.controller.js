import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  listUnits, findUnit, createUnit, updateUnit, generateComplexUnits, unitView, unitWithBalance,
} from '../services/complex/units.service.js';
import { withContactNames, unitWithPeople, inTransaction } from '../services/complex/residents.service.js';
import { buildTemplate, readUnitFile, importUnits } from '../services/complex/unitImport.service.js';
import AppError from '../utils/AppError.js';
import { unitStanding, unitCredits, unitStatement } from '../services/complex/unitStatement.service.js';
import { buildUnitStatementPdf } from '../utils/unitReceipt.js';

export const getUnits = catchAsync(async (req, res) => {
  const { units, pagination } = await listUnits(req.user, req.query);
  const credits = await unitCredits(req.user, units.map((u) => u._id));
  const withCredit = units.map((u) => ({ ...u, credit: credits.get(String(u._id)) || 0 }));
  res.json({ success: true, data: await withContactNames(req.user, withCredit), pagination });
});

export const getUnit = catchAsync(async (req, res) => {
  const unit = await findUnit(req.user, req.params.id);
  const [view, standing] = await Promise.all([unitWithPeople(req.user, unit), unitStanding(req.user, unit)]);
  res.json({
    success: true,
    data: {
      ...view, overdue: standing.overdue, interestOwed: standing.interestOwed, credit: standing.credit, missingUsury: standing.missingUsury, staleUsury: standing.staleUsury,
    },
  });
});

/** The account statement of a unit: its data, or a PDF with `?format=pdf`. `from`/`to` optional. */
export const getUnitStatement = catchAsync(async (req, res) => {
  const { logo, ...data } = await unitStatement(req.user, req.params.id, req.query);
  if (req.query.format !== 'pdf') return res.json({ success: true, data });
  const pdf = await buildUnitStatementPdf({ ...data, logo });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename=estado-de-cuenta-${data.unitLabel.replace(/[^\w-]+/g, '_')}.pdf`);
  return res.send(pdf);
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
