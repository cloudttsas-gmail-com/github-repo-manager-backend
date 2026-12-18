import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  listUnits, findUnit, createUnit, updateUnit, generateComplexUnits, unitView,
} from '../services/complex/units.service.js';
import { withContactNames, unitWithPeople } from '../services/complex/residents.service.js';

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
  const unit = await updateUnit(req.user, req.params.id, req.body);
  await logAudit(req, { action: 'UPDATE_UNIT', module: 'COMPLEX_UNITS', targetId: String(unit._id), details: { fields: Object.keys(req.body) } });
  res.json({ success: true, data: unitView(unit) });
});
