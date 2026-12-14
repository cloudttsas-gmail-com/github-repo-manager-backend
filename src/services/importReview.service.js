import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Campaign from '../models/Campaign.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import { planCandidates, resolveReminders } from './automaticNotices.service.js';
import { overdueQuotasByContract, previewLegalTriggers } from './legalFollowUp.service.js';
import { isNoticeEnabled } from './noticeSwitches.service.js';
import { isWithinContactHours, nextContactWindow, resolveContactPolicy } from './contactPolicy.service.js';
import { mobilePhone } from './campaignAudience.service.js';
import { companyWhatsAppAccount, money } from './whatsappTemplates.service.js';

/**
 * A project's automatic WhatsApp messages stay paused while the data imported into it is reviewed.
 * The pause lives on the project (`importReview`); no field means no pause. It never stops what a
 * person sends by hand, nor the access code.
 */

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
 * Pauses the project. A project already paused keeps the date and the author of its first pause.
 * A project that does not exist is not paused: { paused: false, already: false }.
 */
export const pauseForImport = async (companyId, { actor, file } = {}) => {
  const result = await Company.updateOne(
    { _id: companyId, 'importReview.pausedAt': { $exists: false } },
    { $set: { importReview: { pausedAt: new Date(), by: actor, file } } },
  );
  if (result.matchedCount === 0 && !(await Company.exists({ _id: companyId }))) return { paused: false, already: false };
  return { paused: true, already: result.modifiedCount === 0 };
};

/**
 * Lifts the pause atomically. `resumed` is false when it was not paused any more; `review` is what was
 * lifted. The day of the legal round is given back too: the round may have claimed it while paused,
 * and the contracts behind must move to para_requerimiento the same day, not the next one.
 */
export const resumeImportReview = async (companyId) => {
  const before = await Company.findOneAndUpdate(
    { _id: companyId, 'importReview.pausedAt': { $exists: true } },
    { $unset: { importReview: 1, legalRequirementRunDay: 1 } },
    { new: false, projection: { importReview: 1 } },
  ).lean();
  // The held sends go out on the next round of the queue
  if (before) await Campaign.updateMany({ companyId, status: 'scheduled', notice: CAMPAIGN_HELD_NOTICE }, { $set: { notice: null } });
  return { resumed: Boolean(before), review: before?.importReview || null };
};

// ---------------------------------------------------------------- review screen

const REMINDER_NOTICES = ['cuota_por_vencer', 'cuota_vencida'];
// Each list of the review shows at most this many items; `count` keeps the whole number
const MAX_ITEMS = 50;
const inForce = { status: { $not: CLOSED_CONTRACT_STATUS } };
const tenantOf = (company) => company.tenantId?._id || company.tenantId;
const lotLabel = (lot) => [lot?.manzana && `Mz ${lot.manzana}`, lot?.lotNumber && `Lote ${lot.lotNumber}`].filter(Boolean).join(' - ');

/** Overdue quotas of every contract of the project, computed once and shared by the preview and the checks. */
export const importReviewOverdue = (company, now = new Date()) => overdueQuotasByContract({ tenantId: tenantOf(company), companyId: company._id }, now);

/**
 * What would go out once the pause is lifted, computed now and writing nothing:
 * - the quota reminders not queued yet, only if the project turned them on, the notice is on and the
 *   project has its WhatsApp number connected (as planQuotaReminders);
 * - the buyers they reach;
 * - the scheduled sends held now and those due later;
 * - the contracts that would go to para_requerimiento and the team alerts they bring (in Operix; by
 *   WhatsApp too when `whatsapp`);
 * - the contact window.
 */
export const importReviewPreview = async (company, now = new Date(), { overdue } = {}) => {
  const whatsapp = Boolean(companyWhatsAppAccount(company));
  const reminders = { cuota_por_vencer: 0, cuota_vencida: 0 };
  if (whatsapp && resolveReminders(company?.reminders).enabled) {
    const candidates = [...(await planCandidates(company, now)).values()]
      .filter((c) => REMINDER_NOTICES.includes(c.notice) && isNoticeEnabled(company, c.notice));
    const queued = new Set(candidates.length
      ? await ScheduledNotice.distinct('key', { companyId: company._id, key: { $in: candidates.map((c) => c.key) } })
      : []);
    for (const candidate of candidates) if (!queued.has(candidate.key)) reminders[candidate.notice] += 1;
  }

  const legal = await previewLegalTriggers(company, now, { stats: overdue });
  // Scheduled sends (not «Enviar ahora»): held now, and those whose time comes during the review
  const scheduled = { companyId: company._id, status: 'scheduled', sendNow: { $ne: true } };
  const [held, upcoming] = await Promise.all([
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
    campaigns: { held, upcoming },
    window: { now: isWithinContactHours(now, policy), next: nextContactWindow(now, policy) },
  };
};

/**
 * Data worth a look before the messages go out, over the contracts in force of the project:
 * buyers without a valid mobile, contracts far behind, quotas worth zero and contracts whose quotas
 * do not add up to their value. Each check: { key, label, count, items: [{ clientId, contractId, name, lot, detail }] },
 * with at most MAX_ITEMS items.
 */
export const importReviewChecks = async (company, now = new Date(), { overdue } = {}) => {
  const tenantId = tenantOf(company);
  const contracts = await Contract.find({ tenantId, companyId: company._id, ...inForce })
    .select('client lot totalValue')
    .populate('client', 'name phone')
    .populate('lot', 'manzana lotNumber')
    .lean();
  const item = (contract, detail) => ({
    clientId: contract.client?._id ? String(contract.client._id) : null,
    contractId: String(contract._id),
    name: contract.client?.name || '',
    lot: lotLabel(contract.lot),
    detail,
  });

  // One entry per buyer, with all their lots
  const noPhone = new Map();
  for (const contract of contracts) {
    if (!contract.client || mobilePhone(contract.client.phone)) continue;
    const id = String(contract.client._id);
    const known = noPhone.get(id);
    if (known) known.lot = [known.lot, lotLabel(contract.lot)].filter(Boolean).join(', ');
    else noPhone.set(id, item(contract, contract.client.phone ? `Número «${contract.client.phone}»` : 'Sin número'));
  }

  const ids = contracts.map((c) => c._id);
  const stats = overdue || (ids.length ? await importReviewOverdue(company, now) : new Map());
  const heavy = contracts
    .filter((c) => (stats.get(String(c._id))?.overdueQuotas || 0) > 12)
    .map((c) => item(c, `${stats.get(String(c._id)).overdueQuotas} cuotas vencidas`));

  // Only the three fields needed, no sort: the zero quotas are put in order below
  const sums = ids.length ? await Quota.aggregate([
    { $match: { tenantId: new mongoose.Types.ObjectId(String(tenantId)), companyId: company._id, contract: { $in: ids }, status: { $ne: QUOTA_CANCELLED } } },
    { $project: { contract: 1, number: 1, value: { $ifNull: ['$value', 0] } } },
    {
      $group: {
        _id: '$contract',
        total: { $sum: '$value' },
        zero: { $push: { $cond: [{ $lte: ['$value', 0] }, '$number', '$$REMOVE'] } },
      },
    },
  ]) : [];
  const sumOf = new Map(sums.map((row) => [String(row._id), row]));
  const zero = [];
  const mismatch = [];
  for (const contract of contracts) {
    const row = sumOf.get(String(contract._id));
    if (!row) continue;
    for (const number of [...row.zero].sort((a, b) => a - b)) zero.push(item(contract, `Cuota ${number}`));
    if (Math.abs(row.total - (contract.totalValue || 0)) > 1) {
      mismatch.push(item(contract, `Cuotas ${money(row.total)} · contrato ${money(contract.totalValue)}`));
    }
  }

  const check = (key, label, items) => ({ key, label, count: items.length, items: items.slice(0, MAX_ITEMS) });
  return [
    check('no_phone', 'Compradores sin celular válido', [...noPhone.values()]),
    check('heavy_arrears', 'Contratos con más de 12 cuotas vencidas', heavy),
    check('zero_quota', 'Cuotas con valor cero', zero),
    check('sum_mismatch', 'Contratos cuyas cuotas no suman el valor del contrato', mismatch),
  ];
};
