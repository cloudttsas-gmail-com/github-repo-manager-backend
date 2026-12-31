import crypto from 'crypto';
import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import Contract, { CLOSED_CONTRACT_STATUS } from '../models/Contract.js';
import ImportIssue, { ISSUE_KINDS } from '../models/ImportIssue.js';
import ImportReviewMark from '../models/ImportReviewMark.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota, { QUOTA_CANCELLED, UNPAID_QUOTA_STATUSES } from '../models/Quota.js';
import AppError from '../utils/AppError.js';
import { overdueCutoff } from '../utils/businessDays.js';
import { distance } from '../utils/personName.js';
import { plain } from '../utils/portfolioSheet.js';
import { graceRules } from './businessCalendar.service.js';
import { mobilePhone } from './campaignAudience.service.js';
import { money, shortDate } from './whatsappTemplates.service.js';
import { documentTypeOf } from '../utils/identityDocument.js';

/**
 * What is wrong in the contracts an Excel import brought, and which ones get no automatic message
 * because of it. `evaluateImportReview` is the only place that decides it: the review page, its
 * counts and every automatic send read it.
 *
 * Only imported contracts are checked, and against the day they were imported: a buyer who falls
 * behind or pays ahead later is never held because of it. A project without `importReview` (no import
 * under review, none activated with this review) holds nothing.
 */

// critical: held until fixed · confirm: held until fixed or marked «Está bien así» · complete: never held
export const PROBLEMS = {
  no_phone: { level: 'critical', scope: 'client', label: 'Sin celular válido' },
  no_id: { level: 'critical', scope: 'client', label: 'Sin cédula' },
  no_value: { level: 'critical', scope: 'contract', label: 'Contrato sin valor' },
  no_start_date: { level: 'critical', scope: 'contract', label: 'Sin fecha de inicio de cuotas' },
  zero_quota: { level: 'critical', scope: 'contract', label: 'Cuotas en cero' },
  sum_over: { level: 'critical', scope: 'contract', label: 'Las cuotas suman más que el contrato' },
  sum_short: { level: 'critical', scope: 'contract', label: 'Faltan cuotas para completar el contrato' },
  shared_id: { level: 'confirm', scope: 'contract', label: 'Una cédula con dos nombres' },
  same_name: { level: 'confirm', scope: 'client', label: 'Mismo nombre y cédula casi igual' },
  same_id: { level: 'confirm', scope: 'client', label: 'Cédula repetida en otro comprador' },
  heavy_arrears: { level: 'confirm', scope: 'contract', label: 'Más de 12 cuotas vencidas' },
  future_date: { level: 'confirm', scope: 'contract', label: 'Contrato con fecha futura' },
  paid_ahead: { level: 'confirm', scope: 'contract', label: 'Cuotas pagadas por adelantado' },
  big_quota: { level: 'confirm', scope: 'contract', label: 'Posible dígito de más en una cuota' },
  over_paid: { level: 'confirm', scope: 'contract', label: 'Cuota pagada por encima de su valor' },
  same_payment: { level: 'confirm', scope: 'contract', label: 'El mismo pago en varios lotes' },
  price_gap: { level: 'confirm', scope: 'contract', label: 'Contrato muy distinto del precio de lista' },
  no_advisor: { level: 'complete', scope: 'contract', label: 'Sin asesor' },
  document_type: { level: 'complete', scope: 'client', label: 'Tipo de documento por confirmar' },
  no_email: { level: 'complete', scope: 'client', label: 'Sin correo' },
};
/** A figure someone can say is right as it is */
export const canBeMarked = (key) => PROBLEMS[key].level === 'confirm' || key === 'document_type';
export const REVIEW_LEVELS = ['critical', 'confirm', 'complete'];

const ROUNDING = 1000;
const HEAVY_ARREARS = 12;
const PAID_AHEAD_QUOTAS = 3;
// Larger quotas are normal (some buyers pay more every six months); about ten times is a digit too many
const BIG_QUOTA_TIMES = 8;
// Usual initial quotas, to say when what is missing is the rest of one
const INITIAL_PERCENTAGES = [10, 20, 30, 40, 50];
const PRICE_RATIO = [0.5, 1.8];
// Two people with the same name are normal and the cédula tells them apart; a cédula this close is a typo
const ID_TYPO = 2;
// The importer names a buyer without cédula after the lot
const PLACEHOLDER_ID = /^SIN_CEDULA/i;
const PLACEHOLDER_NAME = /^CLIENTE_(CEDULA|REF)_|^Cliente sin nombre$/i;
const SIGNED = /^FIRMADO/i;

const tenantOf = (company) => company.tenantId?._id || company.tenantId;
const lotLabel = (lot) => [lot?.manzana && `Mz ${lot.manzana}`, lot?.lotNumber && `Lote ${lot.lotNumber}`].filter(Boolean).join(' - ');
const hash = (parts) => crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
const dayOf = (date) => (date ? new Date(date).toISOString().slice(0, 10) : null);
const idDigits = (idNumber) => {
  const text = String(idNumber || '').trim();
  if (!text || PLACEHOLDER_ID.test(text)) return '';
  return text.toUpperCase().replace(/[^0-9A-Z]/g, '');
};
const nameKey = (name) => (PLACEHOLDER_NAME.test(String(name || '').trim()) ? '' : plain(name || '').replace(/\s+/g, ' ').trim());
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const groupBy = (list, keyOf) => {
  const groups = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(item); else groups.set(key, [item]);
  }
  return groups;
};

/** Whether the project's imported contracts are checked: paused for the review, or activated with it. */
export const isUnderReview = (review) => Boolean(review?.pausedAt || review?.activatedAt);

/** The same payment in two lots of a buyer: same amount, day and method, above the quota in both. */
const repeatedPayments = (attempts) => {
  const byContract = new Map();
  const above = attempts.filter((a) => a.amount > (a.quotaValue || 0));
  for (const group of groupBy(above, (a) => `${a.clientId}|${a.amount}|${dayOf(a.fechaPago)}|${plain(a.paymentMethod || '')}`).values()) {
    const contracts = new Set(group.map((a) => String(a.contractId)));
    if (contracts.size < 2) continue;
    for (const id of contracts) {
      const list = byContract.get(id) || [];
      list.push({ amount: group[0].amount, date: group[0].fechaPago, contracts: [...contracts].sort() });
      byContract.set(id, list);
    }
  }
  return byContract;
};

/** Problems of one buyer, shared by all their contracts. `twins` looks up other buyers of the project. */
const clientProblems = (client, { byId, byName }) => {
  const problems = [];
  const add = (key, detail, fingerprint, extra = {}) => problems.push({ key, detail, fingerprint, ...extra });
  const id = String(client._id);
  if (!mobilePhone(client.phone)) add('no_phone', client.phone ? `Número «${client.phone}»` : 'Sin número', [id]);
  const digits = idDigits(client.idNumber);
  if (!digits) add('no_id', 'El comprador no tiene cédula', [id]);
  const others = (group) => (group || []).filter((c) => String(c._id) !== id);
  const related = (list) => list.map((c) => ({ clientId: String(c._id), name: c.name, documentType: documentTypeOf(c), idNumber: idDigits(c.idNumber) ? c.idNumber : '' }));
  const sameId = others(digits && byId.get(digits));
  if (sameId.length) {
    add('same_id', `También la tiene ${sameId.map((c) => c.name).join(', ')}`, [digits, id, ...sameId.map((c) => String(c._id))].sort(), { related: related(sameId) });
  }
  const sameName = others(byName.get(nameKey(client.name))).filter((c) => {
    const other = idDigits(c.idNumber);
    return digits && other && other !== digits && distance(digits, other) <= ID_TYPO;
  });
  if (sameName.length) {
    add('same_name', `Puede ser una sola persona con la cédula mal escrita: también está con la ${sameName.map((c) => c.idNumber).join(', ')}`,
      [client, ...sameName].map((c) => `${c._id}:${idDigits(c.idNumber)}`).sort(), { related: related(sameName) });
  }
  // Cédulas have up to 8 digits or 10: one of 9 is another document or has a digit missing
  if (digits && !documentTypeOf(client)) {
    add('document_type', `«${client.idNumber}» no parece el número de un solo documento: corrígelo y elige su tipo`, [id, client.idNumber]);
  } else if (documentTypeOf(client) === 'CC' && /^\d{9}$/.test(digits)) {
    add('document_type', `${client.idNumber} está como cédula de ciudadanía y tiene 9 números: puede ser un pasaporte, un NIT u otro documento`, [id, digits]);
  }
  if (!String(client.email || '').includes('@')) add('no_email', 'Sin correo', [id]);
  return problems;
};

/** «…» when what the plan lacks is exactly the rest of a usual initial quota; '' otherwise. */
const missingInitial = (live, total, missing) => {
  const initial = live.filter((q) => q.type === 'inicial').reduce((acc, q) => acc + (q.value || 0), 0);
  const share = ((initial + missing) / total) * 100;
  const percentage = INITIAL_PERCENTAGES.find((p) => Math.abs(share - p) <= 0.1);
  return percentage ? `. Es lo que falta para completar una inicial del ${percentage} %` : '';
};

/** Problems of one contract, from its quotas and imported payments. */
const contractProblems = (contract, { quotas, importedQuotas, importedPaid, repeated, sharedId, importedAt, rules }) => {
  const problems = [];
  const id = String(contract._id);
  const add = (key, detail, data = [], extra = {}) => problems.push({ key, detail, fingerprint: [id, ...data], ...extra });
  const live = quotas.filter((q) => q.status !== QUOTA_CANCELLED);
  const normal = live.filter((q) => q.type !== 'inicial' && !q.concept);
  const total = contract.totalValue || 0;
  const start = dayOf(contract.startDate);

  if (!(total > 0)) add('no_value', 'El contrato no tiene valor');
  if (normal.length && !contract.startDate) add('no_start_date', 'Las cuotas se cuentan desde el día en que se importó');
  const zero = live.filter((q) => UNPAID_QUOTA_STATUSES.includes(q.status) && !(q.value > 0)).map((q) => q.number).sort((a, b) => a - b);
  if (zero.length) add('zero_quota', zero.length === 1 ? `Cuota ${zero[0]}` : `${zero.length} cuotas: de la ${zero[0]} a la ${zero[zero.length - 1]}`);
  if (total > 0) {
    const sum = live.reduce((acc, q) => acc + (q.value || 0), 0);
    if (!live.length && SIGNED.test(contract.status || '')) add('sum_short', `Sin cuotas · contrato ${money(total)}`);
    else if (live.length && sum - total > ROUNDING) add('sum_over', `Sobran ${money(sum - total)}: cuotas ${money(sum)} · contrato ${money(total)}`);
    else if (live.length && total - sum > ROUNDING) add('sum_short', `Faltan ${money(total - sum)}: cuotas ${money(sum)} · contrato ${money(total)}${missingInitial(live, total, total - sum)}`);
  }

  if (sharedId) {
    add('shared_id', `En el Excel la misma cédula está con los nombres ${[...new Set(sharedId.contracts.map((c) => c.name))].join(' y ')}`,
      [String(contract.client._id), ...sharedId.contracts.map((c) => `${c.contractId}:${c.name}`).sort()],
      { nameInFile: sharedId.contracts.find((c) => String(c.contractId) === id)?.name || '' });
  }
  const cutoff = overdueCutoff(importedAt, rules);
  const behind = live.filter((q) => UNPAID_QUOTA_STATUSES.includes(q.status) && q.dueDate && q.dueDate < cutoff && (q.value || 0) > (q.amountPaid || 0)).length;
  // What defines the plan, not the count: paying part of it is not a reason to ask again
  if (behind > HEAVY_ARREARS) add('heavy_arrears', `${behind} cuotas vencidas al importar`, [start, total, contract.installmentsCount || 0]);
  if (contract.contractDate && contract.contractDate > importedAt) add('future_date', `Fecha del contrato ${shortDate(contract.contractDate)}`, [dayOf(contract.contractDate)]);
  const ahead = normal.filter((q) => q.amountPaid > 0 && q.dueDate > importedAt && importedQuotas.has(String(q._id)));
  if (ahead.length >= PAID_AHEAD_QUOTAS) add('paid_ahead', `${ahead.length} cuotas pagadas vencían después de importar`, [start, ahead.length]);
  const usual = normal.filter((q) => q.value > 0).map((q) => q.value);
  // A plan that lacks quotas is already asked about: the large one may be what completes it
  if (usual.length > 2 && !problems.some((p) => p.key === 'sum_short')) {
    const middle = median(usual);
    // What the matrix says was paid on the quota (its imported payment), even if part of it went to the next quotas
    const sizeOf = (q) => Math.max(q.value || 0, importedPaid.get(String(q._id)) || 0);
    const big = normal.filter((q) => sizeOf(q) > BIG_QUOTA_TIMES * middle);
    if (big.length) {
      const [first] = big;
      add('big_quota', `${big.length === 1 ? `Cuota ${first.number}` : `${big.length} cuotas; la ${first.number}`} de ${money(sizeOf(first))}; lo usual es ${money(middle)}`,
        big.map((q) => `${q.type}${q.number}:${sizeOf(q)}`).sort());
    }
  }
  // What a quota holds above its value belongs to the next quotas (an import before the excess was
  // carried, or a correction by hand): «Llevar el excedente a las siguientes cuotas» in the contract
  const over = live.filter((q) => !q.concept && (q.amountPaid || 0) - (q.value || 0) >= 1)
    .sort((a, b) => (a.type === b.type ? a.number - b.number : a.type === 'inicial' ? -1 : 1));
  if (over.length) {
    const [first] = over;
    const name = (q) => `Cuota ${q.type === 'inicial' ? 'inicial ' : ''}${q.number}`;
    const extra = (q) => money(q.amountPaid - q.value);
    add('over_paid', over.length === 1
      ? `${name(first)}: pagado ${money(first.amountPaid)}, vale ${money(first.value)} (${extra(first)} de más)`
      : `${over.length} cuotas; la ${first.number} con ${extra(first)} de más`,
    over.map((q) => `${q.type}${q.number}:${q.amountPaid}`).sort());
  }
  if (repeated?.length) {
    add('same_payment', repeated.length === 1 ? `${money(repeated[0].amount)} del ${shortDate(repeated[0].date)}` : `${repeated.length} pagos iguales en otro lote del comprador`,
      repeated.map((r) => `${r.amount}:${dayOf(r.date)}:${r.contracts.join('+')}`).sort());
  }
  const price = contract.lot?.price;
  if (total > 0 && price > 0 && (total / price < PRICE_RATIO[0] || total / price >= PRICE_RATIO[1])) {
    add('price_gap', `Contrato ${money(total)} · precio de lista ${money(price)}`, [total, price]);
  }
  if (!contract.sellerId) add('no_advisor', contract.commercial ? `En el Excel: ${contract.commercial}` : 'Sin asesor');
  return problems;
};

/**
 * Checks the imported contracts in force of a project (or only those of `contractIds` / `clientIds`).
 * Returns Map(contractId → { contractId, clientId, name, documentType, idNumber, phone, email, lot, lotId, level, held,
 * problems: [{ key, label, level, scope, detail, fingerprint, mark?, related?, nameInFile? }] }).
 * `level` is the worst open problem (a marked one no longer counts) and `held` whether it stops the
 * automatic messages. `company` needs `tenantId` and `importReview`.
 */
export const evaluateImportReview = async (company, { contractIds, clientIds } = {}) => {
  const tenantId = tenantOf(company);
  const scope = { tenantId, companyId: company._id };
  const imported = { ...scope, status: { $not: CLOSED_CONTRACT_STATUS }, excelRowId: { $ne: null } };
  // A buyer's contracts are checked together: the same payment in two lots shows only then
  let buyers = clientIds;
  if (contractIds) buyers = await Contract.distinct('client', { ...imported, _id: { $in: contractIds } });
  if (buyers) imported.client = { $in: buyers };

  const contracts = await Contract.find(imported)
    .select('client lot totalValue contractDate startDate installmentsCount paymentDay status sellerId commercial importedAt')
    .populate('client', 'name documentType idNumber phone email')
    .populate('lot', 'manzana lotNumber price')
    .sort({ _id: 1 })
    .lean();
  const result = new Map();
  const withBuyer = contracts.filter((c) => c.client);
  if (!withBuyer.length) return result;
  const ids = withBuyer.map((c) => c._id);

  const [quotas, attempts, everyClient, sharedIssues, marks] = await Promise.all([
    Quota.find({ ...scope, contract: { $in: ids } }).select('contract number type value amountPaid dueDate status concept').lean(),
    PaymentAttempt.find({ ...scope, contractId: { $in: ids }, source: 'import', status: 'APROBADO' })
      .select('contractId clientId amount quotaValue fechaPago paymentMethod quotas.quotaId').lean(),
    Client.find(scope).select('name documentType idNumber').lean(),
    ImportIssue.find({ companyId: company._id, kind: ISSUE_KINDS.SHARED_ID, status: 'open', 'contracts.contractId': { $in: ids } }).select('contracts').lean(),
    ImportReviewMark.find({ companyId: company._id }).lean(),
  ]);

  const quotasOf = groupBy(quotas, (q) => String(q.contract));
  const importedQuotas = new Set(attempts.flatMap((a) => a.quotas.map((q) => String(q.quotaId))));
  // What each paid cell of the matrix said, on the quota of the cell (the first one of its payment)
  const importedPaid = new Map(attempts.filter((a) => a.quotas.length).map((a) => [String(a.quotas[0].quotaId), a.amount || 0]));
  const repeated = repeatedPayments(attempts);
  const twins = { byId: groupBy(everyClient, (c) => idDigits(c.idNumber)), byName: groupBy(everyClient, (c) => nameKey(c.name)) };
  const markOf = new Map(marks.map((m) => [`${m.problem}:${m.fingerprint}`, m]));
  const rules = graceRules(company._id);
  const review = company.importReview || {};
  const fallbackDate = review.lastImportAt || review.pausedAt || new Date();

  // One cédula with two names: solved as soon as the contracts stop sharing the buyer
  const sharedOf = new Map();
  if (sharedIssues.length) {
    const linked = sharedIssues.flatMap((i) => i.contracts.map((c) => c.contractId));
    const buyerOf = new Map((await Contract.find({ _id: { $in: linked }, ...scope, status: { $not: CLOSED_CONTRACT_STATUS } }).select('client').lean())
      .map((c) => [String(c._id), String(c.client)]));
    for (const issue of sharedIssues) {
      for (const entry of issue.contracts) {
        const buyer = buyerOf.get(String(entry.contractId));
        const together = issue.contracts.filter((c) => buyer && buyerOf.get(String(c.contractId)) === buyer);
        if (new Set(together.map((c) => nameKey(c.name))).size > 1) sharedOf.set(String(entry.contractId), { contracts: together });
      }
    }
  }

  const problemsOfClient = new Map();
  const wanted = contractIds ? new Set(contractIds.map(String)) : null;
  for (const contract of withBuyer) {
    const id = String(contract._id);
    if (wanted && !wanted.has(id)) continue;
    const { client } = contract;
    const clientId = String(client._id);
    if (!problemsOfClient.has(clientId)) problemsOfClient.set(clientId, clientProblems(client, twins));
    const found = [
      ...problemsOfClient.get(clientId),
      ...contractProblems(contract, {
        quotas: quotasOf.get(id) || [], importedQuotas, importedPaid, repeated: repeated.get(id), sharedId: sharedOf.get(id), importedAt: contract.importedAt || fallbackDate, rules,
      }),
    ].map((problem) => {
      const { level, scope: reach, label } = PROBLEMS[problem.key];
      const fingerprint = hash([problem.key, ...problem.fingerprint]);
      const mark = canBeMarked(problem.key) ? markOf.get(`${problem.key}:${fingerprint}`) : null;
      return {
        ...problem, label, level, scope: reach, fingerprint, ...(mark && { mark: { id: String(mark._id), note: mark.note, by: mark.by?.name || '', at: mark.updatedAt } }),
      };
    }).sort((a, b) => REVIEW_LEVELS.indexOf(a.level) - REVIEW_LEVELS.indexOf(b.level));
    const open = found.filter((p) => !p.mark);
    result.set(id, {
      contractId: id,
      clientId,
      name: client.name,
      documentType: documentTypeOf(client),
      idNumber: PLACEHOLDER_ID.test(client.idNumber || '') ? '' : client.idNumber || '',
      phone: client.phone || '',
      email: client.email || '',
      lot: lotLabel(contract.lot),
      lotId: contract.lot ? String(contract.lot._id) : null,
      contractDate: contract.contractDate || null,
      startDate: contract.startDate || null,
      paymentDay: contract.paymentDay || null,
      level: open[0]?.level || null,
      held: open.some((p) => p.level !== 'complete'),
      problems: found,
    });
  }
  return result;
};

/**
 * Contracts that get no automatic message: Map(contractId → open problems that hold it). Empty when
 * the project is not under review. The project is always read from the database, as a partial object
 * cannot say.
 */
export const heldContracts = async (companyId, scope = {}) => {
  if (!companyId || !mongoose.isValidObjectId(companyId)) return new Map();
  const company = await Company.findById(companyId).select('tenantId importReview').lean();
  if (!isUnderReview(company?.importReview)) return new Map();
  const rows = await evaluateImportReview(company, scope);
  return new Map([...rows.values()].filter((r) => r.held)
    .map((r) => [r.contractId, r.problems.filter((p) => !p.mark && p.level !== 'complete')]));
};

/** Whether one contract is held; without a contract, whether any contract of the buyer is. */
export const isNoticeHeld = async (companyId, { contractId, clientId } = {}) => {
  if (!contractId && !clientId) return false;
  const held = await heldContracts(companyId, contractId ? { contractIds: [contractId] } : { clientIds: [clientId] });
  return held.size > 0;
};

/**
 * Manual sends are never blocked, but the person must know: throws 409 with the held contracts and
 * why (`data.importReview`) unless `confirmed`.
 */
export const assertHeldConfirmed = async (companyId, { contractIds, clientIds }, confirmed) => {
  if (confirmed === true) return;
  const valid = (ids) => [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  const [contracts, clients] = [valid(contractIds), valid(clientIds)];
  const held = new Map([
    ...(contracts.length ? await heldContracts(companyId, { contractIds: contracts }) : []),
    ...(clients.length ? await heldContracts(companyId, { clientIds: clients }) : []),
  ]);
  if (!held.size) return;
  const items = [...held].map(([contractId, problems]) => ({ contractId, reasons: problems.map((p) => p.label) }));
  const reasons = [...new Set(items.flatMap((i) => i.reasons))].join(', ').toLowerCase();
  throw new AppError(
    items.length === 1 ? `Este contrato tiene datos por corregir (${reasons}).` : `${items.length} contratos tienen datos por corregir (${reasons}).`,
    409,
    { importReview: { count: items.length, items } },
  );
};

/** Contracts per level and per problem, over the whole evaluation (never over a page). */
export const reviewCounts = (rows) => {
  const counts = { total: 0, ready: 0, held: 0, critical: 0, confirm: 0, complete: 0, problems: {} };
  for (const row of rows.values()) {
    counts.total += 1;
    counts[row.held ? 'held' : 'ready'] += 1;
    if (row.level) counts[row.level] += 1;
    for (const key of new Set(row.problems.filter((p) => !p.mark).map((p) => p.key))) counts.problems[key] = (counts.problems[key] || 0) + 1;
  }
  return counts;
};
