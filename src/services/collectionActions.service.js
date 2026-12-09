import mongoose from 'mongoose';
import Client from '../models/Client.js';
import CollectionAction from '../models/CollectionAction.js';
import Contract from '../models/Contract.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import { isAppliedToQuotas } from './paymentApplication.service.js';
import { bogotaDay, startOfBogotaDay } from './statementSummary.service.js';

export const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial', 'agent'];
/** Pendientes looks at broken promises this far back, and so does their list */
export const BROKEN_WINDOW_DAYS = 60;
/** The furthest a promise can be set */
export const MAX_PROMISE_DAYS = 180;

const DAY_MS = 24 * 60 * 60 * 1000;
const toId = (value) => new mongoose.Types.ObjectId(String(value));
// Works whether `clientId` was populated or not
const clientOf = (action) => String(action.clientId?._id || action.clientId);
export const endOfBogotaDay = (date) => new Date(`${bogotaDay(date)}T23:59:59.999-05:00`);

/** The clients a seller works with: the ones of their sales and the ones they created (as in the list) */
export const sellerClientIds = async ({ tenantId, companyId, userId }) => {
  const [sold, created] = await Promise.all([
    Contract.find({ tenantId, companyId, sellerId: userId }).distinct('client'),
    Client.find({ tenantId, companyId, createdBy: userId }).distinct('_id'),
  ]);
  return [...new Map([...sold, ...created].map((id) => [String(id), id])).values()];
};

/** An agreement's installments; older ones have a single amount and date */
export const installmentsOf = (action) => (action.promise?.installments?.length
  ? action.promise.installments
  : [{ amount: action.promise?.amount || 0, dueDate: action.promise?.dueDate }]);

/**
 * Adds to each action the state of its payment agreement («acuerdo de pago»): `promiseState`,
 * `promisePaid`, `promiseInstallments` (each installment with its `paid` and `state`), `promiseDueToday`
 * (what is left of the open installments due today) and `promiseOverdue` / `promiseBrokenSince` (what is
 * left of the broken installments, and the first broken date).
 * For each client, installments are taken by date (the nearest first, then the oldest agreement) and use
 * up the approved payments reported after the action and paid by that date, so one payment never keeps
 * two installments and a renegotiated, nearer one is kept first. Installment states:
 * - cumplida: those payments reach the amount;
 * - en_revision: not reached yet, but a payment reported in the window waits for approval;
 * - vigente: not reached and the date hasn't passed;
 * - incumplida: the date passed without it.
 * The agreement is `cumplida` when every installment is, `incumplida` from the first broken one (or
 * `reemplazada` when afterwards the client agreed a newer one on the same contract, or one of the two
 * names no contract), else `en_revision` if an installment is, else `vigente`.
 * `allActions` (optional) are every agreement of those clients, so allocation and replacement look at
 * the whole history even when `actions` is one page.
 */
export const withPromiseStates = async (actions, { tenantId, companyId }, now = new Date(), allActions = null) => {
  const empty = { promiseState: null, promisePaid: 0, promiseInstallments: null, promiseDueToday: 0, promiseOverdue: 0, promiseBrokenSince: null };
  const promised = (allActions || actions).filter((action) => action.promise?.dueDate);
  if (!promised.length) return actions.map((action) => ({ ...action, ...empty }));

  const earliest = promised.reduce((min, action) => (action.createdAt < min ? action.createdAt : min), promised[0].createdAt);
  const latestDue = promised.reduce((max, action) => (action.promise.dueDate > max ? action.promise.dueDate : max), promised[0].promise.dueDate);
  const payments = await PaymentAttempt.find({
    tenantId: toId(tenantId),
    companyId: toId(companyId),
    status: { $in: ['APROBADO', 'PENDIENTE'] },
    clientId: { $in: [...new Set(promised.map(clientOf))].map(toId) },
    createdAt: { $gte: earliest },
    fechaPago: { $lte: endOfBogotaDay(latestDue) },
  }).select('clientId contractId amount fechaPago createdAt status appliedToQuotas quotaValue').sort({ fechaPago: 1, createdAt: 1 }).lean();

  // Approved money left to allocate, per payment
  const left = new Map(payments.filter((p) => p.status === 'APROBADO').map((p) => [String(p._id), p.amount || 0]));
  const today = startOfBogotaDay(now);
  const todayKey = bogotaDay(now);
  const states = new Map();

  const byClient = new Map();
  promised.forEach((action) => byClient.set(clientOf(action), [...(byClient.get(clientOf(action)) || []), action]));
  for (const [client, list] of byClient) {
    const sameContract = (a, b) => !a.contractId || !b.contractId || String(a.contractId) === String(b.contractId);
    const units = list.flatMap((action) => installmentsOf(action).map((installment, index) => ({ action, installment, index })));
    units.sort((a, b) => new Date(a.installment.dueDate) - new Date(b.installment.dueDate) || a.action.createdAt - b.action.createdAt || a.index - b.index);
    const results = new Map(list.map((action) => [action, []]));
    units.forEach(({ action, installment, index }) => {
      const amount = installment.amount || 0;
      const due = endOfBogotaDay(installment.dueDate);
      const fits = (payment) => String(payment.clientId) === client
        && (!action.contractId || String(payment.contractId) === String(action.contractId))
        && payment.createdAt >= action.createdAt
        && payment.fechaPago <= due;
      let paid = 0;
      for (const payment of payments) {
        if (paid >= amount) break;
        if (payment.status !== 'APROBADO' || !fits(payment)) continue;
        const available = left.get(String(payment._id)) || 0;
        const take = Math.min(available, amount - paid);
        if (take <= 0) continue;
        left.set(String(payment._id), available - take);
        paid += take;
      }
      // Reported in the window and waiting for approval (legacy rows already on the quotas don't count)
      const inReview = payments.some((payment) => payment.status === 'PENDIENTE' && !isAppliedToQuotas(payment) && fits(payment));
      let state;
      if (paid >= amount) state = 'cumplida';
      else if (inReview) state = 'en_revision';
      else if (today > due) state = 'incumplida';
      else state = 'vigente';
      results.get(action)[index] = { amount, dueDate: installment.dueDate, paid, state };
    });

    list.forEach((action) => {
      const parts = results.get(action);
      const broken = parts.filter((part) => part.state === 'incumplida');
      let state;
      if (parts.every((part) => part.state === 'cumplida')) state = 'cumplida';
      else if (broken.length) state = list.some((other) => other !== action && other.createdAt > action.createdAt && sameContract(other, action)) ? 'reemplazada' : 'incumplida';
      else if (parts.some((part) => part.state === 'en_revision')) state = 'en_revision';
      else state = 'vigente';
      const leftOf = (part) => Math.max(part.amount - part.paid, 0);
      states.set(String(action._id), {
        promiseState: state,
        promisePaid: parts.reduce((total, part) => total + part.paid, 0),
        promiseInstallments: parts,
        promiseDueToday: parts.filter((part) => part.state === 'vigente' && bogotaDay(part.dueDate) === todayKey).reduce((total, part) => total + leftOf(part), 0),
        promiseOverdue: broken.reduce((total, part) => total + leftOf(part), 0),
        promiseBrokenSince: broken[0]?.dueDate || null,
      });
    });
  }

  return actions.map((action) => ({ ...action, ...(states.get(String(action._id)) || empty) }));
};

/**
 * Agreements for the Pendientes counts: open ones with an installment due today and broken ones in the last
 * BROKEN_WINDOW_DAYS days (the same window as their list).
 */
export const openPromises = async ({ tenantId, companyId, clientIds }, now = new Date()) => {
  const filter = { tenantId, companyId, 'promise.dueDate': { $exists: true } };
  if (clientIds) filter.clientId = { $in: clientIds };
  const actions = await CollectionAction.find({
    ...filter,
    'promise.dueDate': { $gte: new Date(startOfBogotaDay(now).getTime() - BROKEN_WINDOW_DAYS * DAY_MS) },
  }).lean();
  if (!actions.length) return { dueToday: [], broken: [] };
  // The whole promise history of those clients decides allocation and replacement
  const history = await CollectionAction.find({ ...filter, clientId: { $in: [...new Set(actions.map(clientOf))].map(toId) } }).lean();
  const states = await withPromiseStates(actions, { tenantId, companyId }, now, history);
  const today = bogotaDay(now);
  return {
    dueToday: states.filter((action) => !['cumplida', 'incumplida', 'reemplazada'].includes(action.promiseState)
      && action.promiseInstallments.some((part) => part.state === 'vigente' && bogotaDay(part.dueDate) === today)),
    broken: states.filter((action) => action.promiseState === 'incumplida'),
  };
};
