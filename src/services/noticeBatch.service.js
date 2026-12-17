import ScheduledNotice from '../models/ScheduledNotice.js';
import AppError from '../utils/AppError.js';
import { RECIPIENT_NOT_ALLOWED, isRecipientAllowed } from '../utils/recipientAllowlist.js';
import { companyWhatsAppAccount } from './whatsappTemplates.service.js';
import { isWithinContactHours, nextContactWindow, resolveContactPolicy } from './contactPolicy.service.js';
import { INTERRUPTED_SEND_ERROR, deliver, kickNotices, resetRoundTemplates } from './automaticNotices.service.js';
import { buildAudience } from './campaignAudience.service.js';
import { isNoticeEnabled, listNoticeSwitches } from './noticeSwitches.service.js';
import { RECIPIENT_NOTICES, listNoticeRecipients } from './noticeRecipients.service.js';
import { bogotaDay, loadStatement } from './statementSummary.service.js';
import { MAX_MANUAL_SEND } from './noticeManual.service.js';
import { deliverStatement } from '../controllers/statement.controller.js';

/**
 * Manual batch send from Cobranza › Destinatarios de avisos: the team picks, from the buyers a dated
 * notice goes to today, the contracts to send it to. Each contract is checked again on the server
 * (listNoticeRecipients) and goes through the same queue as the automatic notices (ScheduledNotice,
 * marked `manual`), so contact hours, opt-out and the weekly limit of Ley 2300 still apply.
 * Spec: planes/2026-12-13-destinatarios-de-avisos.md («Envío manual por lote»).
 */

export const MAX_BATCH_SEND = MAX_MANUAL_SEND;
const NEXT_REMINDER = ['send', 'skip'];
const OBJECT_ID = /^[a-f\d]{24}$/i;
// The automatic reminder already went out (or is going out): «Saltárselo» leaves it as it is
const AUTOMATIC_SKIPPABLE = ['queued', 'held'];

/** The contact hours checks the batch uses (replaceable in tests, as whatsappService is). */
export const contactWindow = { isWithin: isWithinContactHours, next: nextContactWindow };

/** The key of the manual send: one per contract (overdue) or quota (next quota) and Bogotá day. */
const manualKeyOf = (notice, row, day) => (notice === 'cuota_vencida'
  ? `cuota_vencida_manual:${row.contractId}:${day}`
  : `cuota_por_vencer_manual:${row.quota.id}:${day}`);

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A failure whose message may have reached the buyer (cut in the middle): never retried
const UNCERTAIN_FAILURE = new RegExp(`^${escapeRegex(INTERRUPTED_SEND_ERROR)}`);

/** The manual documents of a notice for this row: by contract (overdue) or by quota (next quota). */
const scopeOf = (notice, row) => (notice === 'cuota_vencida' ? { contractId: row.contractId } : { quotaId: row.quota.id });

/**
 * Whether this contract (or quota) already had its manual send of the notice today. A send that
 * failed does not count (it can be retried), unless it was cut in the middle and may have arrived.
 */
const sentByHandToday = async (company, notice, row, day) => ScheduledNotice.exists({
  companyId: company._id,
  notice,
  manual: true,
  manualDay: day,
  ...scopeOf(notice, row),
  $or: [{ status: { $ne: 'failed' } }, { error: UNCERTAIN_FAILURE }],
});

/**
 * Why this reminder must not go out again, or null: a manual send of it still waiting in the queue
 * (any day) or, for the next quota, the reminder of that quota already sent or going out. An automatic
 * reminder still queued is not a reason: the manual send takes it over (see sendReminder).
 */
const alreadyHandled = async (company, notice, row) => {
  const pending = ['queued', 'sending'];
  if (await ScheduledNotice.exists({ companyId: company._id, notice, manual: true, ...scopeOf(notice, row), status: { $in: pending } })) return 'already_queued';
  if (notice !== 'cuota_por_vencer') return null;
  const quota = { companyId: company._id, notice, quotaId: row.quota.id };
  if (await ScheduledNotice.exists({ ...quota, status: 'sent' })) return 'already_received';
  if (await ScheduledNotice.exists({ ...quota, status: 'sending' })) return 'already_queued';
  return null;
};

/**
 * Inside the contact hours: sends a claimed notice ('sending') through the queue's own deliver and
 * reads back how it ended. Returns the row result.
 */
const sendNow = async (doc, company, policy, now) => {
  try {
    await deliver(doc, company, policy, now);
  } catch (error) {
    console.error(`[NOTICE_BATCH] ${doc.notice} failed:`, error.message);
    // It may have failed after Meta took it: marked as interrupted, so it is never sent again on its own
    await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'failed', error: `${INTERRUPTED_SEND_ERROR} (${error.message})`.slice(0, 500), sentAt: null });
  }
  const after = await ScheduledNotice.findById(doc._id).select('status skipReason error').lean();
  if (after?.status === 'sent') return { result: 'sent' };
  if (after?.status === 'skipped') return { result: 'skipped', reason: after.skipReason };
  return { result: 'failed', error: after?.error || 'No se pudo enviar' };
};

/**
 * «Saltárselo»: the automatic reminder of the quota is left skipped (created if the planner had not
 * queued it yet), with who decided it, so the planner never queues it. One already sent stays as it is.
 */
const skipNextReminder = async (company, row, actor, now) => {
  const key = `cuota_por_vencer:${row.quota.id}:${bogotaDay(row.quota.dueDate)}`;
  const update = { status: 'skipped', skipReason: 'sent_by_hand', sentBy: actor, sentAt: null };
  const existing = await ScheduledNotice.findOne({ key }).select('status manual').lean();
  if (existing) {
    // A held reminder this batch just sent by hand is the manual send itself
    if (!existing.manual && AUTOMATIC_SKIPPABLE.includes(existing.status)) await ScheduledNotice.updateOne({ _id: existing._id, status: existing.status }, update);
    return;
  }
  try {
    await ScheduledNotice.create({
      tenantId: company.tenantId,
      companyId: company._id,
      clientId: row.clientId,
      contractId: row.contractId,
      quotaId: row.quota.id,
      notice: 'cuota_por_vencer',
      key,
      collection: true,
      scheduledAt: now,
      ...update,
    });
  } catch (error) {
    // Queued by the planner meanwhile: skip it unless it is already going out
    if (error?.code !== 11000) throw error;
    await ScheduledNotice.updateOne({ key, manual: { $ne: true }, status: { $in: AUTOMATIC_SKIPPABLE } }, update);
  }
};

/**
 * One quota reminder (cuota_vencida or cuota_por_vencer) of the batch. Returns the row result.
 * Today's manual key is taken first, as a lock: only the batch that inserts it (or takes back a failed
 * one) goes on. Then a held notice of the same quota, if any, is the one that goes out, and the
 * document of the key stays as the lock of the day ('held_sent_instead', not a contact).
 */
const sendReminder = async ({ company, notice, row, actor, now, policy, inside, next, day }) => {
  const handled = await alreadyHandled(company, notice, row);
  if (handled) return { result: 'skipped', reason: handled };
  if (await sentByHandToday(company, notice, row, day)) return { result: 'skipped', reason: 'already_sent_today' };
  // Nothing would ever send it: no document is left waiting
  if (!inside && !next) return { result: 'skipped', reason: 'no_contact_window' };

  const manual = { manual: true, manualDay: day, sentBy: actor };
  const timing = inside ? { status: 'sending', sentAt: now, scheduledAt: now } : { status: 'queued', scheduledAt: next };
  const key = manualKeyOf(notice, row, day);
  let lock;
  try {
    lock = (await ScheduledNotice.create({
      tenantId: company.tenantId,
      companyId: company._id,
      clientId: row.clientId,
      contractId: row.contractId,
      quotaId: row.quota.id,
      notice,
      key,
      collection: true,
      ...manual,
      ...timing,
    })).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    // Today's key exists: only a send that failed for sure is taken back for a retry
    lock = await ScheduledNotice.findOneAndUpdate(
      { key, status: 'failed', error: { $not: UNCERTAIN_FAILURE } },
      { $set: { ...manual, ...timing }, $unset: { error: 1, skipReason: 1 } },
      { new: true },
    ).lean();
    if (!lock) return { result: 'skipped', reason: 'already_sent_today' };
  }

  // An automatic notice of the same quota, held while the notice was off or still queued, is the one
  // that goes out: the buyer gets it once, by hand (a queued one would be held if the notice is off)
  const held = await ScheduledNotice.findOneAndUpdate(
    { companyId: company._id, notice, quotaId: row.quota.id, manual: { $ne: true }, status: { $in: AUTOMATIC_SKIPPABLE } },
    { ...manual, ...timing },
    { new: true, sort: { createdAt: 1 } },
  ).lean();
  let doc = lock;
  if (held) {
    await ScheduledNotice.updateOne({ _id: lock._id }, { status: 'skipped', skipReason: 'held_sent_instead', sentAt: null });
    doc = held;
  }
  if (!inside) return { result: 'queued' };
  const outcome = await sendNow(doc, company, policy, now);
  // The held notice failed for sure: the lock fails with it, so a retry can take the key back
  if (held && outcome.result === 'failed' && !UNCERTAIN_FAILURE.test(outcome.error || '')) {
    await ScheduledNotice.updateOne({ _id: lock._id }, { status: 'failed', error: String(outcome.error).slice(0, 500), sentAt: null });
  }
  return outcome;
};

/** Whether the buyer already got this week's collection contact, counted as the queue counts it. */
const weeklyLimitReached = async (company, row, policy, now) => {
  const scope = { tenantId: company.tenantId, companyId: company._id };
  const audience = await buildAudience({
    ...scope,
    filters: { mora: 'all', clientIds: [row.clientId] },
    // Only the weekly limit here: a statement still goes to a buyer with a payment in review or a promise
    exclusions: { pendingPayment: false, openPromise: false },
    category: 'UTILITY',
    policy,
    clientExclusions: false,
    importReview: false,
  }, now);
  return audience.reasons.get(row.clientId) === 'weekly_limit';
};

/**
 * Takes the statement's lock of the day for a contract: a ScheduledNotice with the key
 * `estado_cuenta_manual:<contract>:<day>` (never queued, never counted as a reminder; the statement
 * itself counts through StatementDelivery). Only the batch that inserts it, or takes back one whose send
 * failed for sure, goes on. Returns the lock or null.
 */
const takeStatementLock = async (company, row, actor, now, day) => {
  const key = `estado_cuenta_manual:${row.contractId}:${day}`;
  const fields = { manual: true, manualDay: day, sentBy: actor, status: 'sending', sentAt: now, scheduledAt: now };
  try {
    return (await ScheduledNotice.create({
      tenantId: company.tenantId, companyId: company._id, clientId: row.clientId, contractId: row.contractId, notice: 'estado_cuenta', key, ...fields,
    })).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return ScheduledNotice.findOneAndUpdate(
      { key, status: 'failed', error: { $not: UNCERTAIN_FAILURE } },
      { $set: fields, $unset: { error: 1, skipReason: 1 } },
      { new: true },
    ).lean();
  }
};

/**
 * The statement of one contract, sent by WhatsApp as the panel does, once per contract and day even
 * when two batches overlap. Sent with force: the batch asked for it already when statements are off in
 * the project, and never leaves a held notice. Returns the row result.
 */
const sendStatement = async ({ company, row, actor, now, apiUrl, policy, day }) => {
  if (await weeklyLimitReached(company, row, policy, now)) return { result: 'skipped', reason: 'weekly_limit' };
  const loaded = await loadStatement({ _id: row.contractId, tenantId: company.tenantId, companyId: company._id }, { apiUrl, now });
  if (!loaded) return { result: 'skipped', reason: 'not_listed' };
  const lock = await takeStatementLock(company, row, actor, now, day);
  if (!lock) return { result: 'skipped', reason: 'already_sent_today' };
  // Nothing went out for sure: the lock is left failed, so a later batch can take it back
  const release = (error) => ScheduledNotice.updateOne({ _id: lock._id }, { status: 'failed', error: String(error).slice(0, 500), sentAt: null });
  let outcome;
  try {
    const { status, code, uncertain } = await deliverStatement({ loaded, channel: 'whatsapp', source: 'panel', actor, now, force: true });
    if (code === RECIPIENT_NOT_ALLOWED) outcome = { result: 'skipped', reason: RECIPIENT_NOT_ALLOWED };
    else if (status === 'sent') outcome = { result: 'sent' };
    else if (uncertain) {
      const error = `${INTERRUPTED_SEND_ERROR} (estado de cuenta)`;
      await ScheduledNotice.updateOne({ _id: lock._id }, { status: 'failed', error });
      return { result: 'failed', error };
    } else outcome = { result: 'failed', error: 'No se pudo enviar el estado de cuenta' };
  } catch (error) {
    // Refused by the checks of the panel send (opt-out, manual exclusion…), with its message
    if (error.statusCode) {
      await release(error.message);
      return { result: 'skipped', reason: 'refused', error: error.message };
    }
    // Unknown failure: it may have gone out, so it is never sent again today
    await ScheduledNotice.updateOne({ _id: lock._id }, { status: 'failed', error: `${INTERRUPTED_SEND_ERROR} (${error.message})`.slice(0, 500) });
    throw error;
  }
  if (outcome.result === 'sent') await ScheduledNotice.updateOne({ _id: lock._id }, { status: 'sent' });
  else await release(outcome.error || outcome.reason);
  return outcome;
};

const MAX_AUDIT_IDS = 200;

/**
 * Sends a dated notice (cuota_por_vencer, cuota_vencida, estado_cuenta) to the contracts picked.
 * - Each contract is checked again with the list of the page: only rows with `manual.eligible` go out,
 *   the others come back skipped with their reason, and contracts not in today's list as 'not_listed'.
 * - Numbers outside WHATSAPP_ALLOWED_RECIPIENTS (test environments) are skipped as 'recipient_not_allowed'.
 * - Quota reminders: inside the contact hours they go out now (opt-out, paid, weekly limit… checked by
 *   the queue's deliver); outside them they wait queued for the next window. A held notice of the same
 *   quota is the one that goes out. `nextReminder: 'skip'` (next quota only) skips the automatic reminder.
 * - Statements: sent now through the panel send, once per contract and day (a lock document), and they
 *   count for the weekly limit; outside the contact hours they are skipped (no queue).
 * Throws AppError 400 for a wrong request, 503 when this server sends no notices and 409, with
 * `data: { project: { enabled: false, change } }`, when the notice (statements included) is off in the
 * project and `force` is not true. The batch never leaves held notices.
 * Options: `days` (the days filter of the page, next quota), `uncheckedContractIds` (the contracts the page
 * left unchecked, for the audit; `unchecked`, a count, when the ids are not given), `apiUrl` (for the
 * statement links) and `sellerId` (sellers only reach contracts they sold).
 * Returns { rows: [{ contractId, result: 'sent'|'queued'|'skipped'|'failed', reason?, error? }],
 *   counts: { sent, queued, skipped, failed }, nextWindow, audit: { action, module, details } } —
 *   the caller logs `audit` with logAudit.
 */
export const sendNoticeBatch = async (company, notice, {
  contractIds, nextReminder = 'send', force = false, days, unchecked = 0, uncheckedContractIds, apiUrl, sellerId,
} = {}, actor = null, now = new Date()) => {
  if (!RECIPIENT_NOTICES.dated.includes(notice)) throw new AppError('Ese aviso no se envía por lote.', 400);
  const unique = [...new Set((Array.isArray(contractIds) ? contractIds : []).map(String))];
  if (!unique.length) throw new AppError('Elige al menos un comprador.', 400);
  if (unique.length > MAX_BATCH_SEND) throw new AppError(`Puedes enviar hasta ${MAX_BATCH_SEND} mensajes a la vez.`, 400);
  if (!NEXT_REMINDER.includes(nextReminder)) throw new AppError('Indica si se envía o se salta el próximo recordatorio.', 400);
  if (!companyWhatsAppAccount(company)) throw new AppError('El proyecto no tiene un número de WhatsApp conectado.', 400);
  if (process.env.ENABLE_NOTIFICATIONS !== 'true') throw new AppError('Los avisos están apagados en este servidor: no se envió nada.', 503);

  // Statements too: turned off in the project, they go out only when the team confirms it (never held)
  if (!isNoticeEnabled(company, notice) && force !== true) {
    const { change } = listNoticeSwitches(company).find((s) => s.notice === notice);
    throw new AppError('Este aviso está apagado en el proyecto.', 409, { project: { enabled: false, change } });
  }

  const { rows: listed } = await listNoticeRecipients(company, notice, {
    contractIds: unique.filter((id) => OBJECT_ID.test(id)), days, sellerId, pageSize: MAX_BATCH_SEND,
  }, now);
  const rowOf = new Map(listed.map((row) => [row.contractId, row]));
  const policy = resolveContactPolicy(company.contactPolicy);
  const inside = contactWindow.isWithin(now, policy);
  const next = inside ? null : contactWindow.next(now, policy);
  const day = bogotaDay(now);
  const skipNext = notice === 'cuota_por_vencer' && nextReminder === 'skip';
  resetRoundTemplates();

  const rows = [];
  for (const contractId of unique) {
    const row = rowOf.get(contractId);
    let outcome;
    if (!row) outcome = { result: 'skipped', reason: 'not_listed' };
    else if (!row.manual.eligible) outcome = { result: 'skipped', reason: row.manual.reason };
    else if (!isRecipientAllowed(row.phone)) outcome = { result: 'skipped', reason: RECIPIENT_NOT_ALLOWED };
    else if (notice === 'estado_cuenta' && !inside) outcome = { result: 'skipped', reason: 'outside_contact_hours' };
    else if (notice !== 'estado_cuenta' && !row.quota?.id) outcome = { result: 'skipped', reason: 'not_listed' };
    else {
      try {
        outcome = notice === 'estado_cuenta'
          ? await sendStatement({ company, row, actor, now, policy, day, apiUrl: apiUrl || process.env.API_URL })
          : await sendReminder({ company, notice, row, actor, now, policy, inside, next, day });
      } catch (error) {
        console.error(`[NOTICE_BATCH] ${notice} could not be sent:`, error.message);
        outcome = { result: 'failed', error: error.message };
      }
      if (skipNext && ['sent', 'queued'].includes(outcome.result)) {
        try {
          await skipNextReminder(company, row, actor, now);
        } catch (error) {
          console.error('[NOTICE_BATCH] the next reminder could not be skipped:', error.message);
        }
      }
    }
    rows.push({ contractId, ...outcome });
  }

  const count = (result) => rows.filter((r) => r.result === result).length;
  const counts = { sent: count('sent'), queued: count('queued'), skipped: count('skipped'), failed: count('failed') };
  // For the audit: the buyers included (so the batch shows in each buyer's history) and the contracts left unchecked
  const clientIds = [...new Set(unique.map((id) => rowOf.get(id)?.clientId).filter(Boolean))];
  const leftOut = Array.isArray(uncheckedContractIds)
    ? [...new Set(uncheckedContractIds.map(String))].filter((id) => OBJECT_ID.test(id) && !unique.includes(id))
    : null;
  if (counts.queued) kickNotices();
  return {
    rows,
    counts,
    // Outside the contact hours: when the queued ones go out (null inside them)
    nextWindow: next,
    audit: {
      action: 'WHATSAPP_NOTICE_BATCH',
      module: 'WHATSAPP',
      details: {
        notice,
        included: unique.length,
        unchecked: leftOut ? leftOut.length : Math.max(0, Math.floor(Number(unchecked)) || 0),
        skipped: counts.skipped,
        force: force === true,
        nextReminder: notice === 'cuota_por_vencer' ? nextReminder : 'send',
        clientIds: clientIds.slice(0, MAX_AUDIT_IDS),
        results: rows.slice(0, MAX_AUDIT_IDS).map(({ contractId, result, reason }) => ({ contractId, result, ...(reason ? { reason } : {}) })),
        uncheckedContractIds: (leftOut || []).slice(0, MAX_AUDIT_IDS),
      },
    },
  };
};
