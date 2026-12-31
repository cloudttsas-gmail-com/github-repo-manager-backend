import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Contract, { CONTRACT_TERMINATED, REFUND_STATUSES } from '../models/Contract.js';
import Client from '../models/Client.js';
import AppError from '../utils/AppError.js';
import { authorIdOf, realRoleOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { parseBusinessDate } from '../utils/dates.js';
import { escapeRegex } from '../utils/regex.js';
import { bogotaDay, lotLabel } from './statementSummary.service.js';
import { resolveContractClauses } from './contractClauses.service.js';
import { documentTypeOf } from '../utils/identityDocument.js';

/**
 * Refund to the buyer after a termination (contract clause, Marbella 12ª parágrafo 1): the amount to
 * return, a deadline counted from the «Comunicación de incumplimiento enviada» stage (or the
 * termination date) plus the project's term, the payments the team records (date, amount, method,
 * support), the balance and its state. No interest. The team is told in Operix N days before the
 * deadline and when it passes (same recipients as the legal requirement alarm).
 */

export const REFUND_STATUS_LABELS = {
  pendiente: 'Pendiente',
  parcial: 'Parcial',
  devuelto: 'Devuelto',
  vencido: 'Vencido',
};
export const REFUND_METHODS = ['transferencia', 'consignacion', 'cheque', 'efectivo', 'otro'];
export const REFUND_METHOD_LABELS = {
  transferencia: 'Transferencia', consignacion: 'Consignación', cheque: 'Cheque', efectivo: 'Efectivo', otro: 'Otro',
};

const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial', 'agent'];
const toId = (value) => new mongoose.Types.ObjectId(String(value));
const plain = (value) => (value?.toObject ? value.toObject() : value) || {};

/** YYYY-MM-DD plus `months` (the day is kept, or the last day of a shorter month), at noon in Bogotá. */
export const addMonths = (date, months) => {
  const [y, m, d] = bogotaDay(date).split('-').map(Number);
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return parseBusinessDate(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
};

/** Date of the last «Comunicación de incumplimiento enviada» (key requerimiento_enviado) of the contract. */
export const communicationDate = (contract) => {
  const history = plain(contract?.legalFollowUp).history || [];
  const sent = history.filter((h) => h.stage === 'requerimiento_enviado' && h.at);
  return sent.length ? sent[sent.length - 1].at : null;
};

/**
 * The refund to track when a contract ends with something to return. The term is the project's at
 * that moment; without a term there is no deadline (nor alerts).
 */
export const buildRefund = ({ amount, terminationDate, contract, clauses }) => {
  if (!(Number(amount) > 0)) return undefined;
  const sentAt = communicationDate(contract);
  const startFrom = sentAt ? 'communication' : 'termination';
  const startDate = sentAt || terminationDate;
  const termMonths = clauses.refundTermMonths || null;
  return {
    amount: Number(amount),
    startFrom,
    startDate,
    ...(termMonths ? { termMonths, deadline: addMonths(startDate, termMonths) } : {}),
    paidAmount: 0,
  };
};

/** pendiente | parcial | devuelto | vencido (a balance past its deadline). */
export const refundStatus = (refund, now = new Date()) => {
  const r = plain(refund);
  const amount = r.amount || 0;
  const paid = r.paidAmount || 0;
  if (amount - paid < 0.5) return 'devuelto';
  if (r.deadline && bogotaDay(r.deadline) < bogotaDay(now)) return 'vencido';
  return paid > 0 ? 'parcial' : 'pendiente';
};

/** The refund as the app shows it: amount, paid, balance, deadline, days left and state. */
export const refundView = (refund, now = new Date()) => {
  if (!refund) return null;
  const r = plain(refund);
  const balance = Math.max(0, (r.amount || 0) - (r.paidAmount || 0));
  const status = refundStatus(r, now);
  const daysLeft = r.deadline
    ? Math.round((new Date(`${bogotaDay(r.deadline)}T12:00:00-05:00`) - new Date(`${bogotaDay(now)}T12:00:00-05:00`)) / 86400000)
    : null;
  const { alerts, ...rest } = r;
  return { ...rest, balance, status, statusLabel: REFUND_STATUS_LABELS[status], daysLeft, alertsSent: (alerts || []).length };
};

// ---------------------------------------------------------------- payments

/**
 * Records a payment of the refund (CONTRATOS_TERMINATE or CONTRATOS_LEGAL). It cannot pass the
 * balance, be in the future nor before the termination. Conditional on the paid amount read, so two
 * people at once never pay more than owed.
 */
export const recordRefundPayment = async ({ contractId, tenantId, companyId, body = {}, file, req, now = new Date() }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  if (contract.status !== CONTRACT_TERMINATED) throw new AppError('Solo un contrato terminado tiene devolución', 400);
  const refund = contract.termination?.refund;
  if (!refund || !(refund.amount > 0)) throw new AppError('Este contrato no tiene valor a devolver', 400);

  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new AppError('El valor devuelto debe ser mayor a 0', 400);
  const balance = (refund.amount || 0) - (refund.paidAmount || 0);
  if (amount - balance >= 0.5) {
    throw new AppError(`El valor pasa del saldo por devolver ($${Math.round(balance).toLocaleString('es-CO')})`, 400);
  }
  const method = String(body.method || '').trim();
  if (!REFUND_METHODS.includes(method)) throw new AppError('Elige cómo se hizo la devolución', 400);
  const note = String(body.note || '').trim();
  if (note.length > 1000) throw new AppError('La nota no puede pasar de 1000 caracteres', 400);
  if (!body.date) throw new AppError('Indica la fecha de la devolución', 400);
  const date = parseBusinessDate(String(body.date), null);
  if (!date) throw new AppError('La fecha de la devolución no es válida', 400);
  if (bogotaDay(date) > bogotaDay(now)) throw new AppError('La fecha de la devolución no puede ser futura', 400);
  if (contract.termination?.date && bogotaDay(date) < bogotaDay(contract.termination.date)) {
    throw new AppError('La fecha de la devolución no puede ser anterior a la terminación', 400);
  }

  let documentUrl;
  if (file) {
    const { uploadToR2 } = await import('../utils/storage.js');
    documentUrl = await uploadToR2(file, 'contracts');
  }

  const paidBefore = refund.paidAmount || 0;
  const paidAfter = paidBefore + amount;
  const settled = (refund.amount || 0) - paidAfter < 0.5;
  const payment = {
    _id: new mongoose.Types.ObjectId(),
    date, amount, method,
    ...(note ? { note } : {}),
    ...(documentUrl ? { documentUrl } : {}),
    recordedBy: authorIdOf(req?.user),
    recordedByName: req?.user?.fullName,
    recordedByRole: realRoleOf(req?.user),
    recordedAt: now,
  };
  const updated = await Contract.findOneAndUpdate(
    { _id: contract._id, tenantId, companyId, 'termination.refund.paidAmount': paidBefore },
    {
      $set: { 'termination.refund.paidAmount': paidAfter, ...(settled ? { 'termination.refund.settledAt': now } : {}) },
      $push: {
        'termination.refund.payments': payment,
        planHistory: {
          kind: 'refund_payment',
          summary: `Devolución de $${Math.round(amount).toLocaleString('es-CO')} (${REFUND_METHOD_LABELS[method].toLowerCase()}) el ${bogotaDay(date).split('-').reverse().join('/')}`,
          ...(note ? { reason: note } : {}),
          ...(documentUrl ? { documentUrl } : {}),
          recordedBy: payment.recordedBy,
          recordedByName: payment.recordedByName,
          recordedByRole: payment.recordedByRole,
          recordedAt: now,
        },
      },
    },
    { new: true },
  );
  if (!updated) throw new AppError('Alguien más registró una devolución de este contrato. Recarga y vuelve a intentarlo.', 409);

  await logAudit(req, {
    action: 'RECORD_REFUND_PAYMENT',
    module: 'CONTRACTS',
    targetId: contract._id,
    details: { amount, method, date: bogotaDay(date), paidAfter, refundAmount: refund.amount, settled, document: Boolean(documentUrl) },
  });
  return { contract: updated, payment, refund: refundView(updated.termination.refund, now) };
};

// ---------------------------------------------------------------- corrections

const money = (value) => `$${Math.round(value || 0).toLocaleString('es-CO')}`;
const dayLabel = (date) => bogotaDay(date).split('-').reverse().join('/');
/** What the paid amount is made of: every payment that was not voided. */
export const activePaidAmount = (payments = []) => payments.filter((p) => !p.voidedAt).reduce((sum, p) => sum + (p.amount || 0), 0);
const snapshot = (p) => ({
  date: bogotaDay(p.date), amount: p.amount, method: p.method, ...(p.note ? { note: p.note } : {}), ...(p.documentUrl ? { documentUrl: p.documentUrl } : {}),
});
const actor = (req) => ({ id: authorIdOf(req?.user), name: req?.user?.fullName, role: realRoleOf(req?.user) });
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));

const requireReason = (value) => {
  const reason = String(value || '').trim();
  if (!reason) throw new AppError('Escribe el motivo', 400);
  if (reason.length > 1000) throw new AppError('El motivo no puede pasar de 1000 caracteres', 400);
  return reason;
};

const loadPayment = async ({ contractId, paymentId, tenantId, companyId }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  const refund = contract.termination?.refund;
  const payments = (refund?.payments || []).map((p) => plain(p));
  const index = mongoose.isValidObjectId(paymentId) ? payments.findIndex((p) => String(p._id) === String(paymentId)) : -1;
  if (index < 0) throw new AppError('Devolución no encontrada', 404);
  if (payments[index].voidedAt) throw new AppError('Esta devolución está anulada: ya no se puede cambiar', 400);
  return { contract, refund, payments, index, current: payments[index] };
};

/**
 * Saves the payments after a correction or a void and recomputes the paid amount and settledAt (the
 * state follows from them). Conditional on what was read, so a payment recorded or changed by someone
 * else at the same time is never overwritten.
 */
const savePayments = async ({ contract, refund, payments, current, tenantId, companyId, history, now }) => {
  const paidBefore = refund.paidAmount || 0;
  const paidAfter = activePaidAmount(payments);
  const settled = (refund.amount || 0) - paidAfter < 0.5;
  const update = {
    $set: { 'termination.refund.payments': payments, 'termination.refund.paidAmount': paidAfter },
    $push: { planHistory: history },
  };
  if (settled) {
    if (!refund.settledAt) update.$set['termination.refund.settledAt'] = now;
  } else {
    update.$unset = { 'termination.refund.settledAt': 1 };
  }
  const updated = await Contract.findOneAndUpdate(
    {
      _id: contract._id, tenantId, companyId,
      'termination.refund.paidAmount': paidBefore,
      'termination.refund.payments': {
        $size: payments.length,
        $elemMatch: { _id: current._id, amount: current.amount, voidedAt: { $exists: false } },
      },
    },
    update,
    { new: true },
  );
  if (!updated) throw new AppError('Alguien más cambió las devoluciones de este contrato. Recarga y vuelve a intentarlo.', 409);
  return { updated, paidAfter, settled };
};

/**
 * Corrects a refund payment: date, amount, method, note and the support (replaced with a new file or
 * removed with removeDocument). Needs a reason; the values before stay in the payment's corrections.
 * The paid total can never pass the refund amount.
 */
export const updateRefundPayment = async ({ contractId, paymentId, tenantId, companyId, body = {}, file, req, now = new Date() }) => {
  const { contract, refund, payments, index, current } = await loadPayment({ contractId, paymentId, tenantId, companyId });
  const reason = requireReason(body.reason);
  let next = { ...current };

  if (body.amount !== undefined && body.amount !== '') {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new AppError('El valor devuelto debe ser mayor a 0', 400);
    const others = activePaidAmount(payments.filter((_, i) => i !== index));
    if (others + amount - (refund.amount || 0) >= 0.5) {
      throw new AppError(`El total devuelto pasaría del valor a devolver (${money(refund.amount)}); en esta devolución puedes poner hasta ${money((refund.amount || 0) - others)}`, 400);
    }
    next.amount = amount;
  }
  if (body.method !== undefined && body.method !== '') {
    const method = String(body.method).trim();
    if (!REFUND_METHODS.includes(method)) throw new AppError('Elige cómo se hizo la devolución', 400);
    next.method = method;
  }
  if (body.note !== undefined) {
    const note = String(body.note || '').trim();
    if (note.length > 1000) throw new AppError('La nota no puede pasar de 1000 caracteres', 400);
    next = note ? { ...next, note } : without(next, 'note');
  }
  if (body.date !== undefined && body.date !== '') {
    const date = parseBusinessDate(String(body.date), null);
    if (!date) throw new AppError('La fecha de la devolución no es válida', 400);
    if (bogotaDay(date) > bogotaDay(now)) throw new AppError('La fecha de la devolución no puede ser futura', 400);
    if (contract.termination?.date && bogotaDay(date) < bogotaDay(contract.termination.date)) {
      throw new AppError('La fecha de la devolución no puede ser anterior a la terminación', 400);
    }
    next.date = date;
  }
  const removeDocument = body.removeDocument === true || body.removeDocument === 'true';
  if (removeDocument && !file) next = without(next, 'documentUrl');

  const before = snapshot(current);
  if (!file && JSON.stringify(snapshot(next)) === JSON.stringify(before)) throw new AppError('No hay cambios para guardar', 400);
  if (file) {
    const { uploadToR2 } = await import('../utils/storage.js');
    next.documentUrl = await uploadToR2(file, 'contracts');
  }

  const who = actor(req);
  next.corrections = [...(current.corrections || []), {
    at: now, by: who.id, byName: who.name, byRole: who.role, reason,
    before: { date: current.date, amount: current.amount, method: current.method, note: current.note, documentUrl: current.documentUrl },
  }];
  payments[index] = next;
  const after = snapshot(next);
  const amountText = before.amount !== after.amount ? `${money(before.amount)} → ${money(after.amount)}` : money(after.amount);
  const { updated, paidAfter, settled } = await savePayments({
    contract, refund, payments, current, tenantId, companyId, now,
    history: {
      kind: 'refund_payment',
      summary: `Devolución corregida: ${amountText} (${REFUND_METHOD_LABELS[next.method].toLowerCase()}) el ${dayLabel(next.date)}`,
      reason,
      ...(next.documentUrl ? { documentUrl: next.documentUrl } : {}),
      recordedBy: who.id, recordedByName: who.name, recordedByRole: who.role, recordedAt: now,
    },
  });

  await logAudit(req, {
    action: 'UPDATE_REFUND_PAYMENT',
    module: 'CONTRACTS',
    targetId: contract._id,
    details: { paymentId: String(current._id), reason, before, after, paidBefore: refund.paidAmount || 0, paidAfter, refundAmount: refund.amount, settled },
  });
  const payment = plain(updated.termination.refund.payments.find((p) => String(p._id) === String(current._id)));
  return { contract: updated, payment, refund: refundView(updated.termination.refund, now) };
};

/**
 * Voids a refund payment (soft): it stays in the history marked «Anulado» with who, when and why,
 * and no longer counts in the paid amount, so its value is owed again.
 */
export const voidRefundPayment = async ({ contractId, paymentId, tenantId, companyId, body = {}, req, now = new Date() }) => {
  const { contract, refund, payments, index, current } = await loadPayment({ contractId, paymentId, tenantId, companyId });
  const reason = requireReason(body.reason);
  const who = actor(req);
  payments[index] = { ...current, voidedAt: now, voidedBy: who.id, voidedByName: who.name, voidedByRole: who.role, voidReason: reason };
  const { updated, paidAfter, settled } = await savePayments({
    contract, refund, payments, current, tenantId, companyId, now,
    history: {
      kind: 'refund_payment',
      summary: `Devolución anulada: ${money(current.amount)} (${(REFUND_METHOD_LABELS[current.method] || current.method).toLowerCase()}) del ${dayLabel(current.date)}`,
      reason,
      recordedBy: who.id, recordedByName: who.name, recordedByRole: who.role, recordedAt: now,
    },
  });

  await logAudit(req, {
    action: 'VOID_REFUND_PAYMENT',
    module: 'CONTRACTS',
    targetId: contract._id,
    details: { paymentId: String(current._id), reason, before: snapshot(current), paidBefore: refund.paidAmount || 0, paidAfter, refundAmount: refund.amount, settled },
  });
  const payment = plain(updated.termination.refund.payments.find((p) => String(p._id) === String(current._id)));
  return { contract: updated, payment, refund: refundView(updated.termination.refund, now) };
};

// ---------------------------------------------------------------- reading

/**
 * Refunds of the project (terminated contracts with something to return), most urgent first.
 * `status` = pendiente | parcial | devuelto | vencido | open (everything not returned; the default).
 * Sellers only see their own sales.
 */
export const listRefunds = async ({ tenantId, companyId, user = {}, query = {}, now = new Date() }) => {
  const match = { tenantId: toId(tenantId), companyId: toId(companyId), status: CONTRACT_TERMINATED, 'termination.refund.amount': { $gt: 0 } };
  if (SELLER_ROLES.includes(user.role)) match.sellerId = toId(user.userId);
  if (query.search && String(query.search).trim()) {
    const pattern = escapeRegex(String(query.search).trim());
    const clients = await Client.find({
      tenantId, companyId, $or: [{ name: { $regex: pattern, $options: 'i' } }, { idNumber: { $regex: pattern, $options: 'i' } }],
    }).distinct('_id');
    match.client = { $in: clients };
  }
  // Few per project: filtered and ordered here, since the state depends on today
  const contracts = await Contract.find(match)
    .select('client lot sellerId totalValue termination')
    .populate('client', 'name documentType idNumber')
    .populate('lot', 'stage manzana lotNumber nomenclature propertyType')
    .lean();

  const rows = contracts.map((c) => {
    const refund = refundView(c.termination.refund, now);
    return {
      _id: String(c._id),
      clientId: c.client?._id ? String(c.client._id) : null,
      clientName: c.client?.name || '',
      clientDocumentType: c.client ? documentTypeOf(c.client) : null,
      clientIdNumber: c.client?.idNumber || '',
      lotLabel: c.lot?._id ? lotLabel(c.lot) : '',
      totalValue: c.totalValue || 0,
      terminationType: c.termination.type,
      terminationDate: c.termination.date,
      heirsNote: c.termination.heirsNote || '',
      refund,
    };
  });
  const counts = Object.fromEntries(REFUND_STATUSES.map((s) => [s, 0]));
  rows.forEach((r) => { counts[r.refund.status] += 1; });
  const balanceOpen = rows.filter((r) => r.refund.status !== 'devuelto').reduce((sum, r) => sum + r.refund.balance, 0);

  const wanted = REFUND_STATUSES.includes(query.status) ? [query.status] : (query.status === 'all' ? REFUND_STATUSES : ['pendiente', 'parcial', 'vencido']);
  const far = Number.MAX_SAFE_INTEGER;
  const filtered = rows
    .filter((r) => wanted.includes(r.refund.status))
    .sort((a, b) => (a.refund.daysLeft ?? far) - (b.refund.daysLeft ?? far) || String(a.terminationDate).localeCompare(String(b.terminationDate)));

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 50));
  return {
    data: filtered.slice((page - 1) * limit, page * limit),
    counts: { ...counts, open: counts.pendiente + counts.parcial + counts.vencido, total: rows.length },
    balanceOpen,
    pagination: { page, limit, total: filtered.length, pages: Math.ceil(filtered.length / limit) },
  };
};

// ---------------------------------------------------------------- alerts

/**
 * Daily, with the legal requirement round: tells the recipients of the alarm (sellers only about
 * their own sales) once when a refund deadline is `refundAlertDaysBefore` days away or closer, and
 * once when it passed with a balance. In Operix only (Pendientes) for now. Each claim is conditional,
 * so two rounds at once never tell twice.
 */
export const evaluateRefundAlerts = async ({ company, now = new Date() }) => {
  const result = { upcoming: 0, overdue: 0 };
  const clauses = resolveContractClauses(company);
  const tenantId = company.tenantId?._id || company.tenantId;
  const today = bogotaDay(now);
  const contracts = await Contract.find({
    tenantId, companyId: company._id, status: CONTRACT_TERMINATED,
    'termination.refund.amount': { $gt: 0 },
    'termination.refund.deadline': { $ne: null },
    'termination.refund.settledAt': { $exists: false },
    $or: [{ 'termination.refund.upcomingAlertedAt': { $exists: false } }, { 'termination.refund.overdueAlertedAt': { $exists: false } }],
  }).select('tenantId companyId client lot sellerId termination').lean();
  if (!contracts.length) return result;

  const { alertRecipients } = await import('./legalFollowUp.service.js');
  for (const contract of contracts) {
    const refund = contract.termination.refund;
    if ((refund.amount || 0) - (refund.paidAmount || 0) < 0.5) continue;
    const deadlineDay = bogotaDay(refund.deadline);
    const overdue = deadlineDay < today;
    const alertFrom = bogotaDay(new Date(new Date(refund.deadline).getTime() - clauses.refundAlertDaysBefore * 86400000));
    let kind = null;
    if (overdue && !refund.overdueAlertedAt) kind = 'overdue';
    else if (!overdue && today >= alertFrom && !refund.upcomingAlertedAt) kind = 'upcoming';
    if (!kind) continue;

    const field = kind === 'overdue' ? 'termination.refund.overdueAlertedAt' : 'termination.refund.upcomingAlertedAt';
    const recipients = await alertRecipients(company, contract);
    const alerts = recipients.map((p) => ({ kind, userId: p._id, name: p.name, role: p.role, at: now }));
    const claimed = await Contract.updateOne(
      { _id: contract._id, [field]: { $exists: false } },
      { $set: { [field]: now }, ...(alerts.length ? { $push: { 'termination.refund.alerts': { $each: alerts } } } : {}) },
    );
    if (claimed.modifiedCount) result[kind] += 1;
  }
  return result;
};

/** My refund alerts not opened yet (Pendientes): how many contracts and the oldest. */
export const unseenRefundAlerts = async ({ tenantId, companyId, userId }) => {
  if (!userId) return { count: 0, oldest: null };
  const me = toId(userId);
  const rows = await Contract.find({
    tenantId, companyId, status: CONTRACT_TERMINATED,
    'termination.refund.settledAt': { $exists: false },
    'termination.refund.alerts': { $elemMatch: { userId: me, seenAt: { $exists: false } } },
  }).select('termination.refund.alerts').lean();
  let oldest = null;
  rows.forEach((r) => r.termination.refund.alerts
    .filter((a) => String(a.userId) === String(me) && !a.seenAt)
    .forEach((a) => { if (!oldest || a.at < oldest) oldest = a.at; }));
  return { count: rows.length, oldest };
};

/** Opening the refunds list marks my refund alerts of the project as seen. */
export const markRefundAlertsSeen = async ({ tenantId, companyId, userId }) => {
  const me = toId(userId);
  const result = await Contract.updateMany(
    { tenantId, companyId, 'termination.refund.alerts': { $elemMatch: { userId: me, seenAt: { $exists: false } } } },
    { $set: { 'termination.refund.alerts.$[alert].seenAt': new Date() } },
    { arrayFilters: [{ 'alert.userId': me, 'alert.seenAt': { $exists: false } }] },
  );
  return result.modifiedCount;
};

/** Every active project, from the daily round of the alarm. Never throws. */
export const runRefundAlertRound = async ({ company, now = new Date() }) => {
  try {
    return await evaluateRefundAlerts({ company, now });
  } catch (error) {
    console.error(`[REFUND ALERTS] project ${company?._id} not evaluated:`, error.message);
    return { upcoming: 0, overdue: 0 };
  }
};

export const loadCompany = async ({ tenantId, companyId }) => {
  const company = await Company.findOne({ _id: companyId, tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};
