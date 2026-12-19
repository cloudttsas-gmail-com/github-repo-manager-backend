import mongoose from 'mongoose';
import Client from '../../models/Client.js';
import UnitResident, { RESIDENT_ROLES } from '../../models/UnitResident.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import AppError from '../../utils/AppError.js';
import { bogotaYmd, parseBusinessDate } from '../../utils/dates.js';
import { phoneKey } from '../../utils/sharedAccount.js';
import { findUnit, scopeOf, unitWithBalance } from './units.service.js';

const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const NOT_FOUND_PERSON = 'No encontramos a esa persona';
const NOT_FOUND_RESIDENT = 'No encontramos ese registro';
const ALREADY_IN_UNIT = 'Esa persona ya está registrada en esta unidad';
const NEEDS_CONTACT = 'Elige otro contacto de cobro antes de quitar a este';

/** Runs `fn(session)` in a transaction. */
export const inTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await fn(session); });
    return result;
  } catch (error) {
    if (error.code === 11000) {
      const keys = Object.keys(error.keyPattern || error.keyValue || {});
      if (keys.includes('isBillingContact')) throw new AppError('Este apartamento ya tiene un contacto de cobro. Intenta de nuevo', 409);
      if (keys.includes('clientId')) throw new AppError(ALREADY_IN_UNIT, 409);
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const oid = (value) => new mongoose.Types.ObjectId(String(value));
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- input

/** A 'YYYY-MM-DD' day of Bogotá; today when it does not come. */
const cleanDay = (value, label) => {
  if (value === undefined || value === null || value === '') return bogotaYmd();
  const valid = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && bogotaYmd(parseBusinessDate(value, new Date(NaN))) === value;
  if (!valid) throw new AppError(`${label} no es una fecha válida`, 400);
  return value;
};

const textOf = (value, label, max) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') throw new AppError(`${label} no es válido`, 400);
  return String(value).trim().slice(0, max);
};

/** What a request may say about a person; only the keys that come are returned, cleaned. */
export const readPerson = (person, { nameRequired }) => {
  if (!person || typeof person !== 'object' || Array.isArray(person)) throw new AppError('Escribe el nombre de la persona', 400);
  const data = {};
  if (person.name !== undefined || nameRequired) {
    data.name = textOf(person.name, 'El nombre', 120);
    if (!data.name) throw new AppError('Escribe el nombre de la persona', 400);
  }
  if (person.idNumber !== undefined) data.idNumber = textOf(person.idNumber, 'El documento', 40).replace(/[\s.,]/g, '');
  if (person.phone !== undefined) {
    const raw = textOf(person.phone, 'El celular', 40);
    data.phone = raw ? phoneKey(raw) : '';
    if (raw && !/^\d{7,15}$/.test(data.phone)) throw new AppError('El celular no es válido', 400);
  }
  if (person.email !== undefined) {
    data.email = textOf(person.email, 'El correo', 150).toLowerCase();
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) throw new AppError('El correo no es válido', 400);
  }
  return data;
};

/** What the administration still has to ask a person for. */
export const missingOf = (person) => [
  ...(person.phone ? [] : ['phone']),
  ...(person.idNumber ? [] : ['idNumber']),
];

// ---------------------------------------------------------------- people

export const applyPerson = (client, data) => {
  for (const key of ['name', 'idNumber', 'phone', 'email']) {
    // An empty value never erases what is already known
    if (data[key]) client.set(key, data[key]);
  }
  if (data.phone) client.set('phones', [data.phone]);
};

/**
 * The person of the complex: the Client with that document in this company (updated with what comes),
 * or a new one. Without a document it is always a new person.
 */
export const upsertPerson = async (scope, person, session) => {
  const data = readPerson(person, { nameRequired: true });
  const found = data.idNumber
    ? await Client.findOne({ ...scopeOf(scope), idNumber: data.idNumber }).session(session || null)
    : null;
  if (found) {
    applyPerson(found, data);
    await found.save({ session });
    return found;
  }
  const client = new Client({ ...scopeOf(scope), name: data.name });
  applyPerson(client, data);
  await client.save({ session });
  return client;
};

/** A person of this complex by id, or a person to upsert. */
const resolvePerson = async (scope, person, session) => {
  if (person && typeof person === 'object' && person.clientId !== undefined) {
    if (!mongoose.isValidObjectId(person.clientId)) throw new AppError(NOT_FOUND_PERSON, 404);
    const client = await Client.findOne({ _id: person.clientId, ...scopeOf(scope) }).session(session || null);
    if (!client) throw new AppError(NOT_FOUND_PERSON, 404);
    return client;
  }
  return upsertPerson(scope, person, session);
};

const findResident = async (scope, id, session) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(NOT_FOUND_RESIDENT, 404);
  const resident = await UnitResident.findOne({ _id: id, ...scopeOf(scope) }).session(session || null);
  if (!resident) throw new AppError(NOT_FOUND_RESIDENT, 404);
  return resident;
};

const currentOf = (unitId) => ({ unitId, to: null });

/** The links of a unit that are current: one query (with the person). */
const currentLinks = (scope, unitIds) => UnitResident.aggregate([
  { $match: { ...scopeOf({ tenantId: oid(scope.tenantId), companyId: oid(scope.companyId) }), unitId: { $in: unitIds.map(oid) }, to: null } },
  { $lookup: { from: Client.collection.name, localField: 'clientId', foreignField: '_id', as: 'person' } },
  { $unwind: '$person' },
  { $sort: { from: 1, _id: 1 } },
]);

const linkView = (link) => ({
  residentId: link._id,
  clientId: link.clientId,
  name: link.person.name || '',
  idNumber: link.person.idNumber || '',
  phone: link.person.phone || '',
  email: link.person.email || '',
  role: link.role,
  from: link.from,
  isBillingContact: link.isBillingContact,
  missing: missingOf(link.person),
});

/** Adds `contactName` (the billing contact, '' when none) to the units of a list: one query. */
export const withContactNames = async (scope, units) => {
  if (!units.length) return units;
  const links = await UnitResident.aggregate([
    { $match: { tenantId: oid(scope.tenantId), companyId: oid(scope.companyId), unitId: { $in: units.map((u) => oid(u._id)) }, to: null, isBillingContact: true } },
    { $lookup: { from: Client.collection.name, localField: 'clientId', foreignField: '_id', as: 'person' } },
    { $unwind: '$person' },
    { $project: { unitId: 1, name: '$person.name' } },
  ]);
  const names = new Map(links.map((l) => [String(l.unitId), l.name || '']));
  return units.map((u) => ({ ...u, contactName: names.get(String(u._id)) || '' }));
};

/** The owners a unit had before: its ended owner links, the latest to leave first (with the person). */
const pastOwnerLinks = (scope, unitId) => UnitResident.aggregate([
  { $match: { ...scopeOf({ tenantId: oid(scope.tenantId), companyId: oid(scope.companyId) }), unitId: oid(unitId), role: 'owner', to: { $ne: null } } },
  { $lookup: { from: Client.collection.name, localField: 'clientId', foreignField: '_id', as: 'person' } },
  { $unwind: '$person' },
  { $sort: { to: -1, _id: -1 } },
]);

/**
 * A unit for the detail: its numbers, the billing contact, the current owners, the other residents and
 * `pastOwners` ({ name, idNumber, from, to }, the latest to leave first). Two extra queries.
 */
export const unitWithPeople = async (scope, unit) => {
  const [current, past] = await Promise.all([currentLinks(scope, [unit._id]), pastOwnerLinks(scope, unit._id)]);
  const links = current.map(linkView);
  const view = await unitWithBalance(scope, unit);
  return {
    ...view,
    contactName: links.find((l) => l.isBillingContact)?.name || '',
    owners: links.filter((l) => l.role === 'owner'),
    residents: links.filter((l) => l.role !== 'owner'),
    pastOwners: past.map((l) => ({
      name: l.person.name || '', idNumber: l.person.idNumber || '', from: l.from, to: l.to,
    })),
  };
};

export const listPeople = async (scope, query = {}) => {
  const filter = scopeOf(scope);
  const search = String(query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    const digits = phoneKey(search);
    filter.$or = [{ name: rx }, { idNumber: rx }, { phone: rx }, { email: rx }];
    if (digits.length >= 4) filter.$or.push({ phone: new RegExp(escapeRegex(digits)) });
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const [people, total] = await Promise.all([
    Client.find(filter).sort({ name: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Client.countDocuments(filter),
  ]);
  const links = people.length
    ? await UnitResident.find({ ...scopeOf(scope), clientId: { $in: people.map((p) => p._id) }, to: null }).lean()
    : [];
  const units = links.length
    ? await PropertyUnit.find({ ...scopeOf(scope), _id: { $in: links.map((l) => l.unitId) } }).select('block number kind').lean()
    : [];
  const unitById = new Map(units.map((u) => [String(u._id), u]));
  const data = people.map((p) => ({
    _id: p._id,
    name: p.name,
    idNumber: p.idNumber || '',
    phone: p.phone || '',
    email: p.email || '',
    missing: missingOf(p),
    units: links.filter((l) => String(l.clientId) === String(p._id) && unitById.has(String(l.unitId))).map((l) => {
      const u = unitById.get(String(l.unitId));
      return { unitId: l.unitId, residentId: l._id, block: u.block, number: u.number, kind: u.kind, role: l.role, isBillingContact: l.isBillingContact };
    }),
  }));
  return { people: data, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

// ---------------------------------------------------------------- links

const hasCurrentContact = async (unitId, session, exceptId) => !!(await UnitResident.exists({
  ...currentOf(unitId), isBillingContact: true, ...(exceptId ? { _id: { $ne: exceptId } } : {}),
}).session(session || null));

const clearContact = (unitId, session) => UnitResident.updateMany(
  { ...currentOf(unitId), isBillingContact: true }, { $set: { isBillingContact: false } }, { session },
);

const createLink = async (scope, unit, client, { role, from, contact }, session) => {
  const [resident] = await UnitResident.create([{
    ...scopeOf(scope), unitId: unit._id, clientId: client._id, role, from, to: null, isBillingContact: contact,
  }], { session });
  return resident;
};

const assertNotCurrent = async (unitId, clientId, session) => {
  if (await UnitResident.exists({ ...currentOf(unitId), clientId }).session(session || null)) throw new AppError(ALREADY_IN_UNIT, 409);
};

const readRole = (role) => {
  if (!RESIDENT_ROLES.includes(role)) throw new AppError('El tipo de persona no es válido', 400);
  return role;
};

/** Links a person to a unit. The first person of a unit is its billing contact. */
export const addResident = async (scope, unitId, { role, person, from, isBillingContact }, session) => {
  const unit = await findUnit(scope, unitId, session);
  const link = { role: readRole(role), from: cleanDay(from, 'La fecha de inicio') };
  const client = await resolvePerson(scope, person, session);
  await assertNotCurrent(unit._id, client._id, session);
  const hasContact = await hasCurrentContact(unit._id, session);
  const contact = isBillingContact === true || !hasContact;
  if (contact && hasContact) await clearContact(unit._id, session);
  const resident = await createLink(scope, unit, client, { ...link, contact }, session);
  return { resident, person: client, missing: missingOf(client) };
};

export const setOwner = (scope, unitId, { person, from, isBillingContact }, session) => addResident(scope, unitId, { role: 'owner', person, from, isBillingContact }, session);

/** Changes data of the link and of the person. Taking the contact away needs another contact. */
export const updateResident = async (scope, id, body, session) => {
  const resident = await findResident(scope, id, session);
  const ended = resident.to !== null;
  const wantsLink = body.role !== undefined || body.from !== undefined || body.isBillingContact !== undefined;
  if (ended && wantsLink) throw new AppError('Esta persona ya salió de la unidad', 409);
  if (body.role !== undefined) resident.role = readRole(body.role);
  if (body.from !== undefined) resident.from = cleanDay(body.from, 'La fecha de inicio');
  if (body.isBillingContact === true && !resident.isBillingContact) {
    await clearContact(resident.unitId, session);
    resident.isBillingContact = true;
  } else if (body.isBillingContact === false && resident.isBillingContact) {
    throw new AppError(NEEDS_CONTACT, 409);
  }
  await resident.save({ session });

  const client = await Client.findOne({ _id: resident.clientId, ...scopeOf(scope) }).session(session || null);
  if (!client) throw new AppError(NOT_FOUND_PERSON, 404);
  if (body.person !== undefined) {
    const data = readPerson(body.person, { nameRequired: false });
    if (data.idNumber && data.idNumber !== client.idNumber) {
      const clash = await Client.exists({ ...scopeOf(scope), idNumber: data.idNumber, _id: { $ne: client._id } }).session(session || null);
      if (clash) throw new AppError('Ya hay otra persona con ese documento', 409);
    }
    applyPerson(client, data);
    await client.save({ session });
  }
  return { resident, person: client, missing: missingOf(client) };
};

/** A person leaves the unit. The billing contact leaves only when another current person takes the role. */
export const endResident = async (scope, id, { to, newBillingContactId } = {}, session) => {
  const resident = await findResident(scope, id, session);
  if (resident.to !== null) throw new AppError('Esta persona ya salió de la unidad', 409);
  const day = cleanDay(to, 'La fecha de salida');
  if (day < resident.from) throw new AppError('La fecha de salida es anterior a la de inicio', 400);
  let successor = null;
  if (resident.isBillingContact) {
    if (!newBillingContactId || !mongoose.isValidObjectId(newBillingContactId)) throw new AppError(NEEDS_CONTACT, 409);
    successor = String(newBillingContactId) === String(resident._id) ? null
      : await UnitResident.findOne({ _id: newBillingContactId, ...scopeOf(scope), unitId: resident.unitId, to: null }).session(session || null);
    if (!successor) throw new AppError(NEEDS_CONTACT, 409);
  }
  resident.to = day;
  await resident.save({ session });
  if (successor) {
    successor.isBillingContact = true;
    await successor.save({ session });
  }
  return { resident };
};

/**
 * Another person becomes the owner: the current owners are closed on `from`, the debt stays on the unit.
 * Answers the new link and `pendingBalance`, what the unit owes today.
 */
export const changeOwner = async (scope, unitId, { person, from, isBillingContact }, session) => {
  const unit = await findUnit(scope, unitId, session);
  const day = cleanDay(from, 'La fecha del cambio');
  const client = await resolvePerson(scope, person, session);
  const owners = await UnitResident.find({ ...currentOf(unit._id), role: 'owner' }).session(session || null);
  if (owners.some((o) => day < o.from)) throw new AppError('La fecha es anterior al inicio del propietario actual', 400);
  const isOwner = owners.some((o) => String(o.clientId) === String(client._id));
  if (!isOwner) await assertNotCurrent(unit._id, client._id, session);

  const closedContactId = owners.find((o) => o.isBillingContact)?.clientId;
  for (const owner of owners) {
    owner.to = day;
    owner.isBillingContact = false;
    await owner.save({ session });
  }
  const hasContact = await hasCurrentContact(unit._id, session);
  const contact = isBillingContact === true || !hasContact;
  if (contact && hasContact) await clearContact(unit._id, session);
  const resident = await createLink(scope, unit, client, { role: 'owner', from: day, contact }, session);
  return {
    resident, person: client, missing: missingOf(client), closed: owners.length, closedContactId, pendingBalance: (await unitWithBalance(scope, unit, session)).balance,
  };
};
