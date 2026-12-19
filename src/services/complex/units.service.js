import mongoose from 'mongoose';
import PropertyUnit, { UNIT_KINDS, UNIT_STATUSES, UNIT_COLLATION } from '../../models/PropertyUnit.js';
import Charge, { OPEN_CHARGE_STATUSES } from '../../models/Charge.js';
import AppError from '../../utils/AppError.js';

// Kinds that count as units of the complex (plan and billing); parking lots and storage rooms do not
export const BILLABLE_KINDS = ['apartment', 'house', 'commercial'];

export const MAX_GENERATED_UNITS = 1000;
const MAX_PER_FLOOR = 99;
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/** Numbers of a tower: floor 1, unit 3 → '103'; floor 10, unit 12 → '1012'. */
export const generateUnits = ({ block, floors, perFloor, startFloor = 1, kind = 'apartment' }) => {
  const units = [];
  for (let floor = startFloor; floor < startFloor + floors; floor += 1) {
    for (let n = 1; n <= perFloor; n += 1) units.push({ block, number: String(floor * 100 + n), kind });
  }
  return units;
};

const isInteger = (value) => Number.isInteger(value);
const clean = (value) => (typeof value === 'string' ? value.trim() : value);

// Sorting only: numbers compare by value ('102' before '1012'); the unique index keeps UNIT_COLLATION
const LIST_COLLATION = { ...UNIT_COLLATION, numericOrdering: true };

/** A text field: a string or a number, trimmed. Anything else (object, array, boolean) is a 400. */
export const textOf = (value, label, max) => {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') throw new AppError(`${label} no es válido`, 400);
  return String(value).trim().slice(0, max);
};

/** Coefficient in percent: null, or more than 0 up to 100, rounded to 6 decimals. */
export const cleanCoefficient = (value) => {
  if (value === null || value === '' || value === undefined) return null;
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw new AppError('El coeficiente debe ser mayor que 0 y máximo 100', 400);
  return Math.round(n * 1e6) / 1e6;
};

export const cleanArea = (value) => {
  if (value === null || value === '' || value === undefined) return null;
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n < 0) throw new AppError('El área privada debe ser un número válido', 400);
  return n;
};

/** What a request may set on a unit. Only the keys that come are returned. */
const readFields = (body, { partial }) => {
  const fields = {};
  if (body.block !== undefined || !partial) fields.block = textOf(body.block, 'La torre o bloque', 40);
  if (body.number !== undefined || !partial) {
    fields.number = textOf(body.number, 'El número de la unidad', 40);
    if (!fields.number) throw new AppError('Escribe el número de la unidad', 400);
  }
  if (body.kind !== undefined || !partial) {
    fields.kind = body.kind ?? 'apartment';
    if (!UNIT_KINDS.includes(fields.kind)) throw new AppError('El tipo de unidad no es válido', 400);
  }
  if (body.status !== undefined) {
    if (!UNIT_STATUSES.includes(body.status)) throw new AppError('El estado de la unidad no es válido', 400);
    fields.status = body.status;
  }
  if (body.unitType !== undefined) fields.unitType = textOf(body.unitType, 'El tipo de apartamento', 60);
  if (body.stage !== undefined) fields.stage = textOf(body.stage, 'La etapa', 60);
  if (body.coefficient !== undefined) fields.coefficient = cleanCoefficient(body.coefficient);
  if (body.privateArea !== undefined) fields.privateArea = cleanArea(body.privateArea);
  if (body.parentUnitId !== undefined) fields.parentUnitId = body.parentUnitId || null;
  return fields;
};

const DUPLICATE = 'Ya existe una unidad con ese número en esa torre o bloque';

export const scopeOf = (user) => ({ tenantId: user.tenantId, companyId: user.companyId });

/** A unit of this complex, or 404. */
export const findUnit = async (user, id, session) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('No encontramos esa unidad', 404);
  const unit = await PropertyUnit.findOne({ _id: id, ...scopeOf(user) }).session(session || null);
  if (!unit) throw new AppError('No encontramos esa unidad', 404);
  return unit;
};

const checkParent = async (user, parentUnitId, selfId) => {
  if (!parentUnitId) return;
  if (selfId && String(parentUnitId) === String(selfId)) throw new AppError('Una unidad no puede depender de sí misma', 400);
  await findUnit(user, parentUnitId);
};

const oid = (value) => new mongoose.Types.ObjectId(String(value));

/**
 * What each unit still owes on its charges: Σ (amount − paid − discount) of its pending and partial
 * charges, as a Map unitId → pesos. One aggregate for any number of units.
 */
export const chargeBalances = async (scope, unitIds, session) => {
  if (!unitIds.length) return new Map();
  const rows = await Charge.aggregate([
    {
      $match: {
        tenantId: oid(scope.tenantId), companyId: oid(scope.companyId), unitId: { $in: unitIds.map(oid) }, status: { $in: OPEN_CHARGE_STATUSES },
      },
    },
    { $group: { _id: '$unitId', balance: { $sum: { $subtract: ['$amount', { $add: ['$paidAmount', '$discountApplied'] }] } } } },
  ]).session(session || null);
  return new Map(rows.map((r) => [String(r._id), r.balance]));
};

/**
 * What the screens show for a unit. `balance` is what it owes on its charges (`owed`, from
 * chargeBalances) plus its opening balance while that has not become a charge (nor had its charge voided).
 */
export const unitView = (unit, owed = 0) => {
  const data = typeof unit.toObject === 'function' ? unit.toObject() : { ...unit };
  const opening = data.openingBalanceChargeId || data.openingBalance?.voidedAt ? 0 : (data.openingBalance?.amount || 0);
  return { ...data, balance: owed + opening };
};

/** The views of several units with their balances: one aggregate. */
export const unitViews = async (scope, units, session) => {
  const balances = await chargeBalances(scope, units.map((u) => u._id), session);
  return units.map((u) => unitView(u, balances.get(String(u._id)) || 0));
};

export const unitWithBalance = async (scope, unit, session) => (await unitViews(scope, [unit], session))[0];

/** Whether a unit owes anything: a pending or partial charge, or an opening balance not charged yet. */
export const unitOwes = async (unit, session) => {
  if (!unit.openingBalanceChargeId && !unit.openingBalance?.voidedAt && unit.openingBalance?.amount > 0) return true;
  return !!(await Charge.exists({ unitId: unit._id, status: { $in: OPEN_CHARGE_STATUSES } }).session(session || null));
};

export const OWES_TO_INACTIVATE = 'Este apartamento tiene cargos pendientes. Recibe el pago o anúlalos antes de inactivarlo';
export const OWES_TO_CHANGE_KIND = 'Este apartamento tiene cargos pendientes. Recibe el pago o anúlalos antes de cambiar su clase';

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const listUnits = async (user, query = {}) => {
  const filter = scopeOf(user);
  if (query.block !== undefined && query.block !== '') filter.block = String(query.block).trim();
  if (UNIT_STATUSES.includes(query.status)) filter.status = query.status;
  if (UNIT_KINDS.includes(query.kind)) filter.kind = query.kind;
  const search = String(query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ number: rx }, { block: rx }, { unitType: rx }];
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const [units, total] = await Promise.all([
    PropertyUnit.find(filter).collation(LIST_COLLATION).sort({ block: 1, number: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    PropertyUnit.countDocuments(filter).collation(UNIT_COLLATION),
  ]);
  return { units: await unitViews(user, units), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

export const createUnit = async (user, body) => {
  const fields = readFields(body, { partial: false });
  await checkParent(user, fields.parentUnitId);
  try {
    return await PropertyUnit.create({ ...fields, ...scopeOf(user) });
  } catch (error) {
    if (error.code === 11000) throw new AppError(DUPLICATE, 409);
    throw error;
  }
};

/**
 * Changes a unit. One that owes keeps its charges where they are: it is not inactivated nor moved to
 * another kind (409). The check and the write share a transaction (an opening balance being charged
 * at the same time is a write conflict and retries); a charge created meanwhile by an issue is caught
 * by a second look after the write, which puts back the whole change, only if every field still is
 * what this call wrote, and tells `onReverted(details)` (the audit).
 */
export const updateUnit = async (user, id, body, { onReverted } = {}) => {
  const fields = readFields(body, { partial: true });
  const session = await mongoose.startSession();
  let unit;
  let guarded = null;
  try {
    await session.withTransaction(async () => {
      unit = await findUnit(user, id, session);
      if (fields.parentUnitId !== undefined) await checkParent(user, fields.parentUnitId, unit._id);
      const leaving = fields.status === 'inactive' && unit.status !== 'inactive';
      const newKind = fields.kind !== undefined && fields.kind !== unit.kind;
      guarded = null;
      if (leaving || newKind) {
        if (await unitOwes(unit, session)) throw new AppError(leaving ? OWES_TO_INACTIVATE : OWES_TO_CHANGE_KIND, 409);
        guarded = {
          message: leaving ? OWES_TO_INACTIVATE : OWES_TO_CHANGE_KIND,
          before: Object.fromEntries(Object.keys(fields).map((key) => [key, unit.get(key) ?? null])),
        };
      }
      unit.set(fields);
      await unit.save({ session });
    });
  } catch (error) {
    if (error.code === 11000) throw new AppError(DUPLICATE, 409);
    throw error;
  } finally {
    await session.endSession();
  }
  if (guarded && await unitOwes(unit)) {
    const written = Object.fromEntries(Object.keys(fields).map((key) => [key, unit.get(key) ?? null]));
    // Only if nobody changed it since: every field this call wrote is still as it wrote it
    const reverted = await PropertyUnit.updateOne({ _id: unit._id, ...written }, { $set: guarded.before });
    if (reverted.modifiedCount) await onReverted?.({ unitId: String(unit._id), before: guarded.before, written });
    throw new AppError(guarded.message, 409);
  }
  return unit;
};

/** Creates the towers' units that are missing. Answers how many it created and how many existed. */
export const generateComplexUnits = async (user, body) => {
  const { floors, perFloor } = body;
  const startFloor = body.startFloor ?? 1;
  const kind = body.kind ?? 'apartment';
  const block = textOf(body.block, 'La torre o bloque', 40);
  if (![floors, perFloor, startFloor].every(isInteger) || floors < 1 || perFloor < 1 || startFloor < 0) {
    throw new AppError('Escribe cuántos pisos y cuántas unidades por piso', 400);
  }
  if (perFloor > MAX_PER_FLOOR) throw new AppError('Máximo 99 unidades por piso', 400);
  if (!UNIT_KINDS.includes(kind)) throw new AppError('El tipo de unidad no es válido', 400);
  if (floors * perFloor > MAX_GENERATED_UNITS) throw new AppError(`Se pueden crear máximo ${MAX_GENERATED_UNITS} unidades a la vez`, 400);

  const wanted = generateUnits({ block, floors, perFloor, startFloor, kind });
  const scope = scopeOf(user);
  const found = await PropertyUnit.find({ ...scope, kind, block, number: { $in: wanted.map((u) => u.number) } })
    .collation(UNIT_COLLATION).select('number').lean();
  const have = new Set(found.map((u) => u.number.toLowerCase()));
  const missing = wanted.filter((u) => !have.has(u.number.toLowerCase()));
  let created = 0;
  if (missing.length) {
    try {
      const inserted = await PropertyUnit.insertMany(missing.map((u) => ({ ...u, ...scope })), { ordered: false });
      created = inserted.length;
    } catch (error) {
      // Another request created some of them at the same time: those count as existing
      if (error.code !== 11000 && !error.writeErrors) throw error;
      created = error.insertedDocs?.length ?? missing.length - (error.writeErrors?.length || 0);
    }
  }
  return { created, existing: wanted.length - created };
};
