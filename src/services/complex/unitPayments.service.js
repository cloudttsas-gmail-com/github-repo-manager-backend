import mongoose from 'mongoose';
import UnitPayment, { UNIT_PAYMENT_METHODS } from '../../models/UnitPayment.js';
import Charge, { OPEN_CHARGE_STATUSES } from '../../models/Charge.js';
import PropertyUnit from '../../models/PropertyUnit.js';
import UnitResident from '../../models/UnitResident.js';
import BillingRun from '../../models/BillingRun.js';
import Company from '../../models/Company.js';
import UsuryRate from '../../models/UsuryRate.js';
import AuditLog from '../../models/AuditLog.js';
import { ensureSequence, getNextSequence } from '../../models/Counter.js';
import AppError from '../../utils/AppError.js';
import { claimPaymentRequest } from '../../utils/idempotency.js';
import { bogotaYmd, parseBusinessDate } from '../../utils/dates.js';
import { graceRules } from '../businessCalendar.service.js';
import { interestPolicyOf } from '../interestPolicy.service.js';
import { findUnit, scopeOf, textOf } from './units.service.js';
import { inTransaction } from './residents.service.js';
import { unitLabel, unitName } from './concepts.service.js';
import {
  PAY_FIRST, convertOpeningBalances, openingBalanceChargesOf, setCreditHooks,
} from './billingRuns.service.js';
import { chargeInterest, datedPayments, dayOf } from './chargeInterest.service.js';
import { allocate, overdueOn, voidCheck } from './paymentAllocation.service.js';

/**
 * Payments of the units of a residential complex. A payment is applied when it is registered
 * (paymentAllocation.service.js): interest and then capital, from the oldest charge to the newest,
 * with the late interest of each charge on the payment's date (chargeInterest.service.js). What is
 * left over is credit, used at once whenever the unit has something to pay (a month issued, a manual
 * charge or fine, an opening balance turned into a charge, a reversal that reopens charges). Every change to a unit's charges runs in a
 * transaction whose first write bumps the unit's `paymentLock`: two payments (or a payment and the
 * credit of an issue) of the same unit conflict and run one after the other, so a charge is never paid
 * twice. A repeated request (`requestId`) is a 409. A payment is reversed, never deleted.
 */

const MODULE = 'COMPLEX_PAYMENTS';
const PAYMENT_NOT_FOUND = 'No encontramos ese pago';
const CHARGE_NOT_FOUND = 'No encontramos ese cargo pendiente en este apartamento';
const CHANGED = 'El apartamento cambió mientras se aplicaba el pago. Intenta de nuevo';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AMOUNT = 100000000000;
const MAX_FIRST = 100;
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const SYSTEM_USER_ID = new mongoose.Types.ObjectId('000000000000000000000000');

const idOf = (value) => String(value?._id ?? value);
const listOf = (value) => (Array.isArray(value) ? value : []);
const actorOf = (scope) => scope.accountId || null;
const isRealDay = (ymd) => {
  if (typeof ymd !== 'string' || !DAY.test(ymd)) return false;
  const date = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === ymd;
};

// ---------------------------------------------------------------- input

/** What a payment form sends, checked. `requestId` is required to register, not to preview. */
const readPayment = (body = {}, { register }) => {
  if (register && (!body.requestId || (typeof body.requestId !== 'string' && typeof body.requestId !== 'number'))) {
    throw new AppError('Falta el identificador del envío. Recarga la página e intenta de nuevo', 400);
  }
  if (!mongoose.isValidObjectId(body.unitId)) throw new AppError('Elige el apartamento', 400);
  if (typeof body.amount !== 'number' || !Number.isInteger(body.amount) || body.amount <= 0 || body.amount > MAX_AMOUNT) {
    throw new AppError('El valor debe ser en pesos enteros, mayor que cero', 400);
  }
  const today = bogotaYmd();
  const paidDay = body.paidAt === undefined || body.paidAt === null || body.paidAt === '' ? today : body.paidAt;
  if (!isRealDay(paidDay)) throw new AppError('Escribe la fecha del pago (AAAA-MM-DD)', 400);
  if (paidDay > today) throw new AppError('La fecha del pago no puede ser futura', 400);
  const method = body.method ?? 'transfer';
  if (!UNIT_PAYMENT_METHODS.includes(method)) throw new AppError('Elige cómo se pagó', 400);
  if (body.firstChargeIds !== undefined && !Array.isArray(body.firstChargeIds)) throw new AppError('Elige los cargos que se pagan primero', 400);
  const firstChargeIds = [...new Set(listOf(body.firstChargeIds).map(String))];
  if (firstChargeIds.length > MAX_FIRST) throw new AppError('Elige menos cargos', 400);
  if (!firstChargeIds.every((id) => mongoose.isValidObjectId(id))) throw new AppError(CHARGE_NOT_FOUND, 404);
  return {
    requestId: body.requestId === undefined ? null : String(body.requestId),
    unitId: String(body.unitId),
    amount: body.amount,
    paidDay,
    method,
    bank: textOf(body.bank, 'El banco', 120),
    reference: textOf(body.reference, 'La referencia', 120),
    voucherUrl: textOf(body.voucherUrl, 'El soporte', 500),
    note: textOf(body.note, 'La nota', 500),
    firstChargeIds,
  };
};

// ---------------------------------------------------------------- shared

/** The complex's late interest terms: its policy, the usury rates (only when on), calendar and grace. */
export const interestTerms = async (scope) => {
  const [policy, company] = await Promise.all([
    interestPolicyOf(scope.tenantId, scope.companyId),
    Company.findOne({ _id: scope.companyId, tenantId: scope.tenantId }).select('complexBilling').lean(),
  ]);
  const usuryRates = policy.late.enabled ? await UsuryRate.find().select('validFrom validTo usuryEA').lean() : [];
  return {
    late: policy.late, usuryRates, rules: graceRules(scope.companyId), monthGraceUntil: company?.complexBilling?.monthGraceUntil || null,
  };
};

const inactiveMessage = (unit) => `${unitName(unit)} está inactivo: no se le pueden registrar pagos`;

/** First write of every transaction that changes a unit's charges: serializes them. */
const lockUnit = async (scope, unitId, session) => {
  const unit = await PropertyUnit.findOneAndUpdate({ _id: unitId, ...scopeOf(scope) }, { $inc: { paymentLock: 1 } }, { new: true, session }).lean();
  if (!unit) throw new AppError('No encontramos esa unidad', 404);
  return unit;
};

/** The unit's live charges and approved payments, as they stand in `session`. */
const ledgerOf = async (scope, unitId, session) => {
  const charges = await Charge.find({ ...scopeOf(scope), unitId, status: { $ne: 'voided' } }).session(session || null).lean();
  const payments = await UnitPayment.find({ ...scopeOf(scope), unitId, status: 'approved' }).sort({ paidAt: 1, createdAt: 1, _id: 1 }).session(session || null).lean();
  return { charges, payments };
};

/**
 * How `amount` paid on `paidDay` is applied to the unit's open charges: chargeInterest on that day,
 * what the unit owed that day on its overdue charges (overdueOn, for the discount's requiresNoDebt),
 * then allocate. Each open charge carries the day of its last payment and, when `discountOnOf(charge)`
 * says so, another day for its discount.
 */
const planPayment = ({
  charges, payments, terms, amount, paidDay, firstChargeIds = [], discountOnOf = null,
}) => {
  const interest = chargeInterest({ charges, payments, asOf: paidDay, ...terms });
  const overdue = overdueOn({ charges, payments, interest, day: paidDay });
  const dated = datedPayments(payments);
  const open = charges.filter((c) => OPEN_CHARGE_STATUSES.includes(c.status)).map((c) => {
    const days = (dated.get(idOf(c._id)) || []).filter((p) => p.amount > 0).map((p) => p.date).sort();
    return { ...c, lastPaidOn: days.length ? days[days.length - 1] : null, discountOn: discountOnOf ? discountOnOf(c) : undefined };
  });
  const { applied, credit } = allocate({
    amount, charges: open, interest, paidAt: paidDay, firstChargeIds, overdue,
  });
  return { applied, credit, interest, open };
};

const statusOf = (charge) => {
  const covered = charge.paidAmount + charge.discountApplied;
  if (covered >= charge.amount) return 'paid';
  return covered > 0 ? 'partial' : 'pending';
};

/**
 * Adds (sign 1) or takes back (sign −1) applied entries on their charges, each written only if the
 * charge still is as it was read: anything else is a 409 and nothing is kept. Updates `charges` (the
 * objects read) so later steps of the transaction see the new values. Never lets what is paid pass
 * the charge's amount, nor go below zero.
 */
const writeEntries = async (scope, charges, entries, session, sign = 1) => {
  const byId = new Map(charges.map((c) => [idOf(c._id), c]));
  const totals = new Map();
  entries.forEach((e) => {
    const t = totals.get(idOf(e.chargeId)) || { capital: 0, interest: 0, discount: 0 };
    totals.set(idOf(e.chargeId), { capital: t.capital + e.capital, interest: t.interest + e.interest, discount: t.discount + e.discount });
  });
  for (const [chargeId, t] of totals) {
    const charge = byId.get(chargeId);
    if (!charge) throw new AppError(CHANGED, 409);
    const next = {
      paidAmount: charge.paidAmount + sign * t.capital,
      interestPaid: charge.interestPaid + sign * t.interest,
      discountApplied: charge.discountApplied + sign * t.discount,
    };
    if (next.paidAmount < 0 || next.interestPaid < 0 || next.discountApplied < 0 || next.paidAmount + next.discountApplied > charge.amount) {
      throw new AppError(CHANGED, 409);
    }
    next.status = statusOf({ ...charge, ...next });
    const { matchedCount } = await Charge.updateOne(
      {
        _id: charge._id, ...scopeOf(scope), status: charge.status, paidAmount: charge.paidAmount, interestPaid: charge.interestPaid, discountApplied: charge.discountApplied,
      },
      { $set: next },
      { session },
    );
    if (matchedCount !== 1) throw new AppError(CHANGED, 409);
    Object.assign(charge, next);
  }
};

/** The unit's current billing contact, or null. */
const contactOf = async (scope, unitId, session) => {
  const link = await UnitResident.findOne({ ...scopeOf(scope), unitId, isBillingContact: true, to: null }).select('clientId').session(session || null).lean();
  return link?.clientId || null;
};

const entryView = (entry, charges) => {
  const charge = charges.find((c) => idOf(c._id) === idOf(entry.chargeId));
  return {
    ...entry,
    chargeId: idOf(entry.chargeId),
    conceptName: charge?.conceptName,
    period: charge?.period,
    dueDate: charge?.dueDate,
  };
};

const checkFirst = (firstChargeIds, open) => {
  const ids = new Set(open.map((c) => idOf(c._id)));
  if (!firstChargeIds.every((id) => ids.has(id))) throw new AppError(CHARGE_NOT_FOUND, 404);
};

// ---------------------------------------------------------------- preview and register

/**
 * How a payment would be applied, without saving anything: `applied` (with each charge's concept and
 * month), `credit`, the open charges with their interest on that day (with their `origin`: a pending
 * opening balance is 'opening_balance' and its id is not kept), and `missingUsury` (maxLegal
 * without a usury rate: no interest charged those days). A pending opening balance is shown as the
 * charge registering the payment would turn it into (only in memory: its id is not kept).
 */
export const previewPayment = async (scope, body) => {
  const input = readPayment(body, { register: false });
  const unit = await findUnit(scope, input.unitId);
  if (unit.status !== 'active') throw new AppError(inactiveMessage(unit), 409);
  const terms = await interestTerms(scope);
  const ledger = await ledgerOf(scope, unit._id);
  const charges = [...ledger.charges, ...openingBalanceChargesOf(scope, [unit.toObject()])];
  const { payments } = ledger;
  const plan = planPayment({ charges, payments, terms, ...input });
  checkFirst(input.firstChargeIds, plan.open);
  return {
    unitId: idOf(unit._id),
    unitLabel: unitLabel(unit),
    amount: input.amount,
    paidAt: input.paidDay,
    applied: plan.applied.map((e) => entryView(e, charges)),
    credit: plan.credit,
    charges: plan.open.map((c) => ({
      _id: idOf(c._id), conceptName: c.conceptName, period: c.period, dueDate: c.dueDate, kind: c.kind, origin: c.origin, status: c.status,
      owed: c.amount - c.paidAmount - c.discountApplied, interest: plan.interest.get(idOf(c._id))?.owed || 0, discount: c.discount,
    })),
    missingUsury: plan.interest.missingUsury,
    staleUsury: plan.interest.staleUsury,
  };
};

/**
 * Registers a payment of a unit and applies it, once per `requestId` (a repeated one is a 409). An
 * inactive unit is a 409. `audit(session, payment, details)` logs it inside the transaction. Answers
 * `{ payment, unitLabel, missingUsury, staleUsury }`. Its receipt number is taken from the company's
 * counter inside the transaction: two payments at the same time conflict on it and one retries, so a
 * number is never repeated and only a committed payment uses one. Complexes and real-estate projects
 * are different companies, so their numbers never mix.
 */
export const registerPayment = async (scope, body, { audit } = {}) => {
  const input = readPayment(body, { register: true });
  const unit = await findUnit(scope, input.unitId);
  await convertOpeningBalances(scope);
  const terms = await interestTerms(scope);
  await ensureSequence(scope.companyId, scope.tenantId, 'RECEIPT');
  const release = await claimPaymentRequest(`complex-payment:${scope.companyId}`, input.requestId);
  try {
    return await inTransaction(async (session) => {
      const locked = await lockUnit(scope, unit._id, session);
      if (locked.status !== 'active') throw new AppError(inactiveMessage(locked), 409);
      const { charges, payments } = await ledgerOf(scope, unit._id, session);
      const plan = planPayment({ charges, payments, terms, ...input });
      checkFirst(input.firstChargeIds, plan.open);
      await writeEntries(scope, charges, plan.applied, session);
      const paidAt = parseBusinessDate(input.paidDay);
      const receiptNumber = String(await getNextSequence(scope.companyId, scope.tenantId, 'RECEIPT', { session }));
      const [payment] = await UnitPayment.create([{
        ...scopeOf(scope),
        unitId: unit._id,
        clientId: await contactOf(scope, unit._id, session),
        amount: input.amount,
        paidAt,
        method: input.method,
        bank: input.bank,
        reference: input.reference,
        voucherUrl: input.voucherUrl,
        note: input.note,
        firstChargeIds: input.firstChargeIds.length ? input.firstChargeIds : undefined,
        applied: plan.applied.map((e) => ({ ...e, at: paidAt })),
        creditRemaining: plan.credit,
        receiptNumber,
        createdBy: actorOf(scope),
      }], { session });
      await audit?.(session, payment, {
        unitId: idOf(unit._id),
        amount: input.amount,
        paidAt: input.paidDay,
        method: input.method,
        receiptNumber,
        applied: plan.applied.map((e) => ({ ...e, chargeId: idOf(e.chargeId) })),
        credit: plan.credit,
        firstChargeIds: input.firstChargeIds,
        missingUsury: plan.interest.missingUsury,
      });
      return {
        payment: payment.toObject(), unitLabel: unitLabel(locked), missingUsury: plan.interest.missingUsury, staleUsury: plan.interest.staleUsury,
      };
    });
  } catch (error) {
    await release();
    throw error;
  }
};

// ---------------------------------------------------------------- reverse

/**
 * After reversing `payment`, the discounts with requiresNoDebt that other payments of the unit earned
 * on or after its first day are judged again without it: if on that payment's day the unit owed
 * something overdue that the payment itself did not cover, the discount goes (the charge owes it
 * again, partial). Answers what it removed, for the audit.
 */
const recheckDiscounts = async (scope, payment, entries, terms, session) => {
  if (!entries.length) return [];
  const fromDay = entries.map((e) => dayOf(e.at)).sort()[0];
  const { charges, payments } = await ledgerOf(scope, payment.unitId, session);
  const others = payments.filter((p) => idOf(p._id) !== idOf(payment._id));
  const byId = new Map(charges.map((c) => [idOf(c._id), c]));
  const removed = [];
  for (const other of others) {
    for (const entry of other.applied) {
      const charge = byId.get(idOf(entry.chargeId));
      const day = dayOf(entry.at);
      if (!(entry.discount > 0) || day < fromDay || !charge || charge.discount?.requiresNoDebt === false) continue;
      const interest = chargeInterest({ charges, payments: others, asOf: day, ...terms });
      const owed = overdueOn({ charges, payments: others, interest, day });
      const debt = [...owed].reduce((sum, [key, v]) => (key === idOf(charge._id) ? sum : sum + v.capital + v.interest), 0);
      if (!debt) continue;
      const next = { discountApplied: charge.discountApplied - entry.discount };
      next.status = statusOf({ ...charge, ...next });
      const { matchedCount } = await Charge.updateOne(
        { _id: charge._id, ...scopeOf(scope), paidAmount: charge.paidAmount, discountApplied: charge.discountApplied },
        { $set: next },
        { session },
      );
      if (matchedCount !== 1 || next.discountApplied < 0) throw new AppError(CHANGED, 409);
      await UnitPayment.updateOne(
        { _id: other._id, ...scopeOf(scope) },
        { $set: { 'applied.$[entry].discount': 0 } },
        { arrayFilters: [{ 'entry.chargeId': charge._id, 'entry.discount': { $gt: 0 } }], session },
      );
      removed.push({ chargeId: idOf(charge._id), amount: entry.discount, paymentId: idOf(other._id), reason: 'not_up_to_date' });
      Object.assign(charge, next);
      entry.discount = 0;
    }
  }
  return removed;
};

/**
 * Reverses a payment, with a reason: every entry it applied (its own and those of its credit) is
 * taken back, so those charges owe again, and its credit is gone. A charge left unsettled loses its
 * early payment discount, also the one another payment earned on it, and the discounts that needed the
 * unit up to date are judged again (recheckDiscounts). The charges it reopens are paid at once by the
 * credit of the unit's other payments, oldest first (`creditUsed` in the audit). A reversed payment is
 * a 409. `audit(session, payment, details)` logs it inside the transaction; `onCreditApplied` each use
 * of credit.
 */
export const reversePayment = async (scope, paymentId, { reason, audit, onCreditApplied } = {}) => {
  const why = textOf(reason, 'El motivo', 500);
  if (!why) throw new AppError('Escribe por qué reversas el pago', 400);
  if (!mongoose.isValidObjectId(paymentId)) throw new AppError(PAYMENT_NOT_FOUND, 404);
  const terms = await interestTerms(scope);
  return inTransaction(async (session) => {
    const found = await UnitPayment.findOne({ _id: paymentId, ...scopeOf(scope) }).select('unitId status').session(session).lean();
    if (!found) throw new AppError(PAYMENT_NOT_FOUND, 404);
    if (found.status === 'reversed') throw new AppError('Este pago ya está reversado', 409);
    await lockUnit(scope, found.unitId, session);
    // Read again after the lock: what it applied may have grown with its credit meanwhile
    const payment = await UnitPayment.findOne({ _id: paymentId, ...scopeOf(scope) }).session(session);
    if (payment.status === 'reversed') throw new AppError('Este pago ya está reversado', 409);
    const entries = payment.applied.map((e) => e.toObject());
    const charges = await Charge.find({ _id: { $in: entries.map((e) => e.chargeId) }, ...scopeOf(scope) }).session(session).lean();
    await writeEntries(scope, charges, entries, session, -1);

    // A charge that no longer is settled has no discount: neither does any other payment on it
    const discountsRemoved = [];
    for (const charge of charges) {
      if (!(charge.discountApplied > 0) || charge.paidAmount + charge.discountApplied >= charge.amount) continue;
      const removed = charge.discountApplied;
      const { matchedCount } = await Charge.updateOne(
        { _id: charge._id, ...scopeOf(scope), paidAmount: charge.paidAmount, discountApplied: removed },
        { $set: { discountApplied: 0, status: statusOf({ ...charge, discountApplied: 0 }) } },
        { session },
      );
      if (matchedCount !== 1) throw new AppError(CHANGED, 409);
      await UnitPayment.updateMany(
        { ...scopeOf(scope), 'applied.chargeId': charge._id, status: 'approved', _id: { $ne: payment._id } },
        { $set: { 'applied.$[entry].discount': 0 } },
        { arrayFilters: [{ 'entry.chargeId': charge._id, 'entry.discount': { $gt: 0 } }], session },
      );
      discountsRemoved.push({ chargeId: idOf(charge._id), amount: removed, reason: 'unsettled' });
    }
    discountsRemoved.push(...await recheckDiscounts(scope, payment, entries, terms, session));

    const creditReturned = payment.creditRemaining;
    payment.set({
      status: 'reversed', creditRemaining: 0, reversedAt: new Date(), reversedBy: actorOf(scope), reverseReason: why,
    });
    await payment.save({ session });
    // What it reopened is new debt: the credit of the unit's other payments pays it
    const creditUsed = await applyUnitCredit(scope, [payment.unitId], session, { audit: onCreditApplied, terms });
    await audit?.(session, payment, {
      unitId: idOf(payment.unitId),
      amount: payment.amount,
      paidAt: bogotaYmd(payment.paidAt),
      reason: why,
      undone: entries.map((e) => ({ chargeId: idOf(e.chargeId), capital: e.capital, interest: e.interest, discount: e.discount, fromCredit: !!e.fromCredit })),
      creditReturned,
      discountsRemoved,
      creditUsed,
    });
    return payment.toObject();
  });
};

// ---------------------------------------------------------------- credit

/** Audit of a credit applied by an issue that nobody asked for (the scheduler). */
const systemCreditAudit = (scope) => (session, payment, details) => AuditLog.create([{
  userId: SYSTEM_USER_ID,
  userFullName: 'Operix (automático)',
  role: 'system',
  action: 'APPLY_UNIT_CREDIT',
  module: MODULE,
  tenantId: scope.tenantId,
  companyId: scope.companyId,
  targetId: idOf(payment._id),
  details,
}], { session });

/**
 * Uses the credit of one unit, inside `session` (the unit is locked first): from its oldest payment to
 * its newest, the credit pays the unit's open charges as a payment made today would (interest on the
 * real day, then capital, oldest first), as new entries of that payment (`fromCredit`, and `runId` when
 * a month's issue applies it). The discount is judged as of when the money was there for that charge:
 * the payment's day, or the day the charge was created if it came later. Idempotent: it only uses what
 * credit is left on what is still open. Answers the pesos used.
 */
const useUnitCredit = async (scope, unitId, session, { terms, runId = null, log }) => {
  await lockUnit(scope, unitId, session);
  const { charges, payments } = await ledgerOf(scope, unitId, session);
  const today = bogotaYmd();
  const at = new Date();
  let used = 0;
  for (const payment of payments.filter((p) => p.creditRemaining > 0)) {
    const paidOn = dayOf(payment.paidAt);
    const discountOnOf = (c) => {
      const created = c.createdAt ? dayOf(c.createdAt) : today;
      return created > paidOn ? created : paidOn;
    };
    const plan = planPayment({
      charges, payments, terms, amount: payment.creditRemaining, paidDay: today, discountOnOf,
    });
    if (!plan.applied.length) break;
    await writeEntries(scope, charges, plan.applied, session);
    const entries = plan.applied.map((e) => ({
      ...e, at, fromCredit: true, ...(runId ? { runId } : {}),
    }));
    const { matchedCount } = await UnitPayment.updateOne(
      {
        _id: payment._id, ...scopeOf(scope), status: 'approved', creditRemaining: payment.creditRemaining,
      },
      { $push: { applied: { $each: entries } }, $set: { creditRemaining: plan.credit } },
      { session },
    );
    if (matchedCount !== 1) throw new AppError(CHANGED, 409);
    const spent = payment.creditRemaining - plan.credit;
    used += spent;
    payment.applied = [...payment.applied, ...entries];
    await log(session, payment, {
      unitId: idOf(unitId), runId: runId ? idOf(runId) : null, used: spent, creditRemaining: plan.credit,
      applied: plan.applied.map((e) => ({ ...e, chargeId: idOf(e.chargeId) })),
    });
    payment.creditRemaining = plan.credit;
  }
  return used;
};

/**
 * Uses the credit of `unitIds` on their open charges, inside `session` (useUnitCredit), for the units
 * that have credit: what a new debt (a manual charge or fine, an opening balance, a reversal that
 * reopens charges) calls in its own transaction. Answers the pesos used. `audit(session, payment,
 * details)` logs each payment's use (the system by default).
 */
export const applyUnitCredit = async (scope, unitIds, session, { audit, terms } = {}) => {
  const ids = [...new Set(listOf(unitIds).map(idOf))];
  if (!ids.length) return 0;
  const withCredit = await UnitPayment.distinct('unitId', {
    ...scopeOf(scope), unitId: { $in: ids }, status: 'approved', creditRemaining: { $gt: 0 },
  }).session(session);
  if (!withCredit.length) return 0;
  const conditions = terms || await interestTerms(scope);
  const log = audit || systemCreditAudit(scope);
  let used = 0;
  for (const unitId of withCredit.map(idOf).sort()) used += await useUnitCredit(scope, unitId, session, { terms: conditions, log });
  return used;
};

/**
 * Uses the credit of the units of an issued month (`runId`), each unit in its own transaction
 * (useUnitCredit). Safe to run again (a resumed issue): each unit runs from what is left, so a credit
 * is never used twice. Only while the month is issuing or issued: the transaction writes the run
 * while it is issuing, so a void of the month at the same time conflicts with it. Answers the pesos
 * of credit used. `audit(session, payment, details)` logs each payment's use.
 */
export const applyCredits = async (scope, { runId, unitIds, audit } = {}) => {
  const run = await BillingRun.findOne({ _id: runId, ...scopeOf(scope) }).select('lines.unitId status').lean();
  if (!run || !['issuing', 'issued'].includes(run.status)) return 0;
  const units = unitIds || [...new Set(listOf(run.lines).map((l) => idOf(l.unitId)))];
  if (!units.length) return 0;
  const withCredit = await UnitPayment.distinct('unitId', {
    ...scopeOf(scope), unitId: { $in: units }, status: 'approved', creditRemaining: { $gt: 0 },
  });
  if (!withCredit.length) return 0;
  const terms = await interestTerms(scope);
  const log = audit || systemCreditAudit(scope);
  let used = 0;
  for (const unitId of withCredit) {
    used += await inTransaction(async (session) => {
      const issuing = await BillingRun.findOneAndUpdate({ _id: runId, ...scopeOf(scope), status: 'issuing' }, { $set: { issuingAt: new Date() } }, { session }).lean();
      if (!issuing && !(await BillingRun.exists({ _id: runId, ...scopeOf(scope), status: 'issued' }).session(session))) return 0;
      return useUnitCredit(scope, unitId, session, { terms, runId, log });
    });
  }
  return used;
};

const receiptsText = (payments) => {
  const numbers = [...new Set(payments.map((p) => p.receiptNumber).filter(Boolean))];
  if (!numbers.length) return PAY_FIRST;
  if (numbers.length === 1) return `${PAY_FIRST} (recibo ${numbers[0]})`;
  return `${PAY_FIRST} (recibos ${numbers.slice(0, -1).join(', ')} y ${numbers[numbers.length - 1]})`;
};

/**
 * Before `charges` are voided, inside `session`: what the units' credit paid on them (`fromCredit`
 * entries, whichever month or change applied them) is taken off the charges and pulled from its
 * payment, and that credit comes back. A charge with money paid on it (an entry that is not credit) is
 * a 409 that names its receipts: that payment is reversed first. Each unit is locked first. Answers
 * `[{ paymentId, receiptNumber, unitId, amount, discount, chargeIds }]`, the credit given back.
 */
export const takeBackCredit = async (scope, charges, session) => {
  const ids = charges.map((c) => c._id);
  const wanted = new Set(ids.map(idOf));
  const onCharges = (payment) => listOf(payment.applied).filter((e) => wanted.has(idOf(e.chargeId)));
  const paymentsOn = () => UnitPayment.find({ ...scopeOf(scope), status: 'approved', 'applied.chargeId': { $in: ids } })
    .sort({ paidAt: 1, createdAt: 1, _id: 1 }).session(session).lean();
  // The rule the statement's canVoid shows (voidCheck): money on a charge names its receipts
  const refuseMoney = (payments) => {
    const withMoney = payments.filter((p) => onCharges(p).some((e) => !e.fromCredit));
    if (withMoney.length) throw new AppError(receiptsText(withMoney), 409);
  };
  refuseMoney(await paymentsOn());
  for (const unitId of [...new Set(charges.map((c) => idOf(c.unitId)))].sort()) await lockUnit(scope, unitId, session);
  // Read again after the locks: nothing changes these payments' entries meanwhile
  const payments = await paymentsOn();
  refuseMoney(payments);
  const live = await Charge.find({ _id: { $in: ids }, ...scopeOf(scope) }).session(session).lean();
  if (!live.every((c) => voidCheck(c, payments).voidable)) throw new AppError(PAY_FIRST, 409);
  const restored = [];
  for (const payment of payments) {
    const entries = onCharges(payment);
    if (!entries.length) continue;
    await writeEntries(scope, live, entries, session, -1);
    const amount = entries.reduce((sum, e) => sum + e.capital + e.interest, 0);
    const { matchedCount } = await UnitPayment.updateOne(
      {
        _id: payment._id, ...scopeOf(scope), status: 'approved', creditRemaining: payment.creditRemaining,
      },
      { $pull: { applied: { fromCredit: true, chargeId: { $in: ids } } }, $inc: { creditRemaining: amount } },
      { session },
    );
    if (matchedCount !== 1) throw new AppError(CHANGED, 409);
    restored.push({
      paymentId: idOf(payment._id),
      receiptNumber: payment.receiptNumber || null,
      unitId: idOf(payment.unitId),
      amount,
      discount: entries.reduce((sum, e) => sum + e.discount, 0),
      chargeIds: [...new Set(entries.map((e) => idOf(e.chargeId)))],
    });
  }
  // Anything still applied came from nowhere this can give back (written by hand): reverse it first
  if (live.some((c) => c.paidAmount > 0 || c.interestPaid > 0 || c.discountApplied > 0)) throw new AppError(PAY_FIRST, 409);
  return restored;
};

setCreditHooks({ applyCredits, applyUnitCredit, takeBackCredit });

// ---------------------------------------------------------------- list

/** The payments, newest first, with their unit's label and the concept and month of each applied entry. Filters: unitId, clientId, status. */
export const listPayments = async (scope, query = {}) => {
  const filter = scopeOf(scope);
  ['unitId', 'clientId'].forEach((key) => {
    if (query[key] === undefined || query[key] === '') return;
    if (!mongoose.isValidObjectId(query[key])) throw new AppError('El filtro no es válido', 400);
    filter[key] = query[key];
  });
  if (filter.unitId) await findUnit(scope, filter.unitId);
  if (['approved', 'reversed'].includes(query.status)) filter.status = query.status;
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const [payments, total] = await Promise.all([
    UnitPayment.find(filter).sort({ paidAt: -1, createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    UnitPayment.countDocuments(filter),
  ]);
  const units = payments.length
    ? await PropertyUnit.find({ ...scopeOf(scope), _id: { $in: [...new Set(payments.map((p) => idOf(p.unitId)))] } }).select('block number').lean()
    : [];
  const labels = new Map(units.map((u) => [idOf(u._id), unitLabel(u)]));
  // Each applied entry says the concept and month it paid, as in the statement: one query
  const chargeIds = [...new Set(payments.flatMap((p) => listOf(p.applied).map((e) => idOf(e.chargeId))))];
  const charges = chargeIds.length
    ? await Charge.find({ ...scopeOf(scope), _id: { $in: chargeIds } }).select('conceptName period').lean()
    : [];
  const chargeById = new Map(charges.map((c) => [idOf(c._id), c]));
  const withCharge = (entry) => ({
    ...entry, chargeId: idOf(entry.chargeId), conceptName: chargeById.get(idOf(entry.chargeId))?.conceptName || '', period: chargeById.get(idOf(entry.chargeId))?.period || '',
  });
  return {
    payments: payments.map((p) => ({ ...p, unitLabel: labels.get(idOf(p.unitId)) || '', applied: listOf(p.applied).map(withCharge) })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};
