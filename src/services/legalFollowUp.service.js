import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Contract, { CONTRACT_TERMINATED, CLOSED_CONTRACT_STATUS, LEGAL_STAGES } from '../models/Contract.js';
import Client from '../models/Client.js';
import Lot from '../models/Lot.js';
import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import User from '../models/User.js';
import UserCompany from '../models/UserCompany.js';
import AppError from '../utils/AppError.js';
import { authorIdOf, realRoleOf } from '../utils/actor.js';
import { overdueCutoff, daysLate } from '../utils/businessDays.js';
import { parseBusinessDate } from '../utils/dates.js';
import { bogotaDay } from './statementSummary.service.js';
import { companyWhatsAppAccount, sendCompanyNotice, propertyName } from './whatsappTemplates.service.js';
import { roleName } from './deadlineNotice.service.js';
import { graceRules } from './businessCalendar.service.js';
import { isImportReviewPaused } from './importReview.service.js';
import { heldContracts } from './importReviewChecks.service.js';

/**
 * «Alarma: para requerimiento». A contract that falls behind the project rule (3 overdue quotas by
 * default, or optionally N days late) goes to `para_requerimiento` on the daily round, and the team
 * of the project is told once (in Operix and by WhatsApp from the project's own number). The team then
 * moves it by hand: comunicación de incumplimiento enviada (key requerimiento_enviado) → plazo vencido sin pago → terminación pendiente → «Terminar
 * contrato». Only an automatic para_requerimiento clears itself when the contract gets current; the
 * later stages never do. The buyer is never told (the requerimiento is sent by the legal team).
 */

export { LEGAL_STAGES };
export const STAGE_LABELS = {
  para_requerimiento: 'Para requerimiento',
  requerimiento_enviado: 'Comunicación de incumplimiento enviada',
  plazo_vencido: 'Plazo vencido sin pago',
  terminacion_pendiente: 'Terminación pendiente',
};
export const stageLabel = (stage) => STAGE_LABELS[stage] || '';

export const DEFAULT_LEGAL_RULE = { enabled: true, overdueQuotas: 3, overdueDays: null };

/** Auxiliar and jefe de cartera, contabilidad, the commercial roles and gerencia. */
export const DEFAULT_RECIPIENT_ROLES = [
  'auxiliar_cartera', 'jefe_cartera', 'contador', 'auxiliar_contable', 'ejecutivo_comercial', 'vendedor', 'gerente',
];
/** Roles the owner can pick: the defaults plus the administrators and the legacy seller role. */
export const RECIPIENT_ROLE_OPTIONS = [
  ...DEFAULT_RECIPIENT_ROLES, 'tenant_admin', 'company_admin', 'administrador', 'agent',
];
const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial', 'agent'];
/** Commercial roles are only told about their own sales (Contract.sellerId), even with «Todos». */
export const OWN_SALES_ONLY_ROLES = SELLER_ROLES;
export const AUTO_CLEAR_NOTE = 'Se puso al día';

const toId = (value) => new mongoose.Types.ObjectId(String(value));
const plain = (value) => (value?.toObject ? value.toObject() : value) || {};

// ---------------------------------------------------------------- settings

/** The rule in force for a project: its own values over the defaults. */
export const resolveLegalRule = (company) => {
  const own = plain(company?.legalRequirementRule);
  return {
    enabled: typeof own.enabled === 'boolean' ? own.enabled : DEFAULT_LEGAL_RULE.enabled,
    overdueQuotas: Number.isInteger(own.overdueQuotas) && own.overdueQuotas >= 1 ? own.overdueQuotas : DEFAULT_LEGAL_RULE.overdueQuotas,
    overdueDays: Number.isInteger(own.overdueDays) && own.overdueDays >= 1 ? own.overdueDays : null,
  };
};

/** Who is told: the roles (defaults when never set) and, per role, 'all' or a list of User ids. */
export const resolveRecipients = (company) => {
  const own = plain(company?.legalRequirementRecipients);
  const roles = Array.isArray(own.roles) ? own.roles.filter((r) => RECIPIENT_ROLE_OPTIONS.includes(r)) : [...DEFAULT_RECIPIENT_ROLES];
  const stored = own.perRole && typeof own.perRole === 'object' ? own.perRole : {};
  const perRole = Object.fromEntries(roles.map((role) => [role, Array.isArray(stored[role]) ? stored[role].map(String) : 'all']));
  return { roles, perRole };
};

const intOrNull = (value, { min, max, message }) => {
  if (value === null || value === '' || value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new AppError(message, 400);
  return n;
};

/**
 * Checks what the settings screen sends and returns the values to store. People picked for a role
 * must be active team members of the project with that role.
 */
export const validateLegalSettings = async ({ rule: ruleInput, recipients: recipientsInput } = {}, { company }) => {
  const changes = {};
  if (ruleInput !== undefined) {
    if (!ruleInput || typeof ruleInput !== 'object') throw new AppError('La regla no es válida', 400);
    const current = resolveLegalRule(company);
    const enabled = ruleInput.enabled === undefined ? current.enabled : ruleInput.enabled;
    if (typeof enabled !== 'boolean') throw new AppError('Indica si la alarma está activa', 400);
    const overdueQuotas = ruleInput.overdueQuotas === undefined
      ? current.overdueQuotas
      : intOrNull(ruleInput.overdueQuotas, { min: 1, max: 60, message: 'Las cuotas vencidas deben ser un número entre 1 y 60' });
    if (overdueQuotas === null) throw new AppError('Indica cuántas cuotas vencidas activan la alarma', 400);
    const overdueDays = ruleInput.overdueDays === undefined
      ? current.overdueDays
      : intOrNull(ruleInput.overdueDays, { min: 1, max: 720, message: 'Los días de mora deben ser un número entre 1 y 720' });
    changes.legalRequirementRule = { enabled, overdueQuotas, overdueDays };
  }
  if (recipientsInput !== undefined) {
    if (!recipientsInput || !Array.isArray(recipientsInput.roles)) throw new AppError('Elige los roles que reciben la alarma', 400);
    const roles = [...new Set(recipientsInput.roles.map(String))];
    const unknown = roles.filter((r) => !RECIPIENT_ROLE_OPTIONS.includes(r));
    if (unknown.length) throw new AppError(`Rol no válido: ${unknown.join(', ')}`, 400);
    const members = await projectTeam(company);
    const perRole = {};
    for (const role of roles) {
      const choice = recipientsInput.perRole?.[role];
      if (choice === undefined || choice === 'all') continue;
      if (!Array.isArray(choice) || choice.length === 0) {
        throw new AppError(`Elige al menos una persona de ${roleName(role)} o marca «Todos»`, 400);
      }
      const ids = [...new Set(choice.map(String))];
      const ofRole = new Set(members.filter((m) => m.role === role).map((m) => String(m._id)));
      if (ids.some((id) => !ofRole.has(id))) {
        throw new AppError(`Las personas elegidas para ${roleName(role)} deben ser del equipo del proyecto con ese rol`, 400);
      }
      perRole[role] = ids;
    }
    changes.legalRequirementRecipients = { roles, perRole };
  }
  return changes;
};

/**
 * Active team members of the project (owners of the inmobiliaria included), with their account.
 * Profiles without access (advisors loaded by the import) are left out: they cannot open Operix.
 */
export const projectTeam = async (company) => {
  const tenantId = company.tenantId?._id || company.tenantId;
  const users = await User.find({ tenantId, status: 'active', role: { $in: RECIPIENT_ROLE_OPTIONS } })
    .populate('accountId', 'fullName phone noAccess').lean();
  const members = new Set((await UserCompany.find({ tenantId, companyId: company._id, userId: { $in: users.map((u) => u._id) } })
    .distinct('userId')).map(String));
  return users
    .filter((u) => u.accountId && !u.accountId.noAccess)
    .filter((u) => u.role === 'tenant_admin' || members.has(String(u._id)))
    .map((u) => ({ _id: u._id, role: u.role, name: u.accountId.fullName || 'Sin nombre', phone: u.accountId.phone || '' }))
    .sort((x, y) => x.name.localeCompare(y.name, 'es'));
};

/**
 * The people told by the alarm in this project today. With a contract, the commercial roles keep
 * only the seller of that contract (whether the role is on «Todos» or the person was picked).
 */
export const alertRecipients = async (company, contract = null) => recipientsOfContract(await configuredRecipients(company), contract);

/** The team members the project's settings pick for the alarm, before narrowing them to a contract. */
export const configuredRecipients = async (company) => {
  const { roles, perRole } = resolveRecipients(company);
  if (!roles.length) return [];
  const team = await projectTeam(company);
  return team.filter((m) => roles.includes(m.role) && (perRole[m.role] === 'all' || perRole[m.role].includes(String(m._id))));
};

/** Of the configured recipients, those told about one contract: commercial roles only for their own sale. */
export const recipientsOfContract = (configured, contract = null) => {
  const sellerId = contract?.sellerId ? String(contract.sellerId) : null;
  return configured.filter((m) => !contract || !OWN_SALES_ONLY_ROLES.includes(m.role) || (sellerId && String(m._id) === sellerId));
};

// ---------------------------------------------------------------- overdue

/**
 * Overdue quotas by contract: initial and ordinary quotas past their grace day and not fully paid
 * (cancelled quotas of a terminated contract never count). Same rule as arrears.service.js.
 * Returns Map(contractId → { overdueQuotas, oldestDue, daysLate }).
 */
export const overdueQuotasByContract = async ({ tenantId, companyId, contractIds }, now = new Date()) => {
  const match = {
    tenantId: toId(tenantId),
    companyId: toId(companyId),
    status: { $nin: SETTLED_QUOTA_STATUSES },
    dueDate: { $lt: overdueCutoff(now, graceRules(companyId)) },
  };
  if (contractIds) match.contract = { $in: contractIds.map(toId) };
  const rows = await Quota.aggregate([
    { $match: match },
    { $addFields: { pending: { $subtract: [{ $ifNull: ['$value', 0] }, { $ifNull: ['$amountPaid', 0] }] } } },
    { $match: { pending: { $gt: 0 } } },
    { $group: { _id: '$contract', overdueQuotas: { $sum: 1 }, oldestDue: { $min: '$dueDate' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), {
    overdueQuotas: r.overdueQuotas, oldestDue: r.oldestDue, daysLate: daysLate(r.oldestDue, now, graceRules(companyId)),
  }]));
};

/** Whether the overdue figures of a contract meet the rule (whichever condition comes first). */
export const meetsRule = (stats, rule) => {
  if (!stats) return false;
  if (stats.overdueQuotas >= rule.overdueQuotas) return true;
  return Boolean(rule.overdueDays && stats.daysLate >= rule.overdueDays);
};

/** «3 cuotas vencidas», «1 cuota vencida con 45 días de mora». */
export const overdueText = (stats, rule) => {
  const n = stats?.overdueQuotas || 0;
  const quotas = `${n} ${n === 1 ? 'cuota vencida' : 'cuotas vencidas'}`;
  if (rule && n < rule.overdueQuotas && stats?.daysLate) return `${quotas} con ${stats.daysLate} días de mora`;
  return quotas;
};

// ---------------------------------------------------------------- alerts

export const contractPath = (contract) => `${contract.client}/contracts/${contract._id}`;

/**
 * Tells the recipients that the contract went to para_requerimiento: an in-app alert (Pendientes)
 * and the `operix_alerta_requerimiento` template from the project's own number. Never Operix's
 * number, never the buyer. Each channel's result is returned; nothing throws.
 */
export const sendLegalRequirementAlert = async ({ company, contract, stats, rule }) => {
  const recipients = await alertRecipients(company, contract);
  const alerts = [];
  let values = null;
  try {
    const [client, lot] = await Promise.all([
      Client.findOne({ _id: contract.client, tenantId: contract.tenantId }).select('name').lean(),
      Lot.findOne({ _id: contract.lot, tenantId: contract.tenantId }).select('lotNumber manzana propertyType').lean(),
    ]);
    values = {
      clientName: client?.name || 'el comprador',
      property: propertyName(lot, company.propertyType),
      overdue: overdueText(stats, rule),
      path: contractPath(contract),
    };
  } catch (error) {
    console.error('[LEGAL ALERT] contract data not loaded:', error.message);
  }
  const hasNumber = Boolean(companyWhatsAppAccount(company));
  for (const person of recipients) {
    const alert = { userId: person._id, name: person.name, role: person.role, whatsapp: 'missing' };
    if (person.phone && hasNumber && values) {
      try {
        const sent = await sendCompanyNotice({ company, to: person.phone, notice: 'alerta_requerimiento', values: { ...values, name: person.name } });
        alert.whatsapp = sent?.provider === 'disabled' ? 'disabled' : sent?.success ? 'sent' : 'failed';
        if (!sent?.success && sent?.error) alert.error = String(sent.error).slice(0, 300);
      } catch (error) {
        alert.whatsapp = 'failed';
        alert.error = String(error.message).slice(0, 300);
      }
    }
    alerts.push(alert);
  }
  return alerts;
};

// ---------------------------------------------------------------- evaluation

// TERMINADO and the closed statuses of older imports (CLOSED_CONTRACT_STATUS covers both)
const inForce = { status: { $not: CLOSED_CONTRACT_STATUS } };
const noStage = { $or: [{ 'legalFollowUp.stage': null }, { 'legalFollowUp.stage': { $exists: false } }] };

/**
 * Evaluates the contracts of one project (or only `contractIds`). Returns
 * { evaluated, triggered, cleared, released, alerts, paused }.
 * - Paused for the review after an import: only clears and releases (nothing is triggered).
 * - Meets the rule, no stage, not held: para_requerimiento (auto) and one alert. The update is
 *   conditional, so two rounds at once never alert twice.
 * - Auto para_requerimiento below the rule: cleared, with «Se puso al día» in the history.
 * - Held after a manual clear and now below the rule: the hold is released.
 */
export const evaluateLegalFollowUp = async ({ company, contractIds, now = new Date() }) => {
  // Paused while imported data is reviewed: contracts still get cleared and released, but none moves
  // to para_requerimiento and nobody is alerted
  const paused = await isImportReviewPaused(company);
  const result = { evaluated: 0, triggered: 0, cleared: 0, released: 0, alerts: [], paused };
  const rule = resolveLegalRule(company);
  const tenantId = company.tenantId?._id || company.tenantId;
  const scope = { tenantId, companyId: company._id, ...inForce };
  if (contractIds) scope._id = { $in: contractIds.map(toId) };

  const stats = await overdueQuotasByContract({ tenantId, companyId: company._id, contractIds }, now);

  // Contracts that may change: the overdue ones, and those with an automatic stage or a hold
  const overdueIds = [...stats.keys()].map(toId);
  const contracts = await Contract.find({
    ...scope,
    $or: [
      { _id: { $in: overdueIds } },
      { 'legalFollowUp.stage': 'para_requerimiento', 'legalFollowUp.triggeredBy': 'auto' },
      { 'legalFollowUp.holdUntilCurrent': true },
    ],
  }).select('tenantId companyId client lot legalFollowUp').lean();
  result.evaluated = contracts.length;
  // Contracts whose imported data is still wrong never move on their own
  const wrongData = !paused && rule.enabled && contracts.length
    ? await heldContracts(company._id, contractIds ? { contractIds: contracts.map((c) => c._id) } : {})
    : new Map();

  for (const contract of contracts) {
    const figures = stats.get(String(contract._id));
    const behind = meetsRule(figures, rule);
    const follow = contract.legalFollowUp || {};

    if (!behind && follow.holdUntilCurrent) {
      await Contract.updateOne({ _id: contract._id, 'legalFollowUp.holdUntilCurrent': true }, { $unset: { 'legalFollowUp.holdUntilCurrent': 1 } });
      result.released += 1;
    }

    if (!behind && follow.stage === 'para_requerimiento' && follow.triggeredBy === 'auto') {
      const cleared = await Contract.updateOne(
        { _id: contract._id, 'legalFollowUp.stage': 'para_requerimiento', 'legalFollowUp.triggeredBy': 'auto' },
        {
          $set: { 'legalFollowUp.stage': null, 'legalFollowUp.since': now, 'legalFollowUp.triggeredBy': null },
          $push: { 'legalFollowUp.history': { stage: null, from: 'para_requerimiento', at: now, auto: true, note: AUTO_CLEAR_NOTE, overdueQuotas: figures?.overdueQuotas || 0 } },
        },
      );
      if (cleared.modifiedCount) result.cleared += 1;
      continue;
    }

    if (paused || !behind || !rule.enabled || follow.stage || follow.holdUntilCurrent || wrongData.has(String(contract._id))) continue;

    const claimed = await Contract.findOneAndUpdate(
      { _id: contract._id, ...noStage, 'legalFollowUp.holdUntilCurrent': { $ne: true }, ...inForce },
      {
        $set: {
          'legalFollowUp.stage': 'para_requerimiento',
          'legalFollowUp.since': now,
          'legalFollowUp.triggeredBy': 'auto',
          'legalFollowUp.overdueQuotasAtTrigger': figures.overdueQuotas,
        },
        $push: { 'legalFollowUp.history': { stage: 'para_requerimiento', from: null, at: now, auto: true, overdueQuotas: figures.overdueQuotas, note: `Cumple la regla: ${overdueText(figures, rule)}` } },
      },
      { new: true },
    ).lean();
    if (!claimed) continue;
    result.triggered += 1;
    const alerts = await sendLegalRequirementAlert({ company, contract: claimed, stats: figures, rule });
    await Contract.updateOne({ _id: claimed._id }, { $set: { 'legalFollowUp.alertedAt': new Date(), 'legalFollowUp.alerts': alerts } });
    result.alerts.push({ contractId: claimed._id, recipients: alerts });
  }
  return result;
};

/**
 * What the round would do today, writing nothing and ignoring the pause (the review after an import
 * previews with it): `count`, the contracts in force that meet the rule with no stage and no hold, and
 * `team`, the alerts they bring, each contract told to its own recipients as sendLegalRequirementAlert
 * does. `held` (a Set of contract ids) leaves out the ones with wrong imported data. `stats` (overdueQuotasByContract of the whole project) can be passed to avoid computing it again.
 */
export const previewLegalTriggers = async (company, now = new Date(), { stats, held = new Set() } = {}) => {
  const none = { count: 0, team: 0 };
  const rule = resolveLegalRule(company);
  if (!rule.enabled) return none;
  const tenantId = company.tenantId?._id || company.tenantId;
  const figures = stats || await overdueQuotasByContract({ tenantId, companyId: company._id }, now);
  const behind = [...figures.entries()].filter(([id, row]) => meetsRule(row, rule) && !held.has(String(id))).map(([id]) => toId(id));
  if (!behind.length) return none;
  const contracts = await Contract.find({
    _id: { $in: behind }, tenantId, companyId: company._id, ...inForce, ...noStage, 'legalFollowUp.holdUntilCurrent': { $ne: true },
  }).select('sellerId').lean();
  if (!contracts.length) return none;
  let team = contracts.length;
  try {
    const configured = await configuredRecipients(company);
    team = contracts.reduce((sum, contract) => sum + recipientsOfContract(configured, contract).length, 0);
  } catch (error) {
    console.error('[LEGAL FOLLOW-UP] alert recipients could not be counted:', error.message);
  }
  return { count: contracts.length, team };
};

/** «Evaluar ahora» (and imported projects): every contract of the project, today. */
export const evaluateProject = async ({ tenantId, companyId, now = new Date() }) => {
  const company = await Company.findOne({ _id: companyId, tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return evaluateLegalFollowUp({ company, now });
};

/**
 * One contract after its quotas changed (a payment approved, registered, edited or rejected).
 * Never throws: the payment is already saved.
 */
export const evaluateContractLegalFollowUp = async ({ contractId, tenantId, companyId, now = new Date() }) => {
  try {
    if (!contractId) return null;
    const company = await Company.findOne({ _id: companyId, tenantId });
    if (!company) return null;
    return await evaluateLegalFollowUp({ company, contractIds: [contractId], now });
  } catch (error) {
    console.error('[LEGAL FOLLOW-UP] contract not evaluated:', error.message);
    return null;
  }
};

// ---------------------------------------------------------------- daily round

const ROUND_FROM_HOUR = 7;
const ROUND_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The daily round: from 7:00 in Bogotá, each active project once per day (claimed on the project,
 * so several API processes never run it twice). `force` (tests) skips the hour and the claim.
 */
export const runLegalRequirementRound = async (now = new Date(), { force = false } = {}) => {
  const totals = { projects: 0, triggered: 0, cleared: 0 };
  if (!force) {
    const hour = Number(new Date(now).toLocaleString('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hour12: false }));
    if (hour < ROUND_FROM_HOUR) return totals;
  }
  const today = bogotaDay(now);
  const companies = await Company.find({ status: { $ne: 'inactive' } }).select('_id');
  for (const { _id } of companies) {
    const company = force
      ? await Company.findById(_id)
      : await Company.findOneAndUpdate({ _id, legalRequirementRunDay: { $ne: today } }, { $set: { legalRequirementRunDay: today } }, { new: true });
    if (!company) continue;
    try {
      const result = await evaluateLegalFollowUp({ company, now });
      // Refund deadlines of terminated contracts (contract clauses) go with the same daily round
      const { runRefundAlertRound } = await import('./contractRefund.service.js');
      const refunds = await runRefundAlertRound({ company, now });
      totals.refundAlerts = (totals.refundAlerts || 0) + refunds.upcoming + refunds.overdue;
      totals.projects += 1;
      totals.triggered += result.triggered;
      totals.cleared += result.cleared;
    } catch (error) {
      console.error(`[LEGAL FOLLOW-UP] project ${_id} not evaluated:`, error.message);
    }
  }
  return totals;
};

let timer = null;
/** Starts the daily round (checked every hour). Never in tests. */
export const startLegalRequirementWorker = () => {
  if (process.env.NODE_ENV === 'test' || timer) return null;
  const tick = () => runLegalRequirementRound().catch((error) => console.error('[LEGAL FOLLOW-UP] round failed:', error.message));
  tick();
  timer = setInterval(tick, ROUND_INTERVAL_MS);
  timer.unref?.();
  return timer;
};

// ---------------------------------------------------------------- manual changes

/**
 * The team moves the stage by hand (CONTRATOS_LEGAL): any stage, with its date, a note and an
 * optional document (the requerimiento letter), or clears it (`stage: null`, note required). A
 * clear while the contract is still behind holds the round until it gets current, so the alarm does
 * not come back the next morning.
 */
export const setLegalStage = async ({ contractId, tenantId, companyId, body = {}, file, req, now = new Date() }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  if (contract.status === CONTRACT_TERMINATED || CLOSED_CONTRACT_STATUS.test(contract.status || '')) {
    throw new AppError('Este contrato está terminado: ya no tiene seguimiento jurídico', 409);
  }
  const raw = body.stage;
  const stage = raw === null || raw === '' || raw === 'null' || raw === undefined ? null : String(raw);
  if (stage !== null && !LEGAL_STAGES.includes(stage)) throw new AppError('Etapa no válida', 400);
  const current = contract.legalFollowUp?.stage || null;
  if (stage === current) throw new AppError(stage ? `El contrato ya está en «${stageLabel(stage)}»` : 'El contrato no tiene etapa jurídica', 400);
  const note = String(body.note || '').trim();
  if (stage === null && !note) throw new AppError('Escribe por qué quitas la etapa', 400);
  if (note.length > 1000) throw new AppError('La nota no puede pasar de 1000 caracteres', 400);

  const at = parseBusinessDate(body.date, now);
  if (body.date && Number.isNaN(new Date(at).getTime())) throw new AppError('Fecha no válida', 400);
  if (bogotaDay(at) > bogotaDay(now)) throw new AppError('La fecha no puede ser futura', 400);

  let documentUrl;
  if (file) {
    const { uploadToR2 } = await import('../utils/storage.js');
    documentUrl = await uploadToR2(file, 'contracts');
  }

  const stats = (await overdueQuotasByContract({ tenantId, companyId, contractIds: [contract._id] }, now)).get(String(contract._id));
  const company = await Company.findOne({ _id: companyId, tenantId }).select('legalRequirementRule');
  const stillBehind = meetsRule(stats, resolveLegalRule(company));

  const entry = {
    stage, from: current, at, auto: false,
    by: authorIdOf(req?.user), byName: req?.user?.fullName, byRole: realRoleOf(req?.user),
    ...(note ? { note } : {}), ...(documentUrl ? { documentUrl } : {}),
    overdueQuotas: stats?.overdueQuotas || 0,
    recordedAt: now,
  };
  const set = { 'legalFollowUp.stage': stage, 'legalFollowUp.since': at };
  const unset = {};
  if (stage === null) {
    set['legalFollowUp.triggeredBy'] = null;
    if (stillBehind) set['legalFollowUp.holdUntilCurrent'] = true;
  } else {
    unset['legalFollowUp.holdUntilCurrent'] = 1;
    // Setting a stage on a clean contract is a manual trigger; moving forward keeps how it started
    if (!current) {
      set['legalFollowUp.triggeredBy'] = 'manual';
      set['legalFollowUp.overdueQuotasAtTrigger'] = stats?.overdueQuotas || 0;
    }
  }
  // Conditional on the stage read: two people moving it at once never skip a step silently
  const updated = await Contract.findOneAndUpdate(
    { _id: contract._id, tenantId, companyId, ...(current ? { 'legalFollowUp.stage': current } : noStage) },
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}), $push: { 'legalFollowUp.history': entry } },
    { new: true },
  );
  if (!updated) throw new AppError('Alguien más cambió la etapa de este contrato. Recarga y vuelve a intentarlo.', 409);
  return { contract: updated, entry, from: current, stillBehind };
};

// ---------------------------------------------------------------- reading

/** Contracts in force of the project by stage: { para_requerimiento: n, …, total }. Sellers: their own. */
export const legalStageCounts = async ({ tenantId, companyId, user }) => {
  const match = { tenantId: toId(tenantId), companyId: toId(companyId), 'legalFollowUp.stage': { $in: LEGAL_STAGES }, ...inForce };
  if (user && SELLER_ROLES.includes(user.role)) match.sellerId = toId(user.userId);
  const rows = await Contract.aggregate([{ $match: match }, { $group: { _id: '$legalFollowUp.stage', count: { $sum: 1 } } }]);
  const counts = Object.fromEntries(LEGAL_STAGES.map((s) => [s, 0]));
  rows.forEach((r) => { counts[r._id] = r.count; });
  return { ...counts, total: rows.reduce((sum, r) => sum + r.count, 0) };
};

/**
 * Contracts in legal follow-up (one stage or all), newest stage first, with the buyer, the lot and
 * today's overdue quotas. Sellers only see their own sales.
 */
export const listLegalFollowUp = async ({ tenantId, companyId, user, query = {}, now = new Date() }) => {
  const filter = { tenantId, companyId, ...inForce };
  filter['legalFollowUp.stage'] = LEGAL_STAGES.includes(query.stage) ? query.stage : { $in: LEGAL_STAGES };
  if (user && SELLER_ROLES.includes(user.role)) filter.sellerId = user.userId;
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 50));
  const [total, contracts] = await Promise.all([
    Contract.countDocuments(filter),
    Contract.find(filter).sort({ 'legalFollowUp.since': -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
      .select('client lot sellerId totalValue status legalFollowUp juridicalRequirement')
      .populate('client', 'name documentType idNumber')
      .populate('lot', 'lotNumber manzana stage tower floor propertyType')
      .lean(),
  ]);
  const stats = await overdueQuotasByContract({ tenantId, companyId, contractIds: contracts.map((c) => c._id) }, now);
  const rows = contracts.map((c) => {
    const figures = stats.get(String(c._id));
    // The list carries the stage, not who was told nor the whole history (the contract detail has them)
    const follow = { ...(c.legalFollowUp || {}) };
    const alerts = follow.alerts;
    delete follow.alerts;
    delete follow.history;
    return {
      _id: c._id,
      client: c.client,
      lot: c.lot,
      totalValue: c.totalValue,
      juridicalRequirement: c.juridicalRequirement || '',
      legalFollowUp: { ...follow, stageLabel: stageLabel(follow.stage), alertsSent: (alerts || []).length },
      overdueQuotas: figures?.overdueQuotas || 0,
      daysLate: figures?.daysLate || 0,
    };
  });
  return { data: rows, pagination: { total, page, limit, pages: Math.ceil(total / limit) } };
};

/** In-app alerts for me not opened yet (Pendientes): how many and the oldest. */
export const unseenLegalAlerts = async ({ tenantId, companyId, userId }) => {
  if (!userId) return { count: 0, oldest: null };
  const me = toId(userId);
  const rows = await Contract.find({
    tenantId, companyId, ...inForce,
    'legalFollowUp.stage': { $in: LEGAL_STAGES },
    'legalFollowUp.alerts': { $elemMatch: { userId: me, seenAt: { $exists: false } } },
  }).select('legalFollowUp.alertedAt').lean();
  const oldest = rows.reduce((min, r) => (!min || r.legalFollowUp.alertedAt < min ? r.legalFollowUp.alertedAt : min), null);
  return { count: rows.length, oldest };
};

/** Opening the list marks my alerts of the project as seen. */
export const markLegalAlertsSeen = async ({ tenantId, companyId, userId }) => {
  const me = toId(userId);
  const result = await Contract.updateMany(
    { tenantId, companyId, 'legalFollowUp.alerts': { $elemMatch: { userId: me, seenAt: { $exists: false } } } },
    { $set: { 'legalFollowUp.alerts.$[alert].seenAt': new Date() } },
    { arrayFilters: [{ 'alert.userId': me, 'alert.seenAt': { $exists: false } }] },
  );
  return result.modifiedCount;
};

/** Settings answer: the rule, the recipients, the defaults, the roles that can be picked and the team. */
export const legalSettingsAnswer = async (company) => {
  const team = await projectTeam(company);
  return {
    rule: resolveLegalRule(company),
    recipients: resolveRecipients(company),
    defaults: { rule: DEFAULT_LEGAL_RULE, roles: DEFAULT_RECIPIENT_ROLES },
    roleOptions: RECIPIENT_ROLE_OPTIONS.map((role) => ({ role, label: roleName(role) })),
    team: team.map(({ phone, ...m }) => ({ ...m, whatsapp: Boolean(phone) })),
    projectWhatsapp: Boolean(companyWhatsAppAccount(company)),
  };
};
