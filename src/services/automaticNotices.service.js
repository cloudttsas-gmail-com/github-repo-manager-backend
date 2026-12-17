import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Client from '../models/Client.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED, SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import {
  companyWhatsAppAccount, money, propertyName, quotaNumberText, sendCompanyNotice, shortDate, weekdayDate,
} from './whatsappTemplates.service.js';
import { whatsappService } from './whatsapp.service.js';
import { isWithinContactHours, resolveContactPolicy, weeklyWhatsAppContacts } from './contactPolicy.service.js';
import { buildAudience, mobilePhone } from './campaignAudience.service.js';
import { bogotaDay, quotaPendingAmount } from './statementSummary.service.js';
import { daysLate, nonBusinessReason, payByDay } from '../utils/businessDays.js';
import { graceRules, payByRules } from './businessCalendar.service.js';
import { publicLinkUrl } from '../utils/publicLinks.js';
import { isNoticeEnabled } from './noticeSwitches.service.js';
import { isImportReviewPaused, IMPORT_REVIEW_SKIP } from './importReview.service.js';
import { heldContracts, isNoticeHeld } from './importReviewChecks.service.js';
import { clientExclusionsOf, isClientExcluded } from './clientNoticeExclusions.service.js';
import { RECIPIENT_NOT_ALLOWED } from '../utils/recipientAllowlist.js';

/**
 * WhatsApp notices Operix sends to buyers on its own: the payment plan (and its updates), the quota
 * reminders and the rejected payment. Each one waits in ScheduledNotice until the project's contact
 * hours (Ley 2300) and is checked again right before it goes out. Plan: planes/2026-11-26-recordatorios-whatsapp.md.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WORKER_INTERVAL_MS = 60 * 1000;
// Reminders are planned once an hour: each quota and step has one key, so planning again adds nothing
const PLAN_INTERVAL_MS = 60 * 60 * 1000;
const MAX_PER_ROUND = 200;
const STALE_MS = 10 * 60 * 1000;
const CLOSED_CONTRACT = CLOSED_CONTRACT_STATUS;

// Days a quota has been overdue when its reminder goes out. A step missed by more than a week is
// skipped: turning reminders on never floods old debts (those go by Envíos)
export const OVERDUE_STEPS = [1, 8, 15, 30];
const STEP_WINDOW_DAYS = 7;
/** How far back the planner looks for overdue quotas: older ones get no automatic reminder. */
export const PLANNER_LOOKBACK_DAYS = OVERDUE_STEPS.at(-1) + STEP_WINDOW_DAYS + 1;
const NON_BUSINESS_MARGIN_DAYS = 7;
export const REMINDER_DAYS_BEFORE = [1, 2, 3, 5, 7];
export const REMINDER_DEFAULTS = { enabled: false, daysBefore: 3 };

/** The project's reminder settings, with the defaults. */
export const resolveReminders = (reminders = {}) => ({
  enabled: reminders?.enabled === true,
  daysBefore: REMINDER_DAYS_BEFORE.includes(Number(reminders?.daysBefore)) ? Number(reminders.daysBefore) : REMINDER_DEFAULTS.daysBefore,
});

/** Checks the reminder settings sent by the panel; throws a message for the first wrong field. */
export const validateReminders = (input = {}) => {
  const out = {};
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('Indica si los recordatorios están activos.');
    out.enabled = input.enabled;
  }
  if (input.daysBefore !== undefined) {
    if (!REMINDER_DAYS_BEFORE.includes(Number(input.daysBefore))) throw new Error(`El recordatorio antes del vencimiento puede salir ${REMINDER_DAYS_BEFORE.join(', ')} días antes.`);
    out.daysBefore = Number(input.daysBefore);
  }
  return out;
};

// Calendar days between two Bogotá dates (YYYY-MM-DD)
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/** Queues a notice; a key already queued is left as it was. Returns the notice or null. */
const enqueue = async (doc) => {
  try {
    return await ScheduledNotice.create(doc);
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
};

const sortQuotas = (quotas) => [...quotas].sort((a, b) => {
  if (a.type !== b.type) return a.type === 'inicial' ? -1 : 1;
  return Number(a.number) - Number(b.number);
});

/**
 * The payment plan by WhatsApp, with its PDF: the first one (`operix_plan_pagos`) or, with a reason,
 * the update (`operix_plan_actualizado`). Each call is a new send (sending it again is a team's choice).
 */
export const queuePaymentPlanNotice = async ({ company, client, contract, quotas, updateReason = '' }) => {
  if (!company || !client?.phone || !contract?._id || !quotas?.length || !companyWhatsAppAccount(company)) return null;
  const sorted = sortQuotas(quotas);
  const byDate = [...quotas].filter((q) => q.dueDate).sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
  const firstUnpaid = sorted.find((q) => !SETTLED_QUOTA_STATUSES.includes(q.status)) || sorted[0];
  const notice = updateReason ? 'plan_actualizado' : 'plan_pagos';
  const queued = await enqueue({
    tenantId: company.tenantId,
    companyId: company._id,
    clientId: client._id,
    contractId: contract._id,
    notice,
    key: `${notice}:${contract._id}:${Date.now()}:${new mongoose.Types.ObjectId()}`,
    values: updateReason
      ? { reason: String(updateReason).trim(), fromQuota: quotaNumberText(firstUnpaid) }
      : { quotaCount: String(quotas.length), firstDate: shortDate(byDate[0]?.dueDate) },
  });
  if (queued) kickNotices();
  return queued;
};

/** Tells the buyer that a payment they reported was rejected, and why (`operix_pago_rechazado`). */
export const queueRejectedPaymentNotice = async (attempt) => {
  if (!attempt?.clientId) return null;
  const company = await Company.findById(attempt.companyId);
  if (!company || !companyWhatsAppAccount(company)) return null;
  const queued = await enqueue({
    tenantId: attempt.tenantId,
    companyId: attempt.companyId,
    clientId: attempt.clientId,
    contractId: attempt.contractId,
    paymentAttemptId: attempt._id,
    notice: 'pago_rechazado',
    key: `pago_rechazado:${attempt._id}`,
    values: {
      amount: money(attempt.amount),
      date: shortDate(attempt.fechaPago || attempt.createdAt),
      reason: String(attempt.rejectedReason || 'no coincide con nuestros registros').trim().replace(/[.\s]+$/, ''),
    },
  });
  if (queued) kickNotices();
  return queued;
};

/**
 * The reminder the planner picks today for ONE contract, from its quotas and the date only (not from
 * what was already sent): the oldest overdue quota on its step (`cuota_vencida`, with `step`), or else
 * the quota whose day to pay (`payByDay`) comes first within `daysBefore` days (`cuota_por_vencer`,
 * with `due`), or null. Quotas paid, cancelled, without balance, older than PLANNER_LOOKBACK_DAYS or
 * past the fetch margin are ignored, as the planner never loads them.
 * Returns { notice, key, quota, order, step } | { notice, key, quota, order, due } | null.
 */
export const pickQuotaReminder = ({ quotas, companyId, daysBefore, now = new Date() }) => {
  const today = bogotaDay(now);
  const lastDay = bogotaDay(new Date(now.getTime() + daysBefore * DAY_MS));
  const oldest = new Date(now.getTime() - PLANNER_LOOKBACK_DAYS * DAY_MS);
  // A run of non-business days (a Saturday holiday, Sunday and a Monday holiday) moves the day to pay
  // a few days before the due date: look a week more and let payByDay decide
  const newest = new Date(now.getTime() + (daysBefore + 1 + NON_BUSINESS_MARGIN_DAYS) * DAY_MS);
  let picked = null;
  for (const quota of quotas || []) {
    if (!quota.dueDate || SETTLED_QUOTA_STATUSES.includes(quota.status) || quotaPendingAmount(quota) <= 0) continue;
    const dueAt = new Date(quota.dueDate);
    if (dueAt < oldest || dueAt > newest) continue;
    const due = bogotaDay(quota.dueDate);
    const payBy = payByDay(due, payByRules(companyId));
    const late = daysLate(quota.dueDate, now, graceRules(companyId));
    let reminder = null;
    if (late >= 1) {
      const step = [...OVERDUE_STEPS].reverse().find((s) => s <= late);
      if (step && late - step < STEP_WINDOW_DAYS) reminder = { notice: 'cuota_vencida', key: `cuota_vencida:${quota._id}:${step}`, order: -late, step };
    } else if (due > today && payBy >= today && payBy <= lastDay) {
      reminder = { notice: 'cuota_por_vencer', key: `cuota_por_vencer:${quota._id}:${due}`, order: daysBetween(today, payBy), due };
    }
    if (reminder && (!picked || reminder.order < picked.order)) picked = { ...reminder, quota };
  }
  return picked;
};

/**
 * Today's reminder of each contract of the project, chosen by pickQuotaReminder, without queueing
 * anything: Map(contractId → { notice, key, quota, contract }). Neither the switches nor the pause are
 * checked here: planQuotaReminders does, and the review after an import previews with it while paused.
 */
export const planCandidates = async (company, now = new Date()) => {
  const reminders = resolveReminders(company?.reminders);
  const oldest = new Date(now.getTime() - PLANNER_LOOKBACK_DAYS * DAY_MS);
  const newest = new Date(now.getTime() + (reminders.daysBefore + 1 + NON_BUSINESS_MARGIN_DAYS) * DAY_MS);

  const quotas = await Quota.find({
    tenantId: company.tenantId, companyId: company._id, status: { $nin: SETTLED_QUOTA_STATUSES }, dueDate: { $gte: oldest, $lte: newest },
  }).select('contract number type value amountPaid dueDate status').lean();
  const open = quotas.filter((q) => quotaPendingAmount(q) > 0);
  if (!open.length) return new Map();

  const contracts = await Contract.find({ _id: { $in: [...new Set(open.map((q) => String(q.contract)))] }, companyId: company._id })
    .select('client status').lean();
  const contractOf = new Map(contracts.filter((c) => c.client && !CLOSED_CONTRACT.test(c.status || '')).map((c) => [String(c._id), c]));

  const quotasByContract = new Map();
  for (const quota of open) {
    if (!contractOf.has(String(quota.contract))) continue;
    const list = quotasByContract.get(String(quota.contract));
    if (list) list.push(quota); else quotasByContract.set(String(quota.contract), [quota]);
  }
  const candidates = new Map();
  for (const [contractId, list] of quotasByContract) {
    const reminder = pickQuotaReminder({ quotas: list, companyId: company._id, daysBefore: reminders.daysBefore, now });
    if (reminder) candidates.set(contractId, { ...reminder, contract: contractOf.get(contractId) });
  }
  return candidates;
};

/**
 * Queues today's quota reminders of a project that turned them on: the quotas due in the next
 * `daysBefore` days (`operix_cuota_por_vencer`) and the overdue ones on their step (`operix_cuota_vencida`).
 * A quota due on a Sunday or a holiday counts those days from the day the buyer is asked to pay by
 * (the last business day before, `payByDay`), so the reminder arrives while there is still a contact
 * window: with «1 day before» and a Monday holiday it goes out on Friday instead of being lost.
 * One reminder per contract and run, chosen by pickQuotaReminder. Returns how many were queued.
 */
export const planQuotaReminders = async (company, now = new Date()) => {
  if (await isImportReviewPaused(company)) return 0;
  const reminders = resolveReminders(company?.reminders);
  if (!reminders.enabled || !companyWhatsAppAccount(company)) return 0;
  const candidates = await planCandidates(company, now);
  // Contracts whose imported data is still wrong get no reminder until it is fixed
  const wrongData = candidates.size ? await heldContracts(company._id) : new Map();

  let queued = 0;
  for (const { notice, key, quota, contract } of candidates.values()) {
    if (wrongData.has(String(contract._id))) continue;
    // Turned off in this project: it is kept for a manual send instead of going out
    const held = !isNoticeEnabled(company, notice);
    const doc = await enqueue({
      tenantId: company.tenantId,
      companyId: company._id,
      clientId: contract.client,
      contractId: contract._id,
      quotaId: quota._id,
      notice,
      key,
      collection: true,
      scheduledAt: now,
      ...(held ? { status: 'held' } : {}),
    });
    if (doc && !held) queued += 1;
  }
  return queued;
};

/** The number's opt-out applies to every buyer of the project who shares it. */
const phoneOptedOut = async (notice, phone) => {
  const buyers = await Client.find({ tenantId: notice.tenantId, companyId: notice.companyId, 'contactConsent.status': 'baja', phone: { $nin: [null, ''] } })
    .select('phone').lean();
  return buyers.some((b) => mobilePhone(b.phone) === phone);
};

const FESTIVO_NOTICE = 'cuota_por_vencer_festivo';
// Names of the project's approved templates, asked to Meta at most once per project and round
let roundTemplates = new Map();
const approvedTemplates = (company) => {
  const id = String(company._id);
  if (!roundTemplates.has(id)) {
    const account = companyWhatsAppAccount(company);
    roundTemplates.set(id, (account ? whatsappService.getTemplates(account) : Promise.resolve([]))
      .then((list) => new Set(list.filter((t) => t.status === 'APPROVED' && t.language === 'es').map((t) => t.name)))
      // Without the list the usual reminder goes out: a missing template never stops it
      .catch((error) => {
        console.error('[NOTICES] templates could not be read for a project:', error.message);
        return new Set();
      }));
  }
  return roundTemplates.get(id);
};

/** Error of a send cut in the middle: Meta may have delivered it, so it is never sent again on its own. */
export const INTERRUPTED_SEND_ERROR = 'El envío se interrumpió; puede que haya llegado';

const finishAs = (notice, update) => ScheduledNotice.updateOne({ _id: notice._id }, update);
const skip = (notice, skipReason) => finishAs(notice, { status: 'skipped', skipReason, sentAt: null });

/**
 * Checks a notice against current data: { skipReason } when it should not go out any more, or
 * { phone, name, send, values, template } to send it. Used by the queue and by the manual send.
 */
export const prepareDelivery = async (notice, company, policy, now) => {
  const client = await Client.findOne({ _id: notice.clientId, tenantId: notice.tenantId, companyId: notice.companyId })
    .select('name phone contactConsent noticeExclusions').lean();
  if (!client) return { skipReason: 'no_client' };
  const phone = mobilePhone(client.phone);
  if (!phone) return { skipReason: 'no_phone' };
  if (client.contactConsent?.status === 'baja' || await phoneOptedOut(notice, phone)) return { skipReason: 'opted_out' };

  let quota = null;
  if (notice.collection) {
    quota = await Quota.findOne({ _id: notice.quotaId, companyId: notice.companyId }).lean();
    if (quota?.status === QUOTA_CANCELLED) return { skipReason: 'contract_terminated' };
    if (!quota || quota.status === 'pagado' || quotaPendingAmount(quota) <= 0) return { skipReason: 'paid' };
    // A reminder that waited past the due date (Sunday, holiday), or past the day to pay a quota due
    // on one, is no longer «por vencer»
    if (notice.notice === 'cuota_por_vencer' && payByDay(quota.dueDate, payByRules(notice.companyId)) < bogotaDay(now)) return { skipReason: 'expired' };
    if (notice.notice === 'cuota_por_vencer' && bogotaDay(quota.dueDate) <= bogotaDay(now)) return { skipReason: 'expired' };
    // The same exclusions as a send: a payment in review, an open promise and the weekly limit (by number)
    const scope = { tenantId: notice.tenantId, companyId: notice.companyId };
    const contacts = await weeklyWhatsAppContacts({ ...scope, clientIds: [notice.clientId], excludeNoticeId: notice._id }, now);
    const audience = await buildAudience({
      ...scope, filters: { mora: 'all', clientIds: [String(notice.clientId)] }, exclusions: {}, category: 'UTILITY', policy, contacts, clientExclusions: false, importReview: false,
    }, now);
    if (!audience.recipients.length) return { skipReason: audience.reasons.get(String(notice.clientId)) || 'no_longer_matches' };
  }

  const contract = notice.contractId
    ? await Contract.findOne({ _id: notice.contractId, companyId: notice.companyId }).populate('lot', 'lotNumber manzana propertyType').lean()
    : null;
  const values = {
    ...(notice.values || {}),
    clientName: client.name,
    property: propertyName(contract?.lot, company.propertyType),
    slug: company.slug,
    ...(contract ? { statementUrl: publicLinkUrl('statement', contract._id) } : {}),
    ...(quota ? { quotaNumber: quotaNumberText(quota), amount: money(quotaPendingAmount(quota)), date: shortDate(quota.dueDate) } : {}),
  };
  if (['plan_pagos', 'plan_actualizado'].includes(notice.notice) && !contract) return { skipReason: 'no_contract' };
  // A terminated (or cancelled) contract gets no more notices
  if (contract && CLOSED_CONTRACT.test(contract.status || '')) return { skipReason: 'contract_terminated' };

  // Due on a Sunday or a holiday: ask to pay by the last business day before, once that template is approved
  let send = notice.notice;
  // With Saturday as no payment day (payByFriday, payOnMonday), a Saturday due date asks for Friday too
  const dayKind = notice.notice === 'cuota_por_vencer' ? nonBusinessReason(quota.dueDate, payByRules(company._id)) : null;
  if (dayKind && await approvedTemplates(company).then((names) => names.has(`operix_${FESTIVO_NOTICE}`))) {
    send = FESTIVO_NOTICE;
    Object.assign(values, { dayKind, payBy: weekdayDate(payByDay(quota.dueDate, payByRules(company._id))) });
  }
  return { phone, name: client.name, send, values, template: `operix_${send}`, client };
};

/**
 * Checks a claimed notice against current data and sends it, or says why it was left out. Used by the
 * queue and by the manual batch send (noticeBatch.service.js).
 */
export const deliver = async (notice, company, policy, now) => {
  const buyer = { noticeExclusions: await clientExclusionsOf(notice.clientId) };
  if (notice.manual) {
    // A person decided to send it: the project switch and the buyer's automatic exclusion do not
    // stop it, the manual exclusion does (and the opt-out, weekly limit… below)
    if (isClientExcluded(buyer, notice.notice, 'manual')) return skip(notice, 'client_excluded');
  } else if (await isImportReviewPaused(company) || await isNoticeHeld(company._id, notice)) {
    // Paused while imported data is reviewed, or this contract's data is still wrong: left out, never held
    return skip(notice, IMPORT_REVIEW_SKIP);
  } else if (!isNoticeEnabled(company, notice.notice) || isClientExcluded(buyer, notice.notice, 'auto')) {
    // Turned off in the project, or this buyer left out of its automatic send: kept for a manual send
    // (checked again when listed), unless the team also left the buyer out of the manual ones
    if (isClientExcluded(buyer, notice.notice, 'manual')) return skip(notice, 'client_excluded');
    return finishAs(notice, { status: 'held', sentAt: null });
  }
  const prepared = await prepareDelivery(notice, company, policy, now);
  if (prepared.skipReason) return skip(notice, prepared.skipReason);
  const { phone, send, values, template } = prepared;
  const result = await sendCompanyNotice({ company, to: phone, notice: send, values, force: true, chatClientId: notice.clientId });
  // Outside production only some numbers may get messages (WHATSAPP_ALLOWED_RECIPIENTS)
  if (notice.manual && result.code === RECIPIENT_NOT_ALLOWED) return finishAs(notice, { status: 'skipped', skipReason: RECIPIENT_NOT_ALLOWED, sentAt: null, phone, template });
  if (!result.success) {
    // A send that may have arrived (timeout, dropped connection) is marked so it is never sent again
    const error = String(result.error || 'Meta no aceptó el mensaje');
    return finishAs(notice, { status: 'failed', error: (result.uncertain ? `${INTERRUPTED_SEND_ERROR} (${error})` : error).slice(0, 500), sentAt: null, phone, template });
  }
  return finishAs(notice, { status: 'sent', sentAt: now, phone, template, waMessageId: result.data?.messages?.[0]?.id });
};

/** For the manual send: forget the approved templates read in an earlier round. */
export const resetRoundTemplates = () => { roundTemplates = new Map(); };

let running = false;
let timer = null;
let lastPlanAt = 0;

/**
 * One round: plans the reminders (once an hour), then sends what is due in projects that are inside
 * their contact hours. Outside them a notice waits for the next window.
 */
export const processScheduledNotices = async (now = () => new Date(), { plan = false } = {}) => {
  if (process.env.ENABLE_NOTIFICATIONS !== 'true') return;
  if (running) return;
  running = true;
  roundTemplates = new Map();
  try {
    // A notice claimed by a round that died never knows whether Meta got it: say so instead of resending
    await ScheduledNotice.updateMany(
      { status: 'sending', updatedAt: { $lt: new Date(now().getTime() - STALE_MS) } },
      { status: 'failed', error: INTERRUPTED_SEND_ERROR },
    );
    if (plan || now().getTime() - lastPlanAt >= PLAN_INTERVAL_MS) {
      lastPlanAt = now().getTime();
      const companies = await Company.find({ 'reminders.enabled': true });
      for (const company of companies) {
        try {
          await planQuotaReminders(company, now());
        } catch (error) {
          console.error('[NOTICES] reminders could not be planned for a project:', error.message);
        }
      }
    }

    const due = await ScheduledNotice.find({ status: 'queued', scheduledAt: { $lte: now() } }).sort({ scheduledAt: 1 }).limit(MAX_PER_ROUND).lean();
    const companies = new Map();
    for (const item of due) {
      const id = String(item.companyId);
      if (!companies.has(id)) {
        const company = await Company.findById(item.companyId);
        companies.set(id, company ? { company, policy: resolveContactPolicy(company.contactPolicy) } : null);
      }
      const entry = companies.get(id);
      if (!entry) { await skip(item, 'no_company'); continue; }
      if (!isWithinContactHours(now(), entry.policy)) continue;
      const claimed = await ScheduledNotice.findOneAndUpdate({ _id: item._id, status: 'queued' }, { status: 'sending', sentAt: now() }, { new: true }).lean();
      if (!claimed) continue;
      try {
        await deliver(claimed, entry.company, entry.policy, now());
      } catch (error) {
        console.error(`[NOTICES] ${claimed.notice} failed:`, error.message);
        await finishAs(claimed, { status: 'failed', error: String(error.message).slice(0, 500), sentAt: null });
      }
    }
  } catch (error) {
    console.error('[NOTICES] round failed:', error.message);
  } finally {
    running = false;
  }
};

/** Starts the queue: one round a minute, next to the one of Envíos. */
export const startNoticeWorker = () => {
  if (timer) return;
  timer = setInterval(() => { processScheduledNotices(); }, WORKER_INTERVAL_MS);
  timer.unref?.();
};

/**
 * Plans one project's reminders right away, in the background (after «Activar» in the review after an
 * import), then sends what is due. Errors are only logged. Returns the work, for whoever wants to wait.
 */
export const planProjectReminders = (companyId, now = () => new Date()) => new Promise((resolve) => { setImmediate(resolve); })
  .then(async () => {
    if (process.env.ENABLE_NOTIFICATIONS !== 'true') return 0;
    const company = await Company.findById(companyId);
    return company ? await planQuotaReminders(company, now()) : 0;
  })
  .catch((error) => {
    console.error('[NOTICES] reminders could not be planned for a project:', error.message);
    return 0;
  })
  .finally(() => kickNotices());

/** Sends right away what was just queued, if the project is inside its hours. Never in tests. */
export const kickNotices = () => {
  if (process.env.NODE_ENV === 'test' || !timer) return;
  setImmediate(() => { processScheduledNotices(); });
};
