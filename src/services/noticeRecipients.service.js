import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import StatementDelivery from '../models/StatementDelivery.js';
import AppError from '../utils/AppError.js';
import { daysLate } from '../utils/businessDays.js';
import { graceRules } from './businessCalendar.service.js';
import { MORA_RANGES, mobilePhone } from './campaignAudience.service.js';
import { lotLabel, quotaPendingAmount } from './statementSummary.service.js';
import { exclusionStateOf, isClientExcluded } from './clientNoticeExclusions.service.js';
import { listNoticeSwitches } from './noticeSwitches.service.js';
import { pickQuotaReminder, resolveReminders } from './automaticNotices.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 200;
const toId = (value) => new mongoose.Types.ObjectId(String(value));

/**
 * The notices of Cobranza › Destinatarios de avisos. `dated` go out on a date (the page lists who gets
 * them today and offers a manual send); `event` go out when something happens (a sale, a payment), so
 * the page only offers the automatic switch. Team notices and the access code are not listed.
 */
export const RECIPIENT_NOTICES = {
  dated: ['cuota_por_vencer', 'cuota_vencida', 'estado_cuenta'],
  event: ['bienvenida', 'validar_datos', 'plan_pagos', 'plan_actualizado', 'pago_recibido', 'pago_rechazado'],
};

/** Short names for the notice selector of the page. */
export const RECIPIENT_NOTICE_LABELS = {
  cuota_por_vencer: 'Próxima cuota',
  cuota_vencida: 'Cuota vencida',
  estado_cuenta: 'Estado de cuenta',
  bienvenida: 'Bienvenida',
  validar_datos: 'Confirmar datos',
  plan_pagos: 'Plan de pagos',
  plan_actualizado: 'Plan actualizado',
  pago_recibido: 'Recibo de pago',
  pago_rechazado: 'Pago rechazado',
};

const kindOf = (notice) => {
  if (RECIPIENT_NOTICES.dated.includes(notice)) return 'dated';
  if (RECIPIENT_NOTICES.event.includes(notice)) return 'event';
  return null;
};

/** «MORA_31_60» or «31_60» as a key of MORA_RANGES; null for every overdue contract. */
const moraRangeOf = (mora) => {
  if (!mora || mora === 'all') return null;
  const key = String(mora).startsWith('MORA_') ? String(mora) : `MORA_${mora}`;
  if (!MORA_RANGES[key]) throw new AppError('Ese rango de mora no existe.', 400);
  return MORA_RANGES[key];
};

/** Days ahead for «Próxima cuota»: 1 to 30, by default the project's reminder setting. */
const daysAheadOf = (days, company) => {
  const value = Number(days);
  if (days === undefined || days === null || days === '' || !Number.isFinite(value)) return resolveReminders(company?.reminders).daysBefore;
  return Math.min(30, Math.max(1, Math.round(value)));
};

/**
 * Per active contract: its open quotas, the oldest overdue one (daysLate ≥ 1) and the next one not
 * overdue (shown by the notices that are not about one quota).
 */
const contractState = (quotas, now, companyId) => {
  const rules = graceRules(companyId);
  const open = quotas.filter((q) => !SETTLED_QUOTA_STATUSES.includes(q.status) && quotaPendingAmount(q) > 0)
    .map((q) => ({ quota: q, late: daysLate(q.dueDate, now, rules) }));
  const overdue = open.filter((item) => item.late >= 1).sort((a, b) => b.late - a.late);
  const next = open.filter((item) => item.late < 1 && item.quota.dueDate)
    .sort((a, b) => new Date(a.quota.dueDate) - new Date(b.quota.dueDate))[0] || null;
  return { oldest: overdue[0] || null, next };
};

const quotaOf = (quota) => (quota ? {
  id: String(quota._id), number: quota.number, dueDate: quota.dueDate, amount: quotaPendingAmount(quota),
} : null);

/** The exclusion behind a row's state ('all' wins, shown as mode 'all'), as the table shows it, or null. */
const lastChangeOf = (client, notice) => {
  const list = client.noticeExclusions || [];
  const entry = list.find((e) => e.notice === 'all') || list.find((e) => e.notice === notice);
  if (!entry) return null;
  return {
    mode: entry.notice === 'all' ? 'all' : entry.mode,
    reason: entry.reason ?? null,
    by: { name: entry.by?.name, role: entry.by?.role, email: entry.by?.email },
    at: entry.at,
  };
};

const autoOf = ({ notice, projectEnabled, optedOut, state }) => {
  if (notice === 'estado_cuenta') return null;
  if (!projectEnabled) return 'project_off';
  if (optedOut) return 'opted_out';
  if (state === 'all') return 'locked_all';
  if (state === 'auto' || state === 'both') return 'off';
  return 'on';
};

/**
 * Whether the automatic send of the notice actually goes out to this buyer: the switch is on, or it is
 * locked by an exclusion from all notices whose mode leaves the automatic one alone ('manual').
 * null for statements, which have no automatic send.
 */
const autoActiveOf = (auto, client, notice) => {
  if (auto === null) return null;
  if (auto === 'on') return true;
  return auto === 'locked_all' && !isClientExcluded(client, notice, 'auto');
};

const manualOf = ({ kind, notice, optedOut, phone, client, sentAt }) => {
  // Event notices have no «Este envío» column
  if (kind === 'event') return { eligible: false, reason: null };
  if (optedOut) return { eligible: false, reason: 'opted_out' };
  if (!phone) return { eligible: false, reason: 'no_phone' };
  // As the send itself reads it: an exclusion from all notices blocks only with mode manual or both
  if (isClientExcluded(client, notice, 'manual')) return { eligible: false, reason: 'manual_excluded' };
  if (notice === 'estado_cuenta' && sentAt) return { eligible: false, reason: 'sent_today', sentAt };
  return { eligible: true, reason: null };
};

/**
 * The buyers a seller reaches on this page: the ones with at least one contract of the project the seller
 * sold (the same rule as the list, `sellerId`). Returns their ids as strings.
 */
export const sellerRecipientClientIds = async (company, sellerId) => (await Contract.find({
  tenantId: toId(company.tenantId), companyId: toId(company._id), sellerId: toId(sellerId),
}).distinct('client')).map(String);

const matchesSearch = (row, client, search) => {
  if (!search) return true;
  const text = search.toLowerCase();
  return [row.name, client.idNumber, row.property].some((value) => String(value || '').toLowerCase().includes(text));
};

/**
 * Who a notice of the project goes to: one row per active contract, with the quota the notice talks
 * about, the automatic switch of the buyer (`auto`; 'locked_all' when an exclusion from all notices,
 * changed from the buyer's page, locks it), whether the automatic send actually goes out (`autoActive`)
 * and whether a manual send can reach them.
 * - cuota_por_vencer: contracts for which the planner's own choice (pickQuotaReminder, with `days` days
 *   ahead) is a cuota_por_vencer reminder; the row carries that quota.
 * - cuota_vencida: contracts with overdue quotas in the `mora` range; the row carries the oldest one.
 * - estado_cuenta and event notices: every active contract.
 * Filters by `search` (name, document or lot), sorts by name and property, then pages in memory.
 * `contractIds` (internal, used by the manual batch send) limits the list to those contracts.
 * `sellerId` limits it to the contracts that user sold (sellers only reach their own).
 * Throws { statusCode: 400 } for a notice the page does not list.
 */
export const listNoticeRecipients = async (company, notice, {
  days, mora, search, contractIds, sellerId, page = 1, pageSize = 50,
} = {}, now = new Date()) => {
  const kind = kindOf(notice);
  if (!kind) throw new AppError('Ese aviso no se puede consultar por destinatarios.', 400);
  const range = notice === 'cuota_vencida' ? moraRangeOf(mora) : null;
  const projectSwitch = listNoticeSwitches(company).find((s) => s.notice === notice);
  const project = { enabled: projectSwitch.enabled, change: projectSwitch.change };

  const tenantId = toId(company.tenantId);
  const companyId = toId(company._id);
  const only = Array.isArray(contractIds) ? contractIds.filter((id) => /^[a-f\d]{24}$/i.test(String(id))).map(toId) : null;
  const contracts = (await Contract.find({ tenantId, companyId, ...(only ? { _id: { $in: only } } : {}), ...(sellerId ? { sellerId: toId(sellerId) } : {}) })
    .select('client lot status')
    .populate('lot', 'lotNumber manzana stage nomenclature propertyType').lean())
    .filter((c) => c.client && !CLOSED_CONTRACT_STATUS.test(c.status || ''));

  const quotas = contracts.length
    ? await Quota.find({ contract: { $in: contracts.map((c) => c._id) }, status: { $nin: SETTLED_QUOTA_STATUSES } })
      .select('contract number type value amountPaid dueDate status').lean()
    : [];
  const quotasByContract = new Map();
  quotas.forEach((q) => {
    const list = quotasByContract.get(String(q.contract));
    if (list) list.push(q); else quotasByContract.set(String(q.contract), [q]);
  });

  const daysBefore = daysAheadOf(days, company);
  const selected = [];
  contracts.forEach((contract) => {
    const contractQuotas = quotasByContract.get(String(contract._id)) || [];
    const { oldest, next } = contractState(contractQuotas, now, company._id);
    let quota = oldest?.quota || next?.quota || null;
    if (notice === 'cuota_por_vencer') {
      // Exactly the reminder the planner would pick today for this contract with `days` days ahead
      const reminder = pickQuotaReminder({ quotas: contractQuotas, companyId: company._id, daysBefore, now });
      if (reminder?.notice !== 'cuota_por_vencer') return;
      quota = reminder.quota;
    } else if (notice === 'cuota_vencida') {
      if (!oldest) return;
      if (range && (oldest.late < range[0] || oldest.late > range[1])) return;
      quota = oldest.quota;
    }
    selected.push({ contract, quota, daysOverdue: oldest ? oldest.late : null });
  });

  const clientIds = [...new Set(selected.map((item) => String(item.contract.client)))].map(toId);
  const [clients, optedOutBuyers, deliveries] = await Promise.all([
    clientIds.length ? Client.find({ _id: { $in: clientIds }, tenantId, companyId }).select('name idNumber phone contactConsent noticeExclusions').lean() : [],
    // The opt-out belongs to the number: it applies to every buyer of the project who shares it
    clientIds.length ? Client.find({ tenantId, companyId, 'contactConsent.status': 'baja', phone: { $nin: [null, ''] } }).select('phone').lean() : [],
    notice === 'estado_cuenta' && selected.length ? StatementDelivery.find({
      tenantId, companyId, channel: 'whatsapp', status: 'sent',
      contractId: { $in: selected.map((item) => item.contract._id) },
      createdAt: { $gte: new Date(now.getTime() - DAY_MS), $lte: now },
    }).select('contractId createdAt').sort({ createdAt: -1 }).lean() : [],
  ]);
  const clientOf = new Map(clients.map((c) => [String(c._id), c]));
  const optedOutPhones = new Set(optedOutBuyers.map((c) => mobilePhone(c.phone)).filter(Boolean));
  const sentAtOf = new Map();
  deliveries.forEach((d) => { if (!sentAtOf.has(String(d.contractId))) sentAtOf.set(String(d.contractId), d.createdAt); });

  const text = String(search || '').trim();
  const rows = [];
  selected.forEach(({ contract, quota, daysOverdue }) => {
    const client = clientOf.get(String(contract.client));
    if (!client) return;
    const phone = mobilePhone(client.phone);
    const optedOut = client.contactConsent?.status === 'baja' || Boolean(phone && optedOutPhones.has(phone));
    const state = exclusionStateOf(client, notice);
    const row = {
      clientId: String(client._id),
      contractId: String(contract._id),
      name: client.name,
      phone,
      property: contract.lot ? lotLabel(contract.lot) : '',
      quota: quotaOf(quota),
      daysOverdue,
      auto: autoOf({ notice, projectEnabled: project.enabled, optedOut, state }),
      manual: manualOf({ kind, notice, optedOut, phone, client, sentAt: sentAtOf.get(String(contract._id)) }),
      lastChange: lastChangeOf(client, notice),
    };
    row.autoActive = autoActiveOf(row.auto, client, notice);
    if (matchesSearch(row, client, text)) rows.push({ row, optedOut });
  });
  rows.sort((a, b) => String(a.row.name || '').localeCompare(String(b.row.name || ''), 'es', { sensitivity: 'base' })
    || a.row.property.localeCompare(b.row.property, 'es', { numeric: true }));

  const distinct = (list) => new Set(list.map((item) => item.row.clientId)).size;
  const summary = {
    buyers: distinct(rows),
    contracts: rows.length,
    autoOff: distinct(rows.filter((item) => item.row.auto === 'off')),
    optedOut: distinct(rows.filter((item) => item.optedOut)),
  };

  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(pageSize)) || 50));
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
  return {
    notice,
    label: RECIPIENT_NOTICE_LABELS[notice],
    kind,
    project,
    rows: rows.slice((current - 1) * size, current * size).map((item) => item.row),
    summary,
    page: current,
    pages,
  };
};
