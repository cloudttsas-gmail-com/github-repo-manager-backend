import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Commission from '../models/Commission.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import Conversation from '../models/Conversation.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import { hasPermission, PERMISSIONS } from '../config/permissions.js';
import { overdueCutoff } from '../utils/businessDays.js';
import { openPromises, SELLER_ROLES, sellerClientIds } from './collectionActions.service.js';
import { unseenDeadlineChanges } from './paymentPlan.service.js';
import { unseenLegalAlerts } from './legalFollowUp.service.js';
import { unseenRefundAlerts } from './contractRefund.service.js';
import { graceRules } from './businessCalendar.service.js';
import { projectBalances, incompletePlans } from './collections.service.js';
import { reviewPending } from './importReviewRows.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const RESERVATION_WARNING_DAYS = 3;
const toId = (value) => new mongoose.Types.ObjectId(String(value));

/** Contracts with at least one quota past due and unpaid (same rule as the statement) */
const overdueContracts = async ({ tenantId, companyId, clientIds }, now) => {
  const match = {
    tenantId: toId(tenantId),
    companyId: toId(companyId),
    status: { $nin: SETTLED_QUOTA_STATUSES },
    dueDate: { $lt: overdueCutoff(now, graceRules(companyId)) },
  };
  // A seller's clients count with all their contracts, as the clients list shows them
  if (clientIds) match.contract = { $in: (await Contract.find({ tenantId, companyId, client: { $in: clientIds } }).distinct('_id')).map(toId) };
  const [row] = await Quota.aggregate([
    { $match: match },
    { $addFields: { pending: { $subtract: [{ $ifNull: ['$value', 0] }, { $ifNull: ['$amountPaid', 0] }] } } },
    { $match: { pending: { $gt: 0 } } },
    { $group: { _id: null, amount: { $sum: '$pending' }, contracts: { $addToSet: '$contract' }, oldest: { $min: '$dueDate' } } },
  ]);
  // Counted by client, like Cartera › En mora (a client with two late contracts is one row there)
  const clients = row?.contracts?.length ? await Contract.distinct('client', { _id: { $in: row.contracts } }) : [];
  return { count: clients.length, amount: row?.amount || 0, oldest: row?.oldest || null };
};

/** Contracts that never got their payment plan (cancelled ones aside) */
export const contractsWithoutPlan = async ({ tenantId, companyId }) => Contract.aggregate([
  { $match: { tenantId: toId(tenantId), companyId: toId(companyId), status: { $not: CLOSED_CONTRACT_STATUS } } },
  { $lookup: { from: 'quotas', localField: '_id', foreignField: 'contract', as: 'quotas', pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
  { $match: { quotas: { $size: 0 } } },
  { $project: { client: 1, createdAt: 1 } },
]);

const commissionCount = async ({ companyId, status, sellerId }) => {
  const match = { companyId: toId(companyId), 'installments.status': status };
  if (sellerId) match.sellerId = toId(sellerId);
  const [row] = await Commission.aggregate([
    { $match: match },
    { $unwind: '$installments' },
    { $match: { 'installments.status': status } },
    { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: { $ifNull: ['$installments.amount', 0] } }, oldest: { $min: '$updatedAt' } } },
  ]);
  return { count: row?.count || 0, amount: row?.amount || 0, oldest: row?.oldest || null };
};

/**
 * What waits for the person looking, by role: each item is a count (with an amount and the oldest
 * date when it helps) that the panel turns into a row with a link to the exact filter. Items the
 * role can't act on are left out; items at zero are kept, so the screen can say «al día».
 */
export const buildPendingItems = async ({ tenantId, companyId, role, userId, businessType }, now = new Date()) => {
  const can = (permission) => hasPermission(role, permission, businessType);
  const isSeller = SELLER_ROLES.includes(role);
  const items = [];
  const tasks = [];

  const sellerClients = isSeller ? await sellerClientIds({ tenantId, companyId, userId }) : null;

  if (can(PERMISSIONS.PAGOS_APPROVE) && !isSeller) {
    tasks.push((async () => {
      const filter = { tenantId: toId(tenantId), companyId: toId(companyId), status: 'PENDIENTE' };
      const [count, oldest] = await Promise.all([
        PaymentAttempt.countDocuments(filter),
        PaymentAttempt.findOne(filter).sort({ createdAt: 1 }).select('createdAt').lean(),
      ]);
      items.push({ key: 'payments_to_approve', count, oldest: oldest?.createdAt || null });
    })());
  }

  if (can(PERMISSIONS.CARTERA_FOLLOWUP)) {
    tasks.push((async () => {
      const { dueToday, broken } = await openPromises({ tenantId, companyId, clientIds: sellerClients }, now);
      // Only what is due today, or overdue, counts (an agreement in installments may owe more later)
      const sum = (list, field) => list.reduce((total, action) => total + (action[field] || 0), 0);
      items.push({ key: 'promises_due_today', count: dueToday.length, amount: sum(dueToday, 'promiseDueToday') });
      items.push({
        key: 'promises_broken',
        count: broken.length,
        amount: sum(broken, 'promiseOverdue'),
        oldest: broken.reduce((min, action) => (!min || action.promiseBrokenSince < min ? action.promiseBrokenSince : min), null),
      });
    })());
  }

  if (can(PERMISSIONS.CARTERA_FOLLOWUP) && !isSeller) {
    tasks.push((async () => {
      // Chats from before projects had their own number have no companyId and show in every project
      const filter = { tenantId: String(tenantId), status: 'active', unreadCount: { $gt: 0 }, companyId: { $in: [toId(companyId), null] } };
      const [count, oldest] = await Promise.all([
        Conversation.countDocuments(filter),
        Conversation.findOne(filter).sort({ updatedAt: 1 }).select('updatedAt').lean(),
      ]);
      items.push({ key: 'unread_chats', count, oldest: oldest?.updatedAt || null });
    })());
  }

  if (can(PERMISSIONS.CARTERA_DASHBOARD) || isSeller) {
    tasks.push((async () => {
      const result = await overdueContracts({ tenantId, companyId, clientIds: sellerClients }, now);
      items.push({ key: isSeller ? 'my_clients_in_arrears' : 'clients_in_arrears', ...result });
    })());
  }

  if (can(PERMISSIONS.CLIENTES_EDIT) && !isSeller) {
    tasks.push((async () => {
      const rows = await contractsWithoutPlan({ tenantId, companyId });
      // Counted by client, as the clients list filtered «sin plan» shows them (clients still in the project)
      const clientIds = [...new Set(rows.map((row) => String(row.client)))];
      const existing = await Client.countDocuments({ _id: { $in: clientIds.map(toId) }, tenantId, companyId });
      items.push({ key: 'contracts_without_plan', count: existing, oldest: rows.reduce((min, row) => (!min || row.createdAt < min ? row.createdAt : min), null) });
    })());
    // Plans whose quotas don't reach the contract's balance (imports and old data): the same people
    // complete them in the contract's plan; the value is what no quota covers yet
    tasks.push((async () => {
      const rows = incompletePlans(await projectBalances({ tenantId, companyId }, now), now);
      const clientIds = [...new Set(rows.map((row) => String(row.client)))];
      const existing = await Client.countDocuments({ _id: { $in: clientIds.map(toId) }, tenantId, companyId });
      items.push({
        key: 'contracts_incomplete_plan',
        count: existing,
        amount: Math.round(rows.reduce((sum, row) => sum + row.missing, 0)),
        oldest: rows.reduce((min, row) => (!min || row.createdAt < min ? row.createdAt : min), null),
      });
    })());
  }

  if (can(PERMISSIONS.LOTES_VIEW)) {
    // Apartados and separados apart, each linking to its own filter; already expired ones are released
    // the next time lots are read, so they don't count
    for (const status of ['apartado', 'separado']) {
      tasks.push((async () => {
        const filter = {
          tenantId,
          companyId,
          isDeleted: { $ne: true },
          status,
          expiresAt: { $gte: now, $lte: new Date(now.getTime() + RESERVATION_WARNING_DAYS * DAY_MS) },
        };
        if (isSeller) filter.sellerId = userId;
        const [count, oldest] = await Promise.all([
          Lot.countDocuments(filter),
          Lot.findOne(filter).sort({ expiresAt: 1 }).select('expiresAt').lean(),
        ]);
        items.push({ key: `${isSeller ? 'my_' : ''}${status === 'apartado' ? 'reservations' : 'separations'}_expiring`, count, oldest: oldest?.expiresAt || null });
      })());
    }
  }

  // Their own commissions: only for sellers (admins hold every permission but file none)
  if (can(PERMISSIONS.COMISIONES_RADICAR) && isSeller) {
    tasks.push((async () => {
      const [available, rejected] = await Promise.all([
        commissionCount({ companyId, status: 'AVAILABLE', sellerId: userId }),
        commissionCount({ companyId, status: 'REJECTED', sellerId: userId }),
      ]);
      items.push({ key: 'commissions_to_file', ...available });
      items.push({ key: 'commissions_rejected', ...rejected });
    })());
  }

  if (can(PERMISSIONS.COMISIONES_APPROVE)) {
    tasks.push(commissionCount({ companyId, status: 'FILED' }).then((result) => items.push({ key: 'commissions_to_approve', ...result })));
  }

  if (can(PERMISSIONS.COMISIONES_PAY)) {
    tasks.push(commissionCount({ companyId, status: 'APPROVED' }).then((result) => items.push({ key: 'commissions_to_pay', ...result })));
  }

  // Deadline changes recorded by someone else in my name (last 7 days, until I open them)
  if (can(PERMISSIONS.CONTRATOS_LEGAL) && userId) {
    tasks.push(unseenDeadlineChanges({ tenantId, companyId, userId })
      .then((result) => items.push({ key: 'deadline_changes_authorized', ...result })));
  }

  // «Alarma: para requerimiento»: contracts that went to requerimiento and told me, until I open the list
  if (userId) {
    tasks.push(unseenLegalAlerts({ tenantId, companyId, userId })
      .then((result) => items.push({ key: 'legal_requirement_alerts', ...result })));
    // Refunds of terminated contracts whose deadline is near or passed, until I open the list
    tasks.push(unseenRefundAlerts({ tenantId, companyId, userId })
      .then((result) => items.push({ key: 'refund_alerts', ...result })));
  }

  // Imported data still wrong: contracts that get no automatic message and rows that did not get in
  if (can(PERMISSIONS.IMPORT_MANAGE)) {
    tasks.push(reviewPending(companyId).then((result) => result.forEach((item) => items.push(item))));
  }

  await Promise.all(tasks);
  return items;
};
