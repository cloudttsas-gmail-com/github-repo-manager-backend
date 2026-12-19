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
import { lockBillingRevision } from './billingRevision.service.js';
import { amountsFor, dueDateOf, discountOf } from './chargeAmounts.service.js';
import { setIssuedChargesSource, unitLabel, unitName } from './concepts.service.js';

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
  return { ...data, withoutContact: [...withoutContact.values()], stuck: isStuck(data) };
};

// ---------------------------------------------------------------- opening balances

/** Whether a unit's opening balance is still to become a charge. */
export const hasPendingOpeningBalance = (unit) => unit?.openingBalance?.amount > 0 && !unit.openingBalance.voidedAt && !unit.openingBalanceChargeId;

/**
 * The charges the pending opening balances of `units` become (pure, nothing is written): due on the
 * balance's day, without late interest (the imported debt may already include it). `contacts`:
 * Map unitId → billing contact.
 */
export const openingBalanceChargesOf = (scope, units, contacts = new Map()) => units.filter(hasPendingOpeningBalance).map((unit) => ({
  _id: new mongoose.Types.ObjectId(),
  ...scopeOf(scope),
  unitId: unit._id,
  clientId: contacts.get(idOf(unit._id)) || null,
  conceptId: null,
  conceptName: OPENING_BALANCE_NAME,
  kind: 'other',
  period: bogotaYmd(unit.openingBalance.dueDate).slice(0, 7),
  amount: unit.openingBalance.amount,
  paidAmount: 0,
  interestPaid: 0,
  discountApplied: 0,
  dueDate: unit.openingBalance.dueDate,
  discount: null,
  causesLateInterest: false,
  origin: 'opening_balance',
  status: 'pending',
  createdBy: actorOf(scope),
}));

/**
 * Turns the opening balance of each unit that has one into a charge, once (openingBalanceChargesOf).
 * The unit keeps the charge's id in the same transaction; the conditional update and the Charge index
 * make it exactly once even with several runs at the same time. A unit with credit pays its new charge
 * with it in the same transaction. Answers how many it created.
 */
export const convertOpeningBalances = async (scope) => {
  const base = scopeOf(scope);
  const filter = { ...base, 'openingBalance.amount': { $gt: 0 }, 'openingBalance.voidedAt': null, openingBalanceChargeId: null };
  if (!(await PropertyUnit.exists(filter))) return 0;
  return inTransaction(async (session) => {
    const units = await PropertyUnit.find(filter).select('openingBalance openingBalanceChargeId').session(session).lean();
    if (!units.length) return 0;
    const contacts = await contactsOf(scope, units.map((u) => u._id), session);
    const charges = openingBalanceChargesOf(scope, units, contacts);
    // Read and written in the same transaction: a concurrent conversion is a write conflict and retries
    await PropertyUnit.bulkWrite(charges.map((c) => ({
      updateOne: { filter: { _id: c.unitId, ...base, openingBalanceChargeId: null }, update: { $set: { openingBalanceChargeId: c._id } } },
    })), { session });
    await Charge.insertMany(charges, { session });
    // New debt: the units' credit pays it at once
    await creditHooks.applyUnitCredit?.(scope, charges.map((c) => c.unitId), session);
    return charges.length;
  });
};

// ---------------------------------------------------------------- draft

/**
 * The lines of a month: every active concept's amount for each unit (chargeAmounts.service.js), with
 * its due day at 12:00 of Bogotá, its early payment discount and the unit's billing contact now.
 */
const buildLines = async (scope, period, session) => {
  const base = scopeOf(scope);
  // One after the other: a transaction's session runs one operation at a time
  const concepts = await ChargeConcept.find({ ...base, active: true }).sort({ createdAt: 1, _id: 1 }).session(session || null).lean();
  const units = await PropertyUnit.find(base).select('block number kind unitType coefficient monthlyAmount status').session(session || null).lean();
  const labels = new Map(units.map((u) => [idOf(u._id), unitLabel(u)]));
  const contacts = await contactsOf(scope, units.map((u) => u._id), session);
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
 * first. The concepts are read and the run written in one transaction that also locks the complex's
 * billing revision, so the draft keeps exactly the revision it was built from. `skipEmpty` (the
 * scheduler) creates nothing when no concept charges that month: answers null.
 */
export const draftRun = async (scope, period, { automatic = false, skipEmpty = false } = {}) => {
  checkPeriod(period);
  await convertOpeningBalances(scope);
  const activeKey = activeKeyOf(scope, period);
  const attempt = () => inTransaction(async (session) => {
    const revision = await lockBillingRevision(scope, session);
    const { lines, totals } = await buildLines(scope, period, session);
    if (skipEmpty && !lines.length) return null;
    const fields = {
      lines, totals, revision, draftedAt: new Date(), draftedBy: actorOf(scope), automatic,
    };
    const existing = await BillingRun.findOneAndUpdate({ activeKey, status: 'draft', ...scopeOf(scope) }, { $set: fields }, { new: true, session });
    if (existing) return existing;
    if (await BillingRun.exists({ activeKey }).session(session)) throw new AppError(ALREADY_ISSUED, 409);
    const [run] = await BillingRun.create([{ ...scopeOf(scope), period, status: 'draft', activeKey, ...fields }], { session });
    return run;
  });
  try {
    return await attempt();
  } catch (error) {
    // Someone created the same month meanwhile: rebuild theirs, unless it is already being issued
    if (error?.code === 11000) return attempt();
    throw error;
  }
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
 * The units' credit (unitPayments.service.js, which sets these: it needs this file).
 * - `applyCredits(scope, { runId, unitIds, audit })`: on a month being issued, each unit on its own.
 * - `applyUnitCredit(scope, unitIds, session, { audit })`: on new debt of those units, in `session`.
 * - `takeBackCredit(scope, charges, session)`: before voiding charges paid only by credit; a charge
 *   with real money on it is a 409 that names the receipts.
 */
let creditHooks = {};
export const setCreditHooks = (hooks) => { creditHooks = { ...hooks }; };

export const STUCK_AFTER_MS = 10 * 60 * 1000;
/** A run left `issuing` for longer than STUCK_AFTER_MS: the issue stopped halfway and can be retried. */
export const isStuck = (run, now = Date.now()) => run.status === 'issuing'
  && (!run.issuingAt || now - new Date(run.issuingAt).getTime() > STUCK_AFTER_MS);

/** Validates every charge before any is written: an invalid line fails the issue loudly. */
const validateCharges = async (docs) => {
  for (const doc of docs) {
    try {
      await new Charge(doc).validate();
    } catch (error) {
      throw new AppError(`No se pudo emitir el cargo de ${doc.unitLabel || 'un apartamento'}: ${error.message}`, 500);
    }
  }
};

/**
 * Issues a draft: one charge per line, as the draft has it. Resumable: a run left `issuing` (the
 * process stopped halfway) is issued again and only the missing charges are created; a charge that
 * exists, voided or not, is never created again. Two issues at the same time end with one set of
 * charges. An issued run answers as it is. A draft whose concepts changed after it was drafted is a
 * 409: it must be drafted again, so nothing new (a retroactive, a new concept) is left out. The claim
 * runs in a transaction that locks the complex's billing revision and requires the draft's to be the
 * current one, so a concept change and an issue never cross. Before the run is marked issued, the
 * units' credit pays the new charges (applyCredits, also resumable). `onIssued(run)` runs only when
 * this call is the one that issued it; `onCreditApplied(session, payment, details)` logs each use of a
 * credit. `expectedRevision`, when given, is the revision of the draft the person saw: a run of another
 * revision (drafted again after a concept changed) is a 409, so the issue confirms what was shown.
 */
export const issueRun = async (scope, runId, { onIssued, onCreditApplied, expectedRevision } = {}) => {
  const expected = expectedRevision === undefined || expectedRevision === null ? null : expectedRevision;
  if (expected !== null && (!Number.isInteger(expected) || expected < 0)) throw new AppError('Vuelve a generar el borrador antes de emitir', 400);
  const run = await findRun(scope, runId);
  if (run.status === 'voided') throw new AppError('Este mes está anulado', 409);
  if (expected !== null && run.revision !== expected) throw new AppError(STALE_DRAFT, 409);
  if (run.status === 'issued') return run;
  const actor = actorOf(scope);
  const now = new Date();
  // A draft is claimed only if no concept changed since it was drafted; a run already issuing is resumed
  let claimed = run.status !== 'draft' ? null : await inTransaction(async (session) => {
    const revision = await lockBillingRevision(scope, session);
    if (expected !== null && expected !== revision) return null;
    return BillingRun.findOneAndUpdate(
      { _id: run._id, ...scopeOf(scope), status: 'draft', revision },
      { $set: { status: 'issuing', issuingAt: now, issuedBy: actor } },
      { new: true, session },
    ).lean();
  });
  if (!claimed) {
    claimed = await BillingRun.findOneAndUpdate(
      { _id: run._id, ...scopeOf(scope), status: 'issuing', ...(expected !== null ? { revision: expected } : {}) },
      { $set: { issuingAt: now } },
      { new: true },
    ).lean();
  }
  if (!claimed) {
    const current = await findRun(scope, runId);
    if (current.status === 'issued' && (expected === null || current.revision === expected)) return current;
    if (current.status !== 'voided') throw new AppError(STALE_DRAFT, 409);
    throw new AppError('Este mes está anulado', 409);
  }

  await convertOpeningBalances(scope);
  const existing = await Charge.find({ runId: claimed._id }).select('unitId conceptId').lean();
  const have = new Set(existing.map(lineKey));
  const lines = claimed.lines.filter((line) => !have.has(lineKey(line)));
  const missing = lines.map((line) => chargeOfLine(claimed, line, actor));
  if (missing.length) {
    await validateCharges(missing.map((doc, i) => ({ ...doc, unitLabel: lines[i].unitLabel })));
    try {
      await Charge.insertMany(missing, { ordered: false, throwOnValidationError: true });
    } catch (error) {
      // Created by a concurrent issue: already there
      if (error?.validationErrors?.length || !onlyDuplicates(error)) throw error;
    }
  }
  await creditHooks.applyCredits?.(scope, {
    runId: claimed._id, unitIds: [...new Set(claimed.lines.map((l) => idOf(l.unitId)))], audit: onCreditApplied,
  });

  const done = await BillingRun.findOneAndUpdate({ _id: claimed._id, status: 'issuing' }, { $set: { status: 'issued', issuedAt: new Date() } }, { new: true });
  if (done) {
    await onIssued?.(done);
    return done;
  }
  const after = await findRun(scope, runId);
  if (after.status === 'voided') {
    // Voided while it was being issued: what this issue created goes with it
    await Charge.updateMany(
      { runId: after._id, status: { $ne: 'voided' }, paidAmount: 0, interestPaid: 0, discountApplied: 0 },
      { $set: { status: 'voided', voidReason: after.voidReason, voidedAt: new Date(), voidedBy: after.voidedBy } },
    );
    throw new AppError('Este mes se anuló mientras se emitía', 409);
  }
  return after;
};

// ---------------------------------------------------------------- void

const hasPayments = { $or: [{ paidAmount: { $gt: 0 } }, { interestPaid: { $gt: 0 } }, { discountApplied: { $gt: 0 } }] };

/**
 * Before voiding `charges` that have something applied: what the units' credit paid on them goes back
 * to that credit (takeBackCredit), and then the credit left pays the units' other open charges, if
 * any. Money paid on them (a receipt) is a 409 «Primero reversa el pago» that names the receipts.
 */
const releaseCredit = async (scope, charges, session) => {
  if (!charges.length) return [];
  if (!creditHooks.takeBackCredit) throw new AppError(PAY_FIRST, 409);
  return creditHooks.takeBackCredit(scope, charges, session);
};
const reuseCredit = async (scope, restored, session, onCreditApplied) => {
  if (!restored.length) return;
  await creditHooks.applyUnitCredit?.(scope, restored.map((r) => r.unitId), session, { audit: onCreditApplied });
};

/**
 * Voids a run and its charges, with a reason; the month is free to be drafted again. What the units'
 * credit paid on its charges goes back to that credit; a charge paid with money is a 409 that names
 * the receipts to reverse first. `audit(session, details)` logs it inside the transaction (with the
 * credit given back, `creditRestored`); `onCreditApplied` logs any credit used again.
 */
export const voidRun = async (scope, runId, { reason, audit, onCreditApplied } = {}) => {
  const why = reasonOf(reason);
  return inTransaction(async (session) => {
    const run = await findRun(scope, runId, session);
    if (run.status === 'voided') throw new AppError('Este mes ya está anulado', 409);
    const paid = await Charge.find({ runId: run._id, ...scopeOf(scope), status: { $ne: 'voided' }, ...hasPayments }).session(session).lean();
    const restored = await releaseCredit(scope, paid, session);
    const at = new Date();
    const { modifiedCount } = await Charge.updateMany(
      { runId: run._id, ...scopeOf(scope), status: { $ne: 'voided' } },
      { $set: { status: 'voided', voidReason: why, voidedAt: at, voidedBy: actorOf(scope) } },
      { session },
    );
    const previous = run.status;
    run.set({ status: 'voided', voidReason: why, voidedAt: at, voidedBy: actorOf(scope), activeKey: undefined });
    await run.save({ session });
    await reuseCredit(scope, restored, session, onCreditApplied);
    await audit?.(session, {
      period: run.period, previousStatus: previous, charges: modifiedCount, reason: why, creditRestored: restored,
    });
    return run;
  });
};

/**
 * Voids one charge, with a reason. What the unit's credit paid on it goes back to that credit; a
 * charge paid with money is a 409 that names the receipts to reverse first.
 */
export const voidCharge = async (scope, chargeId, { reason, audit, onCreditApplied } = {}) => {
  const why = reasonOf(reason);
  if (!mongoose.isValidObjectId(chargeId)) throw new AppError(CHARGE_NOT_FOUND, 404);
  return inTransaction(async (session) => {
    const found = await Charge.findOne({ _id: chargeId, ...scopeOf(scope) }).session(session).lean();
    if (!found) throw new AppError(CHARGE_NOT_FOUND, 404);
    if (found.status === 'voided') throw new AppError('Este cargo ya está anulado', 409);
    const restored = await releaseCredit(scope, [found].filter((c) => c.paidAmount > 0 || c.interestPaid > 0 || c.discountApplied > 0), session);
    // Voided only with nothing applied left (the credit was taken back above, in this transaction)
    const charge = await Charge.findOneAndUpdate(
      {
        _id: found._id, ...scopeOf(scope), status: { $ne: 'voided' }, paidAmount: 0, interestPaid: 0, discountApplied: 0,
      },
      { $set: { status: 'voided', voidReason: why, voidedAt: new Date(), voidedBy: actorOf(scope) } },
      { new: true, session },
    );
    if (!charge) throw new AppError(PAY_FIRST, 409);
    // A voided opening balance is not charged again, nor owed, until an import brings a new one
    if (charge.origin === 'opening_balance') {
      await PropertyUnit.updateOne(
        { _id: charge.unitId, ...scopeOf(scope), openingBalanceChargeId: charge._id },
        { $set: { openingBalanceChargeId: null, 'openingBalance.voidedAt': new Date() } },
        { session },
      );
    }
    await reuseCredit(scope, restored, session, onCreditApplied);
    await audit?.(session, {
      unitId: String(charge.unitId), period: charge.period, amount: charge.amount, origin: charge.origin, reason: why, creditRestored: restored,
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
    const label = unitName(unit);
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
 * it. A unit with credit pays its new charge with it in the same transaction (the answer shows it
 * paid). `audit(session, details)` logs it inside the transaction; `onCreditApplied` each use of credit.
 */
export const createManualCharge = async (scope, body, { audit, onCreditApplied } = {}) => {
  const input = readManualCharge(body);
  const base = scopeOf(scope);
  const response = await answerOnce(`complex-charge:${scope.companyId}`, input.requestId, async () => {
    const data = await inTransaction(async (session) => {
      const units = await PropertyUnit.find({ ...base, _id: { $in: input.unitIds } }).select('block number status').session(session).lean();
      if (units.length !== input.unitIds.length) throw new AppError('No encontramos esa unidad', 404);
      const inactive = units.find((u) => u.status !== 'active');
      if (inactive) throw new AppError(`${unitName(inactive)} está inactivo: no se le pueden hacer cargos`, 400);
      const contacts = await contactsOf(scope, units.map((u) => u._id), session);
      const period = input.dueDate.slice(0, 7);
      const created = await Charge.insertMany(units.map((unit) => ({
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
      // New debt: the units' credit pays it at once
      const used = await creditHooks.applyUnitCredit?.(scope, units.map((u) => u._id), session, { audit: onCreditApplied });
      const charges = used
        ? await Charge.find({ _id: { $in: created.map((c) => c._id) }, ...base }).sort({ _id: 1 }).session(session)
        : created;
      const warnings = input.kind === 'fine' ? await fineWarnings(scope, units, input.amount, period, session) : [];
      await audit?.(session, {
        kind: input.kind, conceptName: input.conceptName, amount: input.amount, dueDate: input.dueDate, units: units.length,
        chargeIds: charges.map((c) => String(c._id)), warnings: warnings.map((w) => w.code), creditUsed: used || 0,
      });
      return { charges: charges.map((c) => c.toObject()), warnings };
    });
    return { status: 201, body: data };
  });
  return response.body;
};

// ---------------------------------------------------------------- lists

/** The runs, newest first, without their lines. `stuck`: an issue stopped halfway; it can be retried. */
export const listRuns = async (scope) => (await BillingRun.find(scopeOf(scope)).select('-lines').sort({ period: -1, createdAt: -1 }).limit(120).lean())
  .map((run) => ({ ...run, stuck: isStuck(run) }));

export const getRun = async (scope, id) => runView(await findRun(scope, id));

export const listCharges = async (scope, query = {}) => {
  const filter = scopeOf(scope);
  ['unitId', 'runId', 'clientId'].forEach((key) => {
    if (query[key] === undefined || query[key] === '') return;
    if (!mongoose.isValidObjectId(query[key])) throw new AppError('El filtro no es válido', 400);
    filter[key] = query[key];
  });
  // A month or a unit of another complex is a 404, not an empty list
  if (filter.runId) await findRun(scope, filter.runId);
  if (filter.unitId && !(await PropertyUnit.exists({ _id: filter.unitId, ...scopeOf(scope) }))) throw new AppError('No encontramos esa unidad', 404);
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

const scopeOfRun = (run) => ({ tenantId: run.tenantId, companyId: run.companyId, accountId: null });
const logIssued = (run) => logSystem(scopeOfRun(run), 'ISSUE_BILLING_RUN', run, { automatic: true });

/**
 * Finishes what an earlier round left halfway: runs `issuing` for longer than STUCK_AFTER_MS (the
 * process stopped) are issued again, and the automatic drafts of complexes with autoIssue that were
 * not issued are issued (drafted again first if a concept changed since). Each one on its own.
 */
const resumeRuns = async (tenantIds, now) => {
  const stuck = await BillingRun.find({
    tenantId: { $in: tenantIds },
    status: 'issuing',
    $or: [{ issuingAt: null }, { issuingAt: { $lt: new Date(now.getTime() - STUCK_AFTER_MS) } }],
  }).select('tenantId companyId period status').lean();
  const autoIssue = await Company.find({ tenantId: { $in: tenantIds }, status: 'active', 'complexBilling.autoIssue': true }).select('_id').lean();
  const drafts = autoIssue.length
    ? await BillingRun.find({ companyId: { $in: autoIssue.map((c) => c._id) }, status: 'draft', automatic: true }).select('tenantId companyId period status').lean()
    : [];
  for (const run of [...stuck, ...drafts]) {
    const scope = scopeOfRun(run);
    try {
      try {
        await issueRun(scope, run._id, { onIssued: logIssued });
      } catch (error) {
        if (run.status === 'issuing' || error.message !== STALE_DRAFT) throw error;
        const fresh = await draftRun(scope, run.period, { automatic: true });
        await issueRun(scope, fresh._id, { onIssued: logIssued });
      }
    } catch (error) {
      console.error(`[COMPLEX BILLING] resume ${run._id} ${run.period}:`, error.message);
    }
  }
};

/**
 * Every round: first resumes what was left halfway (resumeRuns). Then, from day 25 (Bogotá), drafts
 * next month's run of every complex whose settings allow it, once per month and complex (claimed on
 * the company, so a run voided by hand is not brought back; given back if the draft fails), and issues
 * it when `autoIssue` is on (an issue that fails is resumed by the next round). A complex without
 * concepts for that month gets nothing. Answers how many runs it drafted.
 */
export const draftDueRuns = async (now = new Date()) => {
  const tenants = await Tenant.find({ businessType: 'residential_complex', status: { $ne: 'suspended' } }).select('_id').lean();
  if (!tenants.length) return 0;
  const tenantIds = tenants.map((t) => t._id);
  await resumeRuns(tenantIds, now);

  const today = bogotaYmd(now);
  if (Number(today.slice(8, 10)) < AUTO_DRAFT_DAY) return 0;
  const period = addMonths(today.slice(0, 7), 1);
  const due = {
    tenantId: { $in: tenantIds },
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
    let run;
    try {
      if (await BillingRun.exists({ activeKey: activeKeyOf(scope, period) })) continue;
      run = await draftRun(scope, period, { automatic: true, skipEmpty: true });
    } catch (error) {
      // The draft failed: given back, so the next round tries again
      await Company.updateOne(
        { _id: company._id, 'complexBilling.lastAutoDraftPeriod': period },
        { $set: { 'complexBilling.lastAutoDraftPeriod': company.complexBilling?.lastAutoDraftPeriod ?? null } },
      ).catch(() => {});
      console.error(`[COMPLEX BILLING] draft ${company._id} ${period}:`, error.message);
      continue;
    }
    if (!run) continue;
    drafted += 1;
    await logSystem(scope, 'DRAFT_BILLING_RUN', run, { automatic: true });
    if (billingSettingsOf(company).autoIssue) {
      await issueRun(scope, run._id, { onIssued: logIssued })
        .catch((error) => console.error(`[COMPLEX BILLING] issue ${run._id} ${period}:`, error.message));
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
  // Only a live charge answers for a decided retroactive: once voided (its month voided) it is pending again
  const charged = new Set(retroactives.filter((c) => c.status !== 'voided').map((c) => `${idOf(c.conceptId)}|${idOf(c.unitId)}`));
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
