import mongoose from 'mongoose';
import BillingRun from '../../models/BillingRun.js';
import Charge from '../../models/Charge.js';
import ChargeConcept from '../../models/ChargeConcept.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import UnitResident from '../../models/UnitResident.js';
import Company from '../../models/Company.js';
import Tenant from '../../models/Tenant.js';
import AuditLog from '../../models/AuditLog.js';
import AppError from '../../utils/AppError.js';
import { answerOnce } from '../../utils/idempotency.js';
import { bogotaYmd, parseBusinessDate } from '../../utils/dates.js';
import { payByRules } from '../businessCalendar.service.js';
import { scopeOf, textOf } from './units.service.js';
import { inTransaction } from './residents.service.js';
import { amountsFor, dueDateOf, discountOf } from './chargeAmounts.service.js';
import { setIssuedChargesSource, unitLabel } from './concepts.service.js';

/**
 * The monthly billing run of a residential complex and its charges. A draft keeps the lines of the
 * month (what each unit pays for each concept); issuing turns them into one Charge per line. Issuing
 * is resumable and safe to run twice at once: the run's `activeKey` allows one live run per month and
 * the Charge index one charge per run, unit and concept, so a repeated or resumed issue only creates
 * what is missing and never revives a voided charge. Manual charges (occasional ones and fines) and
 * opening balances are charges too, outside the runs.
 */

export const PAY_FIRST = 'Primero reversa el pago';
export const STALE_DRAFT = 'Los cobros cambiaron después de generar el borrador. Vuelve a generarlo antes de emitir';
const ALREADY_ISSUED = 'Este mes ya se emitió. Para volver a generarlo, anúlalo primero';
const RUN_NOT_FOUND = 'No encontramos ese mes';
const CHARGE_NOT_FOUND = 'No encontramos ese cargo';
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MANUAL_KINDS = ['fine', 'other'];
const MAX_MANUAL_UNITS = 500;
export const AUTO_DRAFT_DAY = 25;
const DEFAULT_SETTINGS = { autoDraft: true, autoIssue: false, monthGraceUntil: null };
const OPENING_BALANCE_NAME = 'Saldo anterior';
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MODULE = 'COMPLEX_BILLING';

const idOf = (value) => String(value?._id ?? value);
const listOf = (value) => (Array.isArray(value) ? value : []);
const actorOf = (scope) => scope.accountId || null;
const activeKeyOf = (scope, period) => `${scope.companyId}:${period}`;
const lineKey = (line) => `${idOf(line.unitId)}|${idOf(line.conceptId)}`;
const monthIndex = (period) => {
  const [y, m] = period.split('-').map(Number);
  return y * 12 + (m - 1);
};
const addMonths = (period, count) => {
  const index = monthIndex(period) + count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};
const isRealDay = (ymd) => {
  if (!DAY.test(ymd)) return false;
  const date = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === ymd;
};

const checkPeriod = (period) => {
  if (typeof period !== 'string' || !MONTH.test(period)) throw new AppError('Escribe el mes (AAAA-MM)', 400);
  return period;
};
const reasonOf = (reason) => {
  const text = textOf(reason, 'El motivo', 500);
  if (!text) throw new AppError('Escribe por qué lo anulas', 400);
  return text;
};
const unitOrder = (a, b) => a.unitLabel.localeCompare(b.unitLabel, 'en', { sensitivity: 'base', numeric: true });

/** The current billing contact of each unit: Map unitId → clientId. */
const contactsOf = async (scope, unitIds, session) => {
  if (!unitIds.length) return new Map();
  const links = await UnitResident.find({ ...scopeOf(scope), unitId: { $in: unitIds }, isBillingContact: true, to: null })
    .select('unitId clientId').session(session || null).lean();
  return new Map(links.map((l) => [idOf(l.unitId), l.clientId]));
};

const findRun = async (scope, id, session) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(RUN_NOT_FOUND, 404);
  const run = await BillingRun.findOne({ _id: id, ...scopeOf(scope) }).session(session || null);
  if (!run) throw new AppError(RUN_NOT_FOUND, 404);
  return run;
};

/** A run for the screens: its lines and the units charged without a billing contact. */
export const runView = (run) => {
  const data = typeof run.toObject === 'function' ? run.toObject() : { ...run };
  const withoutContact = new Map();
  listOf(data.lines).filter((l) => !l.clientId).forEach((l) => withoutContact.set(idOf(l.unitId), { unitId: l.unitId, label: l.unitLabel }));
  return { ...data, withoutContact: [...withoutContact.values()] };
};

// ---------------------------------------------------------------- opening balances

/**
 * Turns the opening balance of each unit that has one into a charge, once: due on the balance's day,
 * without late interest (the imported debt may already include it). The unit keeps the charge's id
 * in the same transaction; the conditional update and the Charge index make it exactly once even with
 * several runs at the same time. Answers how many it created.
 */
export const convertOpeningBalances = async (scope) => {
  const base = scopeOf(scope);
  const filter = { ...base, 'openingBalance.amount': { $gt: 0 }, openingBalanceChargeId: null };
  if (!(await PropertyUnit.exists(filter))) return 0;
  return inTransaction(async (session) => {
    const units = await PropertyUnit.find(filter).select('openingBalance').session(session).lean();
    if (!units.length) return 0;
    const contacts = await contactsOf(scope, units.map((u) => u._id), session);
    const charges = units.map((unit) => ({
      _id: new mongoose.Types.ObjectId(),
      ...base,
      unitId: unit._id,
      clientId: contacts.get(idOf(unit._id)) || null,
      conceptId: null,
      conceptName: OPENING_BALANCE_NAME,
      kind: 'other',
      period: bogotaYmd(unit.openingBalance.dueDate).slice(0, 7),
      amount: unit.openingBalance.amount,
      dueDate: unit.openingBalance.dueDate,
      discount: null,
      causesLateInterest: false,
      origin: 'opening_balance',
      status: 'pending',
      createdBy: actorOf(scope),
    }));
    // Read and written in the same transaction: a concurrent conversion is a write conflict and retries
    await PropertyUnit.bulkWrite(charges.map((c) => ({
      updateOne: { filter: { _id: c.unitId, openingBalanceChargeId: null }, update: { $set: { openingBalanceChargeId: c._id } } },
    })), { session });
    await Charge.insertMany(charges, { session });
    return charges.length;
  });
};

// ---------------------------------------------------------------- draft

/**
 * The lines of a month: every active concept's amount for each unit (chargeAmounts.service.js), with
 * its due day at 12:00 of Bogotá, its early payment discount and the unit's billing contact now.
 */
const buildLines = async (scope, period) => {
  const base = scopeOf(scope);
  const [concepts, units] = await Promise.all([
    ChargeConcept.find({ ...base, active: true }).sort({ createdAt: 1, _id: 1 }).lean(),
    PropertyUnit.find(base).select('block number kind unitType coefficient monthlyAmount status').lean(),
  ]);
  const labels = new Map(units.map((u) => [idOf(u._id), unitLabel(u)]));
  const contacts = await contactsOf(scope, units.filter((u) => u.status === 'active').map((u) => u._id));
  const rules = payByRules(scope.companyId);
  const lines = [];
  concepts.forEach((concept) => {
    const { lines: amounts } = amountsFor(concept, period, units);
    if (!amounts.length) return;
    const due = parseBusinessDate(dueDateOf(concept, period));
    const retroactive = concept.kind === 'retroactive';
    amounts.forEach(({ unitId, amount }) => {
      const discount = discountOf(concept, period, amount, rules);
      lines.push({
        unitId,
        unitLabel: labels.get(idOf(unitId)) || '',
        conceptId: concept._id,
        conceptName: concept.name,
        kind: concept.kind,
        clientId: contacts.get(idOf(unitId)) || null,
        amount,
        dueDate: due,
        discount: discount ? { ...discount, until: parseBusinessDate(discount.until) } : null,
        causesLateInterest: concept.causesLateInterest !== false,
        ...(retroactive ? {
          sourceConceptId: concept.sourceConceptId,
          retroactiveFor: listOf(concept.retroactiveFor)
            .filter((e) => idOf(e.unitId) === idOf(unitId))
            .map(({ period: month, amount: part }) => ({ period: month, amount: part })),
        } : {}),
      });
    });
  });
  lines.sort(unitOrder);
  return {
    lines,
    totals: { amount: lines.reduce((sum, l) => sum + l.amount, 0), units: new Set(lines.map((l) => idOf(l.unitId))).size },
  };
};

/**
 * Drafts a month, or rebuilds its draft: the lines are computed now and kept until it is issued. A
 * month already issued (or being issued) is a 409 until it is voided. Opening balances are charged
 * first. `skipEmpty` (the scheduler) creates nothing when no concept charges that month: answers null.
 */
export const draftRun = async (scope, period, { automatic = false, skipEmpty = false } = {}) => {
  checkPeriod(period);
  await convertOpeningBalances(scope);
  const { lines, totals } = await buildLines(scope, period);
  if (skipEmpty && !lines.length) return null;
  const activeKey = activeKeyOf(scope, period);
  const fields = { lines, totals, draftedAt: new Date(), draftedBy: actorOf(scope), automatic };
  const rebuild = () => BillingRun.findOneAndUpdate({ activeKey, status: 'draft', ...scopeOf(scope) }, { $set: fields }, { new: true });
  const existing = await rebuild();
  if (existing) return existing;
  try {
    return await BillingRun.create({ ...scopeOf(scope), period, status: 'draft', activeKey, ...fields });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  // Someone drafted the same month meanwhile: rebuild theirs, unless it is already being issued
  const theirs = await rebuild();
  if (theirs) return theirs;
  throw new AppError(ALREADY_ISSUED, 409);
};

// ---------------------------------------------------------------- issue

const onlyDuplicates = (error) => {
  const errors = listOf(error?.writeErrors);
  if (errors.length) return errors.every((e) => (e.code ?? e.err?.code) === 11000);
  return error?.code === 11000;
};

const chargeOfLine = (run, line, actor) => ({
  tenantId: run.tenantId,
  companyId: run.companyId,
  unitId: line.unitId,
  clientId: line.clientId || null,
  conceptId: line.conceptId,
  conceptName: line.conceptName,
  kind: line.kind,
  period: run.period,
  amount: line.amount,
  dueDate: line.dueDate,
  discount: line.discount?.amount ? line.discount : null,
  causesLateInterest: line.causesLateInterest !== false,
  runId: run._id,
  origin: 'run',
  status: 'pending',
  ...(line.sourceConceptId ? { sourceConceptId: line.sourceConceptId, retroactiveFor: listOf(line.retroactiveFor) } : {}),
  createdBy: actor,
});

/**
 * Issues a draft: one charge per line, as the draft has it. Resumable: a run left `issuing` (the
 * process stopped halfway) is issued again and only the missing charges are created; a charge that
 * exists, voided or not, is never created again. Two issues at the same time end with one set of
 * charges. An issued run answers as it is. A draft whose concepts changed after it was drafted is a
 * 409: it must be drafted again, so nothing new (a retroactive, a new concept) is left out.
 */
export const issueRun = async (scope, runId) => {
  const run = await findRun(scope, runId);
  if (run.status === 'issued') return run;
  if (run.status === 'voided') throw new AppError('Este mes está anulado', 409);
  if (run.status === 'draft' && await ChargeConcept.exists({ ...scopeOf(scope), updatedAt: { $gt: run.draftedAt } })) {
    throw new AppError(STALE_DRAFT, 409);
  }
  const actor = actorOf(scope);
  const claimed = await BillingRun.findOneAndUpdate(
    { _id: run._id, status: { $in: ['draft', 'issuing'] } },
    { $set: { status: 'issuing', ...(run.issuedBy ? {} : { issuedBy: actor }) } },
    { new: true },
  ).lean();
  if (!claimed) {
    const now = await findRun(scope, runId);
    if (now.status === 'issued') return now;
    throw new AppError('Este mes está anulado', 409);
  }

  await convertOpeningBalances(scope);
  const existing = await Charge.find({ runId: claimed._id }).select('unitId conceptId').lean();
  const have = new Set(existing.map(lineKey));
  const missing = claimed.lines.filter((line) => !have.has(lineKey(line))).map((line) => chargeOfLine(claimed, line, actor));
  if (missing.length) {
    try {
      await Charge.insertMany(missing, { ordered: false });
    } catch (error) {
      // Created by a concurrent issue: already there
      if (!onlyDuplicates(error)) throw error;
    }
  }

  const done = await BillingRun.findOneAndUpdate({ _id: claimed._id, status: 'issuing' }, { $set: { status: 'issued', issuedAt: new Date() } }, { new: true });
  if (done) return done;
  const now = await findRun(scope, runId);
  if (now.status === 'voided') {
    // Voided while it was being issued: what this issue created goes with it
    await Charge.updateMany(
      { runId: now._id, status: { $ne: 'voided' }, paidAmount: 0 },
      { $set: { status: 'voided', voidReason: now.voidReason, voidedAt: new Date(), voidedBy: now.voidedBy } },
    );
    throw new AppError('Este mes se anuló mientras se emitía', 409);
  }
  return now;
};

// ---------------------------------------------------------------- void

const hasPayments = { $or: [{ paidAmount: { $gt: 0 } }, { interestPaid: { $gt: 0 } }] };

/**
 * Voids a run and its charges, with a reason; the month is free to be drafted again. A run with any
 * payment applied is a 409: the payment is reversed first. `audit(session, details)` logs it inside
 * the transaction.
 */
export const voidRun = async (scope, runId, { reason, audit } = {}) => {
  const why = reasonOf(reason);
  return inTransaction(async (session) => {
    const run = await findRun(scope, runId, session);
    if (run.status === 'voided') throw new AppError('Este mes ya está anulado', 409);
    if (await Charge.exists({ runId: run._id, status: { $ne: 'voided' }, ...hasPayments }).session(session)) throw new AppError(PAY_FIRST, 409);
    const at = new Date();
    const { modifiedCount } = await Charge.updateMany(
      { runId: run._id, status: { $ne: 'voided' } },
      { $set: { status: 'voided', voidReason: why, voidedAt: at, voidedBy: actorOf(scope) } },
      { session },
    );
    const previous = run.status;
    run.set({ status: 'voided', voidReason: why, voidedAt: at, voidedBy: actorOf(scope), activeKey: undefined });
    await run.save({ session });
    await audit?.(session, { period: run.period, previousStatus: previous, charges: modifiedCount, reason: why });
    return run;
  });
};

/** Voids one charge, with a reason. A charge with a payment applied is a 409. */
export const voidCharge = async (scope, chargeId, { reason, audit } = {}) => {
  const why = reasonOf(reason);
  if (!mongoose.isValidObjectId(chargeId)) throw new AppError(CHARGE_NOT_FOUND, 404);
  return inTransaction(async (session) => {
    const charge = await Charge.findOne({ _id: chargeId, ...scopeOf(scope) }).session(session);
    if (!charge) throw new AppError(CHARGE_NOT_FOUND, 404);
    if (charge.status === 'voided') throw new AppError('Este cargo ya está anulado', 409);
    if (charge.paidAmount > 0 || charge.interestPaid > 0) throw new AppError(PAY_FIRST, 409);
    charge.set({ status: 'voided', voidReason: why, voidedAt: new Date(), voidedBy: actorOf(scope) });
    await charge.save({ session });
    await audit?.(session, {
      unitId: String(charge.unitId), period: charge.period, amount: charge.amount, origin: charge.origin, reason: why,
    });
    return charge;
  });
};

// ---------------------------------------------------------------- manual charges

/**
 * What the administration charges each unit a month: the active ordinary concepts that charge every
 * month, in `period`. Map unitId → pesos.
 */
const ordinaryByUnit = async (scope, period, session) => {
  const base = scopeOf(scope);
  const [concepts, units] = await Promise.all([
    ChargeConcept.find({ ...base, kind: 'ordinary', active: true, recurrence: 'monthly' }).session(session || null).lean(),
    PropertyUnit.find(base).select('block number kind unitType coefficient monthlyAmount status').session(session || null).lean(),
  ]);
  const byUnit = new Map();
  concepts.forEach((concept) => amountsFor(concept, period, units).lines.forEach((l) => {
    byUnit.set(idOf(l.unitId), (byUnit.get(idOf(l.unitId)) || 0) + l.amount);
  }));
  return byUnit;
};

/**
 * Warnings of a fine; they never stop it. FINE_OVER_TWO_FEES: the fine is more than two of the unit's
 * monthly administrations. FINES_OVER_TEN_FEES: the unit's fines in the year (this one included) are
 * more than ten. A unit without administration gets none.
 */
const fineWarnings = async (scope, units, amount, period, session) => {
  const monthly = await ordinaryByUnit(scope, period, session);
  const year = period.slice(0, 4);
  const yearly = await Charge.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(String(scope.tenantId)),
        companyId: new mongoose.Types.ObjectId(String(scope.companyId)),
        unitId: { $in: units.map((u) => u._id) },
        kind: 'fine',
        status: { $ne: 'voided' },
        period: { $gte: `${year}-01`, $lte: `${year}-12` },
      },
    },
    { $group: { _id: '$unitId', total: { $sum: '$amount' } } },
  ]).session(session || null);
  const totals = new Map(yearly.map((r) => [idOf(r._id), r.total]));
  const warnings = [];
  units.forEach((unit) => {
    const fee = monthly.get(idOf(unit._id)) || 0;
    if (!fee) return;
    const label = unitLabel(unit);
    if (amount > 2 * fee) {
      warnings.push({ code: 'FINE_OVER_TWO_FEES', unitId: unit._id, label, message: `La multa de ${label} pasa de dos cuotas de administración` });
    }
    if ((totals.get(idOf(unit._id)) || 0) > 10 * fee) {
      warnings.push({ code: 'FINES_OVER_TEN_FEES', unitId: unit._id, label, message: `Las multas de ${label} en ${year} pasan de diez cuotas de administración` });
    }
  });
  return warnings;
};

const readManualCharge = (body = {}) => {
  if (!body.requestId || (typeof body.requestId !== 'string' && typeof body.requestId !== 'number')) {
    throw new AppError('Falta el identificador del envío. Recarga la página e intenta de nuevo', 400);
  }
  if (!Array.isArray(body.unitIds) || !body.unitIds.length) throw new AppError('Elige al menos un apartamento', 400);
  if (body.unitIds.length > MAX_MANUAL_UNITS) throw new AppError(`Máximo ${MAX_MANUAL_UNITS} apartamentos a la vez`, 400);
  const unitIds = [...new Set(body.unitIds.map(String))];
  if (!unitIds.every((id) => mongoose.isValidObjectId(id))) throw new AppError('No encontramos esa unidad', 404);
  const kind = body.kind ?? 'other';
  if (!MANUAL_KINDS.includes(kind)) throw new AppError('Elige si es una multa o un cobro ocasional', 400);
  const conceptName = textOf(body.conceptName, 'El nombre del cobro', 120);
  if (!conceptName) throw new AppError('Escribe qué se cobra', 400);
  if (!Number.isInteger(body.amount) || body.amount <= 0) throw new AppError('El valor debe ser en pesos enteros, mayor que cero', 400);
  if (typeof body.dueDate !== 'string' || !isRealDay(body.dueDate)) throw new AppError('Escribe la fecha de vencimiento (AAAA-MM-DD)', 400);
  if (body.causesLateInterest !== undefined && typeof body.causesLateInterest !== 'boolean') throw new AppError('Indica si el cargo causa mora', 400);
  return {
    requestId: String(body.requestId),
    unitIds,
    kind,
    conceptName,
    amount: body.amount,
    dueDate: body.dueDate,
    // Off unless asked: a fine or an occasional charge is not an expense of the month
    causesLateInterest: body.causesLateInterest === true,
    note: textOf(body.note, 'La nota', 500),
  };
};

/**
 * Charges an occasional amount or a fine to one or several units, once per `requestId` (a repeated
 * request gets the first one's answer). Answers `{ charges, warnings }`; the fine warnings never stop
 * it. `audit(session, details)` logs it inside the transaction.
 */
export const createManualCharge = async (scope, body, { audit } = {}) => {
  const input = readManualCharge(body);
  const base = scopeOf(scope);
  const response = await answerOnce(`complex-charge:${scope.companyId}`, input.requestId, async () => {
    const data = await inTransaction(async (session) => {
      const units = await PropertyUnit.find({ ...base, _id: { $in: input.unitIds } }).select('block number status').session(session).lean();
      if (units.length !== input.unitIds.length) throw new AppError('No encontramos esa unidad', 404);
      const inactive = units.find((u) => u.status !== 'active');
      if (inactive) throw new AppError(`${unitLabel(inactive)} está inactivo: no se le pueden hacer cargos`, 400);
      const contacts = await contactsOf(scope, units.map((u) => u._id), session);
      const period = input.dueDate.slice(0, 7);
      const charges = await Charge.insertMany(units.map((unit) => ({
        ...base,
        unitId: unit._id,
        clientId: contacts.get(idOf(unit._id)) || null,
        conceptId: null,
        conceptName: input.conceptName,
        kind: input.kind,
        period,
        amount: input.amount,
        dueDate: parseBusinessDate(input.dueDate),
        discount: null,
        causesLateInterest: input.causesLateInterest,
        origin: 'manual',
        status: 'pending',
        note: input.note,
        createdBy: actorOf(scope),
      })), { session });
      const warnings = input.kind === 'fine' ? await fineWarnings(scope, units, input.amount, period, session) : [];
      await audit?.(session, {
        kind: input.kind, conceptName: input.conceptName, amount: input.amount, dueDate: input.dueDate, units: units.length,
        chargeIds: charges.map((c) => String(c._id)), warnings: warnings.map((w) => w.code),
      });
      return { charges: charges.map((c) => c.toObject()), warnings };
    });
    return { status: 201, body: data };
  });
  return response.body;
};

// ---------------------------------------------------------------- lists

export const listRuns = async (scope) => BillingRun.find(scopeOf(scope)).select('-lines').sort({ period: -1, createdAt: -1 }).limit(120).lean();

export const getRun = async (scope, id) => runView(await findRun(scope, id));

export const listCharges = async (scope, query = {}) => {
  const filter = scopeOf(scope);
  ['unitId', 'runId', 'clientId'].forEach((key) => {
    if (query[key] === undefined || query[key] === '') return;
    if (!mongoose.isValidObjectId(query[key])) throw new AppError('El filtro no es válido', 400);
    filter[key] = query[key];
  });
  if (MONTH.test(query.period || '')) filter.period = query.period;
  if (['pending', 'partial', 'paid', 'voided'].includes(query.status)) filter.status = query.status;
  if (query.status === 'open') filter.status = { $in: ['pending', 'partial'] };
  if (['run', 'manual', 'opening_balance'].includes(query.origin)) filter.origin = query.origin;
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const [charges, total] = await Promise.all([
    Charge.find(filter).sort({ period: -1, dueDate: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Charge.countDocuments(filter),
  ]);
  const units = charges.length
    ? await PropertyUnit.find({ ...scopeOf(scope), _id: { $in: [...new Set(charges.map((c) => idOf(c.unitId)))] } }).select('block number').lean()
    : [];
  const labels = new Map(units.map((u) => [idOf(u._id), unitLabel(u)]));
  return {
    charges: charges.map((c) => ({ ...c, unitLabel: labels.get(idOf(c.unitId)) || '' })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};

// ---------------------------------------------------------------- settings

export const billingSettingsOf = (company) => {
  const saved = company?.complexBilling || {};
  return {
    autoDraft: saved.autoDraft ?? DEFAULT_SETTINGS.autoDraft,
    autoIssue: saved.autoIssue ?? DEFAULT_SETTINGS.autoIssue,
    monthGraceUntil: saved.monthGraceUntil ?? DEFAULT_SETTINGS.monthGraceUntil,
  };
};

const findCompany = async (scope) => {
  const company = await Company.findOne({ _id: scope.companyId, tenantId: scope.tenantId }).select('complexBilling').lean();
  if (!company) throw new AppError('No encontramos el conjunto', 404);
  return company;
};

export const getBillingSettings = async (scope) => billingSettingsOf(await findCompany(scope));

/** Changes the billing settings that come: autoDraft, autoIssue (booleans), monthGraceUntil (day or null). */
export const updateBillingSettings = async (scope, body = {}) => {
  const set = {};
  ['autoDraft', 'autoIssue'].forEach((key) => {
    if (body[key] === undefined) return;
    if (typeof body[key] !== 'boolean') throw new AppError('Revisa la configuración del cobro', 400);
    set[`complexBilling.${key}`] = body[key];
  });
  if (body.monthGraceUntil !== undefined) {
    const day = body.monthGraceUntil || null;
    if (day !== null && (typeof day !== 'string' || !isRealDay(day))) throw new AppError('Escribe la fecha final (AAAA-MM-DD)', 400);
    set['complexBilling.monthGraceUntil'] = day;
  }
  if (!Object.keys(set).length) throw new AppError('No hay cambios', 400);
  await findCompany(scope);
  await Company.updateOne({ _id: scope.companyId, tenantId: scope.tenantId }, { $set: set });
  return getBillingSettings(scope);
};

// ---------------------------------------------------------------- scheduler

const SYSTEM_USER_ID = new mongoose.Types.ObjectId('000000000000000000000000');

/** Audit entry of what the scheduler does (there is no person behind it). */
const logSystem = (scope, action, run, details = {}) => AuditLog.create({
  userId: SYSTEM_USER_ID,
  userFullName: 'Operix (automático)',
  role: 'system',
  action,
  module: MODULE,
  tenantId: scope.tenantId,
  companyId: scope.companyId,
  targetId: String(run._id),
  details: { period: run.period, lines: run.lines?.length ?? 0, total: run.totals?.amount ?? 0, ...details },
}).catch((error) => console.error('[COMPLEX BILLING] audit failed:', error.message));

/**
 * From day 25 (Bogotá) drafts next month's run of every complex whose settings allow it, once per
 * month and complex (claimed on the company, so a run voided by hand is not brought back), and issues
 * it when `autoIssue` is on. A complex without concepts for that month gets nothing. Answers how many
 * runs it drafted.
 */
export const draftDueRuns = async (now = new Date()) => {
  const today = bogotaYmd(now);
  if (Number(today.slice(8, 10)) < AUTO_DRAFT_DAY) return 0;
  const period = addMonths(today.slice(0, 7), 1);
  const tenants = await Tenant.find({ businessType: 'residential_complex', status: { $ne: 'suspended' } }).select('_id').lean();
  if (!tenants.length) return 0;
  const due = {
    tenantId: { $in: tenants.map((t) => t._id) },
    status: 'active',
    'complexBilling.autoDraft': { $ne: false },
    'complexBilling.lastAutoDraftPeriod': { $ne: period },
  };
  const companies = await Company.find(due).select('tenantId complexBilling').lean();
  let drafted = 0;
  for (const company of companies) {
    const claim = await Company.updateOne({ _id: company._id, ...due }, { $set: { 'complexBilling.lastAutoDraftPeriod': period } });
    if (!claim.modifiedCount) continue;
    const scope = { tenantId: company.tenantId, companyId: company._id, accountId: null };
    try {
      if (await BillingRun.exists({ activeKey: activeKeyOf(scope, period) })) continue;
      const run = await draftRun(scope, period, { automatic: true, skipEmpty: true });
      if (!run) continue;
      drafted += 1;
      await logSystem(scope, 'DRAFT_BILLING_RUN', run, { automatic: true });
      if (billingSettingsOf(company).autoIssue) {
        const issued = await issueRun(scope, run._id);
        await logSystem(scope, 'ISSUE_BILLING_RUN', issued, { automatic: true });
      }
    } catch (error) {
      // Given back, so the next round tries again
      await Company.updateOne(
        { _id: company._id, 'complexBilling.lastAutoDraftPeriod': period },
        { $set: { 'complexBilling.lastAutoDraftPeriod': company.complexBilling?.lastAutoDraftPeriod ?? null } },
      ).catch(() => {});
      console.error(`[COMPLEX BILLING] ${company._id} ${period}:`, error.message);
    }
  }
  return drafted;
};

const ROUND_INTERVAL_MS = 60 * 60 * 1000;
let timer = null;
/** Starts the monthly drafts (checked every hour). Never in tests. */
export const startComplexBillingWorker = () => {
  if (process.env.NODE_ENV === 'test' || timer) return null;
  const tick = () => draftDueRuns().catch((error) => console.error('[COMPLEX BILLING] round failed:', error.message));
  tick();
  timer = setInterval(tick, ROUND_INTERVAL_MS);
  timer.unref?.();
  return timer;
};

// ---------------------------------------------------------------- raises

/**
 * The charges a raise compares with (concepts.service.js, issuedDifferences): the concept's own
 * charges from `fromPeriod`, its retroactive charges, and the retroactives already decided but not
 * issued yet (as pending charges of each unit), so a second raise only asks for what the first did not.
 */
export const chargesForRaise = async (scope, conceptId, fromPeriod) => {
  const base = scopeOf(scope);
  const [own, retroactives, decided] = await Promise.all([
    Charge.find({ ...base, conceptId, period: { $gte: fromPeriod } }).select('unitId conceptId period amount status').lean(),
    Charge.find({ ...base, sourceConceptId: conceptId }).select('unitId conceptId sourceConceptId status retroactiveFor').lean(),
    ChargeConcept.find({ ...base, kind: 'retroactive', sourceConceptId: conceptId, active: true }).select('retroactiveFor').lean(),
  ]);
  const charged = new Set(retroactives.map((c) => `${idOf(c.conceptId)}|${idOf(c.unitId)}`));
  const pending = [];
  decided.forEach((concept) => {
    const byUnit = new Map();
    listOf(concept.retroactiveFor).forEach((e) => byUnit.set(idOf(e.unitId), [...(byUnit.get(idOf(e.unitId)) || []), e]));
    byUnit.forEach((entries, unitId) => {
      if (charged.has(`${idOf(concept._id)}|${unitId}`)) return;
      pending.push({
        unitId: entries[0].unitId,
        conceptId: concept._id,
        sourceConceptId: conceptId,
        status: 'pending',
        retroactiveFor: entries.map(({ period, amount }) => ({ period, amount })),
      });
    });
  });
  return [...own, ...retroactives, ...pending];
};

setIssuedChargesSource(chargesForRaise);
