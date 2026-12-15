import mongoose from 'mongoose';
import Company from '../models/Company.js';
import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import { CONTRACT_TERMINATED } from '../models/Contract.js';
import AppError from '../utils/AppError.js';
import { quotaPaidAmount } from './statementSummary.service.js';
import { collectionLedger, contractPaid, siigoPaid, incompletePlans } from './collections.service.js';

/**
 * Plataforma › Salud de datos: what in a project's data keeps the figures from adding up, and the
 * fixes for it. Only the superadmin uses it; `diagnose` never writes and every fix runs as a dry run
 * unless asked otherwise, project by project, first in development.
 *
 * Fixes:
 * - migration_dates: payments made by the old automatic migration (one per paid quota, never
 *   approved by anyone) took the migration day as their date when the quota had none. They keep
 *   their money and lose the false date (`dateUnknown`); when the quota has its date, they take it.
 * - migration_pending: the pending payments that migration made for quotas that already held the
 *   money (partial payments). They are marked approved, as the quota already shows them.
 * - siigo_to_quotas: Siigo's money of 2024 and 2025 beyond what the quotas hold is put on the
 *   oldest unpaid quotas (initial first, then by number) as one approved payment with no known date,
 *   so the quotas, the arrears and the statement show the balance Siigo says. What no unpaid quota
 *   can take (a plan that doesn't reach the contract value) stays as Siigo money with no month;
 *   running the fix again once the plan is completed puts it on the new quotas.
 *
 * Plans that don't reach the contract value are not fixed here: they go to Pendientes, for the
 * people who can edit the plan.
 */

export const DATA_HEALTH_FIXES = ['migration_dates', 'migration_pending', 'siigo_to_quotas'];

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EXAMPLES = 5;

const toId = (id) => new mongoose.Types.ObjectId(String(id));
const round = (value) => Math.round(value || 0);

/** A payment the old migration made: one quota, no origin, never approved, rejected or edited by anyone. */
const isMigrationPayment = (p) => !p.source && !p.approvedAt && !p.approvedBy && !p.rejectedAt && !p.editedAt
  && p.quotaValue == null && Array.isArray(p.quotas) && p.quotas.length === 1;

const sameDay = (a, b) => a && b && Math.abs(new Date(a) - new Date(b)) < DAY_MS;

const projectOf = async (companyId) => {
  if (!mongoose.isValidObjectId(companyId)) throw new AppError('Proyecto no válido', 400);
  const company = await Company.findById(companyId).select('_id tenantId name').lean();
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};

/** Everything the diagnosis and the fixes read, once. */
const loadProject = async (companyId) => {
  const company = await projectOf(companyId);
  const scope = { tenantId: company.tenantId, companyId: company._id };
  const ledger = await collectionLedger(scope);
  const quotaById = new Map(ledger.quotas.map((q) => [String(q._id), q]));
  const payments = await PaymentAttempt.find({ companyId: company._id })
    .select('contractId quotas amount quotaValue status source approvedAt approvedBy rejectedAt editedAt fechaPago createdAt dateUnknown unappliedAmount')
    .lean();
  return { company, scope, ledger, quotaById, payments };
};

/** The migration's payments, sorted by what each needs. */
const migrationGroups = ({ payments, quotaById }) => {
  const groups = { falseDate: [], realDate: [], pendingApplied: [], pendingNotOnQuota: [] };
  for (const p of payments) {
    if (!isMigrationPayment(p)) continue;
    const quota = quotaById.get(String(p.quotas[0].quotaId));
    if (p.status === 'APROBADO') {
      if (p.dateUnknown) continue;
      if (quota?.paymentDate && sameDay(quota.paymentDate, p.fechaPago)) groups.realDate.push({ p, quota });
      else groups.falseDate.push({ p, quota });
    } else if (p.status === 'PENDIENTE') {
      // Approve it only when the quota already holds that money
      if (quota && quotaPaidAmount(quota) >= (p.amount || 0) && (p.amount || 0) > 0) groups.pendingApplied.push({ p, quota });
      else groups.pendingNotOnQuota.push({ p, quota });
    }
  }
  return groups;
};

/** Siigo money beyond the quotas, per contract in force. */
const siigoGaps = ({ ledger }) => ledger.contracts
  .filter((c) => c.status !== CONTRACT_TERMINATED)
  .map((contract) => {
    const quotas = ledger.quotasByContract.get(String(contract._id)) || [];
    const onQuotas = quotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0);
    return { contract, quotas, gap: siigoPaid(contract) - onQuotas };
  })
  .filter((row) => row.gap > 1);

const money = (rows, pick) => round(rows.reduce((sum, row) => sum + pick(row), 0));

/**
 * What keeps a project's figures from adding up, with counts and amounts (no buyer data). Never writes.
 */
export const diagnoseProject = async (companyId) => {
  const loaded = await loadProject(companyId);
  const { company, ledger, quotaById, payments } = loaded;
  const groups = migrationGroups(loaded);
  const gaps = siigoGaps(loaded);
  const incomplete = incompletePlans(ledger);

  // Plans whose quotas add up to more than the contract value
  const overPlanned = ledger.contracts.filter((c) => c.status !== CONTRACT_TERMINATED).map((contract) => {
    const quotas = (ledger.quotasByContract.get(String(contract._id)) || []).filter((q) => q.status !== QUOTA_CANCELLED);
    return { excess: quotas.reduce((sum, q) => sum + (q.value || 0), 0) - (contract.totalValue || 0) };
  }).filter((row) => row.excess > 1 && row.excess !== Infinity);

  // Approved payments pointing to quotas that no longer exist (a re-import recreates the quotas)
  const orphanParts = payments.filter((p) => p.status === 'APROBADO')
    .flatMap((p) => (p.quotas || []).filter((part) => part.amount > 0 && !quotaById.has(String(part.quotaId))));

  // Dates no real plan has (a year read wrong in an import): they break the arrears and the months
  const implausible = (d) => d && (new Date(d).getUTCFullYear() < 2000 || new Date(d).getUTCFullYear() > 2100);
  const badDates = ledger.quotas.filter((q) => implausible(q.dueDate) || implausible(q.paymentDate));

  // Money on quotas that no payment explains, with and without a date of its own
  const quotaOnly = ledger.entries.filter((e) => e.source === 'quota');

  // The ledger must add up to what the contracts paid; a difference means the rule is broken
  const ledgerTotal = ledger.entries.reduce((sum, e) => sum + e.amount, 0);
  const paidTotal = ledger.contracts.reduce((sum, c) => sum + contractPaid(c, ledger.quotasByContract.get(String(c._id)) || []), 0);

  return {
    project: { id: company._id, name: company.name },
    contracts: ledger.contracts.length,
    quotas: ledger.quotas.length,
    payments: payments.length,
    consistency: { ledgerTotal: round(ledgerTotal), paidTotal: round(paidTotal), difference: round(ledgerTotal - paidTotal) },
    migration: {
      falseDate: { count: groups.falseDate.length, amount: money(groups.falseDate, (r) => r.p.amount), fix: 'migration_dates',
        dates: [...new Set(groups.falseDate.map((r) => new Date(r.p.fechaPago).toISOString().slice(0, 10)))].slice(0, MAX_EXAMPLES) },
      realDate: { count: groups.realDate.length, amount: money(groups.realDate, (r) => r.p.amount), fix: 'migration_dates' },
      pendingApplied: { count: groups.pendingApplied.length, amount: money(groups.pendingApplied, (r) => r.p.amount), fix: 'migration_pending' },
      pendingNotOnQuota: { count: groups.pendingNotOnQuota.length, amount: money(groups.pendingNotOnQuota, (r) => r.p.amount), fix: null },
    },
    siigo: { contracts: gaps.length, amount: money(gaps, (r) => r.gap), fix: 'siigo_to_quotas' },
    quotaMoneyWithoutPayment: {
      dated: { quotas: quotaOnly.filter((e) => e.date).length, amount: money(quotaOnly.filter((e) => e.date), (e) => e.amount) },
      undated: { quotas: quotaOnly.filter((e) => !e.date).length, amount: money(quotaOnly.filter((e) => !e.date), (e) => e.amount) },
    },
    incompletePlans: { contracts: incomplete.length, missing: money(incomplete, (r) => r.missing), fix: 'pending' },
    overPlanned: { contracts: overPlanned.length, excess: money(overPlanned, (r) => r.excess), fix: null },
    orphanPaymentParts: { count: orphanParts.length, amount: money(orphanParts, (part) => part.amount), fix: null },
    implausibleDates: {
      quotas: badDates.length,
      contracts: new Set(badDates.map((q) => String(q.contract))).size,
      years: [...new Set(badDates.flatMap((q) => [q.dueDate, q.paymentDate]).filter(implausible).map((d) => new Date(d).getUTCFullYear()))].sort((x, y) => x - y).slice(0, MAX_EXAMPLES),
      fix: 'import',
    },
  };
};

/** How `amount` goes on the unpaid quotas of a contract, oldest first (initial first, then by number). */
const spreadOnQuotas = (quotas, amount) => {
  const unpaid = quotas
    .filter((q) => ['pendiente', 'mora'].includes(q.status) && (q.value || 0) > (q.amountPaid || 0))
    .sort((a, b) => (a.type === b.type ? (a.number || 0) - (b.number || 0) : (a.type === 'inicial' ? -1 : 1)));
  const parts = [];
  let left = amount;
  for (const q of unpaid) {
    if (left <= 0) break;
    const part = Math.min(left, q.value - (q.amountPaid || 0));
    parts.push({ quota: q, quotaId: q._id, amount: part });
    left -= part;
  }
  return { parts, left };
};

/** Puts the parts on their quotas: only the money and the state change (receipt, bank and date stay). */
const creditParts = async (parts, date) => {
  for (const { quota, amount } of parts) {
    const amountPaid = (quota.amountPaid || 0) + amount;
    await Quota.updateOne({ _id: quota._id }, {
      $set: {
        amountPaid,
        ...(amountPaid >= quota.value ? { status: 'pagado' } : {}),
        ...(quota.paymentDate ? {} : { paymentDate: date }),
      },
    });
  }
};

/**
 * Runs the chosen fixes on a project. Dry run by default: it says what would change and writes
 * nothing. Returns, per fix, how many records and how much money it touched.
 */
export const fixProject = async (companyId, { fixes = [], dryRun = true, userId } = {}) => {
  const unknown = fixes.filter((f) => !DATA_HEALTH_FIXES.includes(f));
  if (fixes.length === 0 || unknown.length > 0) {
    throw new AppError(`Elige qué corregir: ${DATA_HEALTH_FIXES.join(', ')}`, 400);
  }
  const loaded = await loadProject(companyId);
  const result = { project: { id: loaded.company._id, name: loaded.company.name }, dryRun, fixes: {} };

  if (fixes.includes('migration_dates')) {
    const groups = migrationGroups(loaded);
    if (!dryRun) {
      for (const { p, quota } of groups.falseDate) {
        // The quota's own date when it has one; otherwise the date is unknown
        const update = quota?.paymentDate
          ? { fechaPago: quota.paymentDate, source: 'migration' }
          : { dateUnknown: true, source: 'migration' };
        await PaymentAttempt.updateOne({ _id: p._id }, { $set: update });
      }
      await PaymentAttempt.updateMany({ _id: { $in: groups.realDate.map((r) => r.p._id) } }, { $set: { source: 'migration' } });
    }
    result.fixes.migration_dates = {
      undated: groups.falseDate.filter((r) => !r.quota?.paymentDate).length,
      redated: groups.falseDate.filter((r) => r.quota?.paymentDate).length,
      marked: groups.realDate.length,
      amount: money(groups.falseDate, (r) => r.p.amount),
    };
  }

  if (fixes.includes('migration_pending')) {
    const groups = migrationGroups(loaded);
    if (!dryRun && groups.pendingApplied.length > 0) {
      await PaymentAttempt.updateMany(
        { _id: { $in: groups.pendingApplied.map((r) => r.p._id) }, status: 'PENDIENTE' },
        {
          $set: {
            status: 'APROBADO',
            appliedToQuotas: true,
            source: 'migration',
            approvedBy: userId ? toId(userId) : undefined,
            approvedAt: new Date(),
            approvalNotes: 'Salud de datos: el abono ya estaba en la cuota (migración)',
          },
        },
      );
    }
    result.fixes.migration_pending = {
      approved: groups.pendingApplied.length,
      amount: money(groups.pendingApplied, (r) => r.p.amount),
      leftForReview: groups.pendingNotOnQuota.length,
    };
  }

  if (fixes.includes('siigo_to_quotas')) {
    const gaps = siigoGaps(loaded);
    let applied = 0;
    let unapplied = 0;
    for (const { contract, quotas, gap } of gaps) {
      // A known year, not a known day: the money counts in totals and in the arrears, not in a month
      const date = new Date(`${contract.recaudadoSiigo2025 ? 2025 : 2024}-12-31T12:00:00-05:00`);
      const { parts, left } = spreadOnQuotas(quotas, gap);
      const used = gap - left;
      applied += used;
      unapplied += left;
      if (dryRun || parts.length === 0) continue;
      // The payment first, then the quotas: a failure never leaves money on a quota without its payment
      await PaymentAttempt.create({
        tenantId: loaded.company.tenantId,
        companyId: loaded.company._id,
        contractId: contract._id,
        clientId: contract.client,
        quotas: parts.map(({ quotaId, amount }) => ({ quotaId, amount })),
        // Only what lands on quotas: the rest stays as Siigo money (no month) until the plan is
        // completed, and running this fix again puts it on the new quotas
        amount: used,
        paymentType: 'OTRO',
        banco: 'Siigo (años anteriores)',
        paymentMethod: 'Siigo',
        fechaPago: date,
        dateUnknown: true,
        observations: 'Recaudo registrado en Siigo 2024-2025, puesto en las cuotas por Salud de datos',
        status: 'APROBADO',
        appliedToQuotas: true,
        approvedBy: userId ? toId(userId) : undefined,
        approvedAt: new Date(),
        source: 'siigo',
      });
      await creditParts(parts, date);
    }
    result.fixes.siigo_to_quotas = { contracts: gaps.length, applied: round(applied), withoutQuotaToTake: round(unapplied) };
  }

  return result;
};
