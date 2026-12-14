import ScheduledNotice from '../models/ScheduledNotice.js';
import AppError from '../utils/AppError.js';
import { RECIPIENT_NOT_ALLOWED, isRecipientAllowed } from '../utils/recipientAllowlist.js';
import { companyWhatsAppAccount } from './whatsappTemplates.service.js';
import { isWithinContactHours, nextContactWindow, resolveContactPolicy } from './contactPolicy.service.js';
import { deliver, kickNotices, resetRoundTemplates } from './automaticNotices.service.js';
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

/** The key of the manual send: one per contract (overdue) or quota (next quota) and Bogotá day. */
const manualKeyOf = (notice, row, day) => (notice === 'cuota_vencida'
  ? `cuota_vencida_manual:${row.contractId}:${day}`
  : `cuota_por_vencer_manual:${row.quota.id}:${day}`);

/** Whether this contract (or quota) already had its manual send of the notice today. */
const sentByHandToday = async (company, notice, row, day) => ScheduledNotice.exists({
  companyId: company._id,
  notice,
  manual: true,
  manualDay: day,
  ...(notice === 'cuota_vencida' ? { contractId: row.contractId } : { quotaId: row.quota.id }),
});

/**
 * Inside the contact hours: sends a claimed notice ('sending') through the queue's own deliver and
 * reads back how it ended. Returns the row result.
 */
const sendNow = async (doc, company, policy, now) => {
  try {
    await deliver(doc, company, policy, now);
  } catch (error) {
    console.error(`[NOTICE_BATCH] ${doc.notice} failed:`, error.message);
    await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'failed', error: String(error.message).slice(0, 500), sentAt: null });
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

/** One quota reminder (cuota_vencida or cuota_por_vencer) of the batch. Returns the row result. */
const sendReminder = async ({ company, notice, row, actor, now, policy, inside, next, day }) => {
  if (await sentByHandToday(company, notice, row, day)) return { result: 'skipped', reason: 'already_sent_today' };
  const manual = { manual: true, manualDay: day, sentBy: actor };
  const timing = inside ? { status: 'sending', sentAt: now } : { status: 'queued', scheduledAt: next };

  // A notice of the same quota held while the notice was off is the one that goes out
  let doc = await ScheduledNotice.findOneAndUpdate(
    { companyId: company._id, notice, quotaId: row.quota.id, status: 'held' },
    { ...manual, ...timing },
    { new: true, sort: { createdAt: 1 } },
  ).lean();
  if (!doc) {
    try {
      doc = (await ScheduledNotice.create({
        tenantId: company.tenantId,
        companyId: company._id,
        clientId: row.clientId,
        contractId: row.contractId,
        quotaId: row.quota.id,
        notice,
        key: manualKeyOf(notice, row, day),
        collection: true,
        scheduledAt: now,
        ...manual,
        ...timing,
      })).toObject();
    } catch (error) {
      // Someone else sent it by hand at the same time
      if (error?.code === 11000) return { result: 'skipped', reason: 'already_sent_today' };
      throw error;
    }
  }
  if (!inside) return { result: 'queued' };
  return sendNow(doc, company, policy, now);
};

/** The statement of one contract, sent by WhatsApp as the panel does. Returns the row result. */
const sendStatement = async ({ company, row, actor, now, apiUrl }) => {
  const loaded = await loadStatement({ _id: row.contractId, tenantId: company.tenantId, companyId: company._id }, { apiUrl, now });
  if (!loaded) return { result: 'skipped', reason: 'not_listed' };
  try {
    const { status, turnedOff, code } = await deliverStatement({ loaded, channel: 'whatsapp', source: 'panel', actor, now });
    if (code === RECIPIENT_NOT_ALLOWED) return { result: 'skipped', reason: RECIPIENT_NOT_ALLOWED };
    // Statements turned off in the project: it waits in «Enviar manualmente», as from the panel
    if (turnedOff) return { result: 'skipped', reason: 'project_off' };
    if (status === 'sent') return { result: 'sent' };
    return { result: 'failed', error: 'No se pudo enviar el estado de cuenta' };
  } catch (error) {
    // Refused by the checks of the panel send (opt-out, manual exclusion…), with its message
    if (error.statusCode) return { result: 'skipped', reason: 'refused', error: error.message };
    throw error;
  }
};

/**
 * Sends a dated notice (cuota_por_vencer, cuota_vencida, estado_cuenta) to the contracts picked.
 * - Each contract is checked again with the list of the page: only rows with `manual.eligible` go out,
 *   the others come back skipped with their reason, and contracts not in today's list as 'not_listed'.
 * - Numbers outside WHATSAPP_ALLOWED_RECIPIENTS (test environments) are skipped as 'recipient_not_allowed'.
 * - Quota reminders: inside the contact hours they go out now (opt-out, paid, weekly limit… checked by
 *   the queue's deliver); outside them they wait queued for the next window. A held notice of the same
 *   quota is the one that goes out. `nextReminder: 'skip'` (next quota only) skips the automatic reminder.
 * - Statements: sent now through the panel send; outside the contact hours they are skipped (no queue).
 * Throws AppError 400 for a wrong request, 503 when this server sends no notices and 409, with
 * `data: { project: { enabled: false, change } }`, when the notice is off in the project and `force` is not true.
 * Options: `days` (the days filter of the page, next quota), `unchecked` (how many the page unchecked,
 * for the audit) and `apiUrl` (for the statement links).
 * Returns { rows: [{ contractId, result: 'sent'|'queued'|'skipped'|'failed', reason?, error? }],
 *   counts: { sent, queued, skipped, failed }, nextWindow, audit: { action, module, details } } —
 *   the caller logs `audit` with logAudit.
 */
export const sendNoticeBatch = async (company, notice, {
  contractIds, nextReminder = 'send', force = false, days, unchecked = 0, apiUrl,
} = {}, actor = null, now = new Date()) => {
  if (!RECIPIENT_NOTICES.dated.includes(notice)) throw new AppError('Ese aviso no se envía por lote.', 400);
  const unique = [...new Set((Array.isArray(contractIds) ? contractIds : []).map(String))];
  if (!unique.length) throw new AppError('Elige al menos un comprador.', 400);
  if (unique.length > MAX_BATCH_SEND) throw new AppError(`Puedes enviar hasta ${MAX_BATCH_SEND} mensajes a la vez.`, 400);
  if (!NEXT_REMINDER.includes(nextReminder)) throw new AppError('Indica si se envía o se salta el próximo recordatorio.', 400);
  if (!companyWhatsAppAccount(company)) throw new AppError('El proyecto no tiene un número de WhatsApp conectado.', 400);
  if (process.env.ENABLE_NOTIFICATIONS !== 'true') throw new AppError('Los avisos están apagados en este servidor: no se envió nada.', 503);

  // Statements have no automatic send: their switch is handled by the panel send itself
  if (notice !== 'estado_cuenta' && !isNoticeEnabled(company, notice) && force !== true) {
    const { change } = listNoticeSwitches(company).find((s) => s.notice === notice);
    throw new AppError('Este aviso está apagado en el proyecto.', 409, { project: { enabled: false, change } });
  }

  const { rows: listed } = await listNoticeRecipients(company, notice, {
    contractIds: unique.filter((id) => OBJECT_ID.test(id)), days, pageSize: MAX_BATCH_SEND,
  }, now);
  const rowOf = new Map(listed.map((row) => [row.contractId, row]));
  const policy = resolveContactPolicy(company.contactPolicy);
  const inside = isWithinContactHours(now, policy);
  const next = inside ? null : nextContactWindow(now, policy);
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
          ? await sendStatement({ company, row, actor, now, apiUrl: apiUrl || process.env.API_URL })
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
        unchecked: Math.max(0, Math.floor(Number(unchecked)) || 0),
        skipped: counts.skipped,
        force: force === true,
        nextReminder: notice === 'cuota_por_vencer' ? nextReminder : 'send',
      },
    },
  };
};
