import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  inTransaction, listPeople, addResident, updateResident, endResident, changeOwner,
} from '../services/complex/residents.service.js';

export const getPeople = catchAsync(async (req, res) => {
  const { people, pagination } = await listPeople(req.user, req.query);
  res.json({ success: true, data: people, pagination });
});

export const postResident = catchAsync(async (req, res) => {
  const data = await inTransaction(async (session) => {
    const result = await addResident(req.user, req.params.id, req.body, session);
    await logAudit(req, {
      action: 'ADD_UNIT_RESIDENT', module: 'COMPLEX_UNITS', targetId: String(req.params.id), session,
      details: { residentId: String(result.resident._id), clientId: String(result.person._id), role: result.resident.role },
    });
    return result;
  });
  res.status(201).json({ success: true, data });
});

export const putResident = catchAsync(async (req, res) => {
  const data = await inTransaction((session) => updateResident(req.user, req.params.id, req.body, session));
  await logAudit(req, { action: 'UPDATE_UNIT_RESIDENT', module: 'COMPLEX_UNITS', targetId: String(req.params.id), details: { fields: Object.keys(req.body) } });
  res.json({ success: true, data });
});

export const postEndResident = catchAsync(async (req, res) => {
  const data = await inTransaction(async (session) => {
    const result = await endResident(req.user, req.params.id, req.body, session);
    await logAudit(req, {
      action: 'END_UNIT_RESIDENT', module: 'COMPLEX_UNITS', targetId: String(req.params.id), session,
      details: { unitId: String(result.resident.unitId), clientId: String(result.resident.clientId), to: result.resident.to },
    });
    return result;
  });
  res.json({ success: true, data });
});

export const postChangeOwner = catchAsync(async (req, res) => {
  const data = await inTransaction(async (session) => {
    const result = await changeOwner(req.user, req.params.id, req.body, session);
    await logAudit(req, {
      action: 'CHANGE_UNIT_OWNER', module: 'COMPLEX_UNITS', targetId: String(req.params.id), session,
      details: { newOwnerId: String(result.person._id), from: result.resident.from, closed: result.closed, closedContactId: result.closedContactId ? String(result.closedContactId) : null, pendingBalance: result.pendingBalance },
    });
    return result;
  });
  res.json({ success: true, data });
});
