import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import StatementDelivery from '../models/StatementDelivery.js';
import AppError from '../utils/AppError.js';
import { daysLate, payByDay } from '../utils/businessDays.js';
import { graceRules, payByRules } from './businessCalendar.service.js';
import { MORA_RANGES, mobilePhone } from './campaignAudience.service.js';
import { bogotaDay, lotLabel, quotaPendingAmount } from './statementSummary.service.js';
import { exclusionStateOf } from './clientNoticeExclusions.service.js';
import { listNoticeSwitches } from './noticeSwitches.service.js';
import { PLANNER_LOOKBACK_DAYS, resolveReminders } from './automaticNotices.service.js';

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
 * Per active contract: its open quotas read as the automatic planner reads them (planQuotaReminders):
 * the oldest overdue one (daysLate ≥ 1), whether one is overdue inside the planner's lookback, the
 * next one not overdue (shown by the other notices) and the next one due after today (the reminder's).
 */
const contractState = (quotas, now, companyId) => {
  const rules = graceRules(companyId);
  const today = bogotaDay(now);
  const lookback = new Date(now.getTime() - PLANNER_LOOKBACK_DAYS * DAY_MS);
  const byDueDate = (a, b) => new Date(a.quota.dueDate) - new Date(b.quota.dueDate);
  const open = quotas.filter((q) => !SETTLED_QUOTA_STATUSES.includes(q.status) && quotaPendingAmount(q) > 0)
    .map((q) => ({ quota: q, late: daysLate(q.dueDate, now, rules) }));
  const overdue = open.filter((item) => item.late >= 1).sort((a, b) => b.late - a.late);
  const inTime = open.filter((item) => item.late < 1 && item.quota.dueDate).sort(byDueDate);
  return {
    oldest: overdue[0] || null,
    // The planner never loads quotas due before its lookback, so they do not stop a reminder
    recentOverdue: overdue.some((item) => item.quota.dueDate && new Date(item.quota.dueDate) >= lookback),
    next: inTime[0] || null,
    upcoming: inTime.find((item) => bogotaDay(item.quota.dueDate) > today) || null,
  };
};

const quotaOf = (quota) => (quota ? {
  id: String(quota._id), number: quota.number, dueDate: quota.dueDate, amount: quotaPendingAmount(quota),
} : null);

/** The exclusion behind a row's state ('all' wins), as the table shows it, or null. */
const lastChangeOf = (client, notice) => {
  const list = client.noticeExclusions || [];
  const entry = list.find((e) => e.notice === 'all') || list.find((e) => e.notice === notice);
  if (!entry) return null;
  return {
    mode: entry.mode,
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

const manualOf = ({ kind, notice, optedOut, phone, state, sentAt }) => {
  // Event notices have no «Este envío» column
  if (kind === 'event') return { eligible: false, reason: null };
  if (optedOut) return { eligible: false, reason: 'opted_out' };
  if (!phone) return { eligible: false, reason: 'no_phone' };
  if (state === 'manual' || state === 'both' || state === 'all') return { eligible: false, reason: 'manual_excluded' };
  if (notice === 'estado_cuenta' && sentAt) return { eligible: false, reason: 'sent_today', sentAt };
  return { eligible: true, reason: null };
};

const matchesSearch = (row, client, search) => {
  if (!search) return true;
  const text = search.toLowerCase();
  return [row.name, client.idNumber, row.property].some((value) => String(value || '').toLowerCase().includes(text));
};

/**
 * Who a notice of the project goes to: one row per active contract, with the quota the notice talks
 * about, the automatic switch of the buyer and whether a manual send can reach them.
 * - cuota_por_vencer: contracts without an overdue quota inside the planner's lookback whose next quota
 *   due after today has its day to pay (payByDay) between today and today + `days`, as the planner decides it.
 * - cuota_vencida: contracts with overdue quotas in the `mora` range; the row carries the oldest one.
 * - estado_cuenta and event notices: every active contract.
 * Filters by `search` (name, document or lot), sorts by name and property, then pages in memory.
 * Throws { statusCode: 400 } for a notice the page does not list.
 */
export const listNoticeRecipients = async (company, notice, { days, mora, search, page = 1, pageSize = 50 } = {}, now = new Date()) => {
  const kind = kindOf(notice);
  if (!kind) throw new AppError('Ese aviso no se puede consultar por destinatarios.', 400);
  const range = notice === 'cuota_vencida' ? moraRangeOf(mora) : null;
  const projectSwitch = listNoticeSwitches(company).find((s) => s.notice === notice);
  const project = { enabled: projectSwitch.enabled, change: projectSwitch.change };

  const tenantId = toId(company.tenantId);
  const companyId = toId(company._id);
  const contracts = (await Contract.find({ tenantId, companyId })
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

  const today = bogotaDay(now);
  const lastDay = bogotaDay(new Date(now.getTime() + daysAheadOf(days, company) * DAY_MS));
  const selected = [];
  contracts.forEach((contract) => {
    const { oldest, recentOverdue, next, upcoming } = contractState(quotasByContract.get(String(contract._id)) || [], now, company._id);
    let quota = oldest?.quota || next?.quota || null;
    if (notice === 'cuota_por_vencer') {
      if (recentOverdue || !upcoming) return;
      const due = bogotaDay(upcoming.quota.dueDate);
      const payBy = payByDay(due, payByRules(company._id));
      if (!(payBy >= today && payBy <= lastDay)) return;
      quota = upcoming.quota;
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
      manual: manualOf({ kind, notice, optedOut, phone, state, sentAt: sentAtOf.get(String(contract._id)) }),
      lastChange: lastChangeOf(client, notice),
    };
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
