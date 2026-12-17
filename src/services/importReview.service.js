import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Campaign from '../models/Campaign.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import { planCandidates, resolveReminders } from './automaticNotices.service.js';
import { overdueQuotasByContract, previewLegalTriggers } from './legalFollowUp.service.js';
import { isNoticeEnabled } from './noticeSwitches.service.js';
import { isWithinContactHours, nextContactWindow, resolveContactPolicy } from './contactPolicy.service.js';
import { companyWhatsAppAccount } from './whatsappTemplates.service.js';
import { evaluateImportReview, isUnderReview } from './importReviewChecks.service.js';

/**
 * A project's automatic WhatsApp messages stay paused while the data imported into it is reviewed.
 * The pause lives on the project (`importReview.pausedAt`); no field means no pause. It never stops what
 * a person sends by hand, nor the access code. Once activated, the contracts whose data is still wrong
 * stay held one by one (importReviewChecks.service.js).
 */

// How a project activates its messages: for the contracts that are ready, or once nothing is left to fix
export const ACTIVATION_MODES = ['ready', 'all'];

// skipReason of an automatic notice left out because its project was paused
export const IMPORT_REVIEW_SKIP = 'import_review';
// Notice of a scheduled send (Campaign) whose time came while its project was paused
export const CAMPAIGN_HELD_NOTICE = 'Retenida: revisión de datos importados';

// A document or an object with `_id` gives its id; an object without one (not a saved project) gives none
const idOf = (companyOrId) => {
  if (companyOrId && typeof companyOrId === 'object' && !(companyOrId instanceof mongoose.Types.ObjectId)) return companyOrId._id;
  return companyOrId;
};

/**
 * Whether the project is paused. Always read from the database: a partial project object
 * (e.g. selected with only `name`) cannot say, so it is never trusted.
 */
export const isImportReviewPaused = async (companyOrId) => {
  const id = idOf(companyOrId);
  if (!id || !mongoose.isValidObjectId(id)) return false;
  return Boolean(await Company.exists({ _id: id, 'importReview.pausedAt': { $exists: true } }));
};

/**
 * Pauses the project after an import. A project already paused keeps the date and the author of its
 * first pause; one already activated goes back to the pause and keeps the mode it chose.
 * A project that does not exist is not paused: { paused: false, already: false }.
 */
export const pauseForImport = async (companyId, { actor, file } = {}) => {
  const now = new Date();
  const result = await Company.updateOne(
    { _id: companyId, 'importReview.pausedAt': { $exists: false } },
    {
      $set: { 'importReview.pausedAt': now, 'importReview.by': actor, 'importReview.file': file, 'importReview.lastImportAt': now },
      $unset: { 'importReview.activatedAt': 1, 'importReview.activatedBy': 1 },
    },
  );
  if (result.matchedCount > 0) return { paused: true, already: false };
  const again = await Company.updateOne({ _id: companyId }, { $set: { 'importReview.lastImportAt': now } });
  return { paused: again.matchedCount > 0, already: again.matchedCount > 0 };
};

/** Pauses again a project activated after an import. False when it was not activated. */
export const pauseAgain = async (companyId, { actor } = {}) => {
  const result = await Company.updateOne(
    { _id: companyId, 'importReview.activatedAt': { $exists: true }, 'importReview.pausedAt': { $exists: false } },
    {
      $set: { 'importReview.pausedAt': new Date(), 'importReview.by': actor },
      $unset: { 'importReview.activatedAt': 1, 'importReview.activatedBy': 1 },
    },
  );
  return result.matchedCount > 0;
};

/** Saves how the project wants to activate its messages. False when nothing is under review. */
export const setActivationMode = async (companyId, mode) => {
  const result = await Company.updateOne({ _id: companyId, 'importReview.pausedAt': { $exists: true } }, { $set: { 'importReview.mode': mode } });
  return result.matchedCount > 0;
};

/**
 * Lifts the pause atomically. `resumed` is false when it was not paused any more; `review` is what was
 * lifted. The project keeps who activated it, when and how, so its wrong contracts stay held. The day of
 * the legal round is given back too: the round may have claimed it while paused, and the contracts
 * behind must move to para_requerimiento the same day, not the next one.
 */
export const resumeImportReview = async (companyId, { actor, mode = 'ready' } = {}) => {
  const before = await Company.findOneAndUpdate(
    { _id: companyId, 'importReview.pausedAt': { $exists: true } },
    {
      $set: { 'importReview.activatedAt': new Date(), 'importReview.activatedBy': actor, 'importReview.mode': mode },
      $unset: { 'importReview.pausedAt': 1, legalRequirementRunDay: 1 },
    },
    { new: false, projection: { importReview: 1 } },
  ).lean();
  // The held sends go out on the next round of the queue
  if (before) await Campaign.updateMany({ companyId, status: 'scheduled', notice: CAMPAIGN_HELD_NOTICE }, { $set: { notice: null } });
  return { resumed: Boolean(before), review: before?.importReview || null };
};

// ---------------------------------------------------------------- review screen

const REMINDER_NOTICES = ['cuota_por_vencer', 'cuota_vencida'];
const tenantOf = (company) => company.tenantId?._id || company.tenantId;

/** Overdue quotas of every contract of the project, computed once and for the preview. */
export const importReviewOverdue = (company, now = new Date()) => overdueQuotasByContract({ tenantId: tenantOf(company), companyId: company._id }, now);

/**
 * What would go out once the pause is lifted, computed now and writing nothing:
 * Contracts held for wrong data are left out (`rows`, evaluateImportReview, can be passed).
 * - the quota reminders not queued yet, only if the project turned them on, the notice is on and the
 *   project has its WhatsApp number connected (as planQuotaReminders);
 * - the buyers they reach;
 * - the scheduled sends held now and those due later;
 * - the contracts that would go to para_requerimiento and the team alerts they bring (in Operix; by
 *   WhatsApp too when `whatsapp`);
 * - the contact window.
 */
export const importReviewPreview = async (company, now = new Date(), { overdue, rows } = {}) => {
  const evaluated = rows || (isUnderReview(company.importReview) ? await evaluateImportReview(company) : new Map());
  const held = new Set([...evaluated.values()].filter((r) => r.held).map((r) => r.contractId));
  const whatsapp = Boolean(companyWhatsAppAccount(company));
  const reminders = { cuota_por_vencer: 0, cuota_vencida: 0 };
  if (whatsapp && resolveReminders(company?.reminders).enabled) {
    const candidates = [...(await planCandidates(company, now)).values()]
      .filter((c) => !held.has(String(c.contract._id)))
      .filter((c) => REMINDER_NOTICES.includes(c.notice) && isNoticeEnabled(company, c.notice));
    const queued = new Set(candidates.length
      ? await ScheduledNotice.distinct('key', { companyId: company._id, key: { $in: candidates.map((c) => c.key) } })
      : []);
    for (const candidate of candidates) if (!queued.has(candidate.key)) reminders[candidate.notice] += 1;
  }

  const legal = await previewLegalTriggers(company, now, { stats: overdue, held });
  // Scheduled sends (not «Enviar ahora»): held now, and those whose time comes during the review
  const scheduled = { companyId: company._id, status: 'scheduled', sendNow: { $ne: true } };
  const [heldCampaigns, upcoming] = await Promise.all([
    Campaign.countDocuments({ ...scheduled, scheduledAt: { $lte: now } }),
    Campaign.countDocuments({ ...scheduled, scheduledAt: { $gt: now } }),
  ]);
  const policy = resolveContactPolicy(company.contactPolicy);
  return {
    reminders,
    buyers: reminders.cuota_por_vencer + reminders.cuota_vencida,
    legal: legal.count,
    team: legal.team,
    whatsapp,
    campaigns: { held: heldCampaigns, upcoming },
    window: { now: isWithinContactHours(now, policy), next: nextContactWindow(now, policy) },
  };
};
