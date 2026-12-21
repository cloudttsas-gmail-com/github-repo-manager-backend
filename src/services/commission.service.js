import CommissionPlan from '../models/CommissionPlan.js';
import Commission from '../models/Commission.js';
import Quota from '../models/Quota.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import Company from '../models/Company.js';
import UserCompany from '../models/UserCompany.js';
import { sendEmail } from '../utils/notifications.js';
import { isPlaceholderEmail } from '../utils/portalAccount.js';
import { sendCompanyNotice } from './whatsappTemplates.service.js';
import { stackForLog } from '../utils/logPrivacy.js';

const roundMoney = (n) => Math.round(n);

const activePlan = ({ tenantId, companyId }) => CommissionPlan.findOne({ tenantId, companyId, isActive: true })
  .sort({ createdAt: -1 });

/**
 * Creates the Commission for a contract based on the company's active plan.
 * - Plans with tiers: picks the tier matching the contract's initial quota
 *   percentage and materializes its milestones with exact amounts (Marbella case).
 * - Plans without tiers: totalAmount = baseValue (fixed) or % of the contract
 *   totalValue; split by milestone portions.
 * Returns the created Commission or null when there is no active plan / no match.
 */
export const buildCommissionForContract = async ({ contract, tenantId, companyId, plan: known }) => {
  // `plan`: the active plan, when the caller already read it for several contracts
  const plan = known || await activePlan({ tenantId, companyId });
  if (!plan) return null;

  const ciPct = contract.initialQuotaPercentage || 0;
  let totalAmount = 0;
  let installments = [];

  if (plan.tiers && plan.tiers.length > 0) {
    // Regla "30% o más de CI": se elige el rango con el mayor initialQuotaPercentage
    // que NO supere el CI del contrato (ej. CI 35% cae en el rango de 30%).
    const tier = [...plan.tiers]
      .filter((t) => (t.initialQuotaPercentage || 0) <= ciPct)
      .sort((a, b) => (b.initialQuotaPercentage || 0) - (a.initialQuotaPercentage || 0))[0];

    if (!tier || !tier.milestones || tier.milestones.length === 0) {
      console.warn(`[COMMISSION] Plan "${plan.name}" sin rango aplicable para CI ${ciPct}%. No se crea comisión.`);
      return null;
    }

    totalAmount = tier.milestones.reduce((sum, m) => sum + (m.amount || 0), 0);
    installments = tier.milestones.map((m) => ({
      milestoneKey: m.key,
      quotaNumber: m.quotaNumber,
      amount: m.amount || 0,
      status: 'PENDING',
    }));
  } else if (plan.milestones && plan.milestones.length > 0) {
    const base = plan.baseType === 'fixed'
      ? plan.baseValue
      : roundMoney((contract.totalValue || 0) * (plan.baseValue / 100));
    totalAmount = base;
    installments = plan.milestones.map((m) => ({
      milestoneKey: m.key,
      quotaNumber: m.quotaNumber,
      amount: roundMoney(base * (m.portion || 0)),
      status: 'PENDING',
    }));
  } else {
    console.warn(`[COMMISSION] Plan "${plan.name}" sin rangos ni hitos. No se crea comisión.`);
    return null;
  }

  return Commission.create({
    tenantId,
    companyId,
    planId: plan._id,
    contractId: contract._id,
    sellerId: contract.sellerId,
    initialQuotaPercentage: ciPct,
    totalAmount,
    installments,
  });
};

/**
 * Evaluates commission milestones for a contract after payments are approved.
 * - INITIAL_QUOTA: activates when ALL initial quotas of the contract are paid.
 * - QUOTA_NUMBER N: activates when the normal quota #N is paid.
 * Newly activated installments go PENDING → AVAILABLE and the seller is notified.
 * Returns the list of activated installments.
 */
export const evaluateCommissionMilestones = async ({ contractId, tenantId, companyId }) => {
  const commission = await Commission.findOne({ contractId, tenantId, companyId });
  if (!commission) return [];

  const quotas = await Quota.find({ contract: contractId, tenantId, companyId });

  const initialQuotas = quotas.filter((q) => q.type === 'inicial');
  const initialQuotasPaid = initialQuotas.length > 0 && initialQuotas.every((q) => q.status === 'pagado');
  const paidNormalNumbers = new Set(
    quotas
      .filter((q) => q.type === 'normal' && q.status === 'pagado')
      .map((q) => q.number)
  );

  const activated = [];
  let changed = false;

  for (const installment of commission.installments) {
    if (installment.status !== 'PENDING') continue;

    let shouldActivate = false;
    if (installment.milestoneKey === 'INITIAL_QUOTA') {
      shouldActivate = initialQuotasPaid;
    } else if (installment.milestoneKey === 'QUOTA_NUMBER') {
      shouldActivate = paidNormalNumbers.has(installment.quotaNumber);
    }

    if (shouldActivate) {
      installment.status = 'AVAILABLE';
      changed = true;
      activated.push({
        milestoneKey: installment.milestoneKey,
        quotaNumber: installment.quotaNumber,
        amount: installment.amount,
      });
    }
  }

  if (changed) {
    await commission.save();
    await notifySellerCommissionAvailable(commission, activated);
  }

  return activated;
};

/**
 * Takes back commission installments whose milestone a rejected or edited payment no longer meets.
 * Only milestones tied to the quotas that payment had reached are checked, so contracts with older
 * or imported data are left as they were.
 * - AVAILABLE (not filed yet) goes back to PENDING and is activated again when the quota is paid.
 * - FILED and APPROVED are not changed: they are returned in toReview for someone to decide.
 * - PAID and REJECTED are never touched.
 */
export const revokeUnmetCommissionMilestones = async ({ contractId, tenantId, companyId, revertedQuotaIds = [] }) => {
  const result = { revoked: [], toReview: [] };
  if (!revertedQuotaIds.length) return result;
  const commission = await Commission.findOne({ contractId, tenantId, companyId });
  if (!commission) return result;

  const quotas = await Quota.find({ contract: contractId, tenantId, companyId });
  const reverted = new Set(revertedQuotaIds.map((id) => id.toString()));
  const touched = quotas.filter((q) => reverted.has(q._id.toString()));
  if (!touched.length) return result;

  const initialQuotas = quotas.filter((q) => q.type === 'inicial');
  const initialTouched = touched.some((q) => q.type === 'inicial');
  const initialUnmet = initialTouched && !initialQuotas.every((q) => q.status === 'pagado');
  const unmetNormalNumbers = new Set(
    touched.filter((q) => q.type === 'normal' && q.status !== 'pagado').map((q) => q.number),
  );

  let changed = false;
  for (const installment of commission.installments) {
    const unmet = installment.milestoneKey === 'INITIAL_QUOTA'
      ? initialUnmet
      : installment.milestoneKey === 'QUOTA_NUMBER' && unmetNormalNumbers.has(installment.quotaNumber);
    if (!unmet) continue;

    const entry = {
      milestoneKey: installment.milestoneKey,
      quotaNumber: installment.quotaNumber,
      amount: installment.amount,
      status: installment.status,
    };
    if (installment.status === 'AVAILABLE') {
      installment.status = 'PENDING';
      changed = true;
      result.revoked.push(entry);
    } else if (['FILED', 'APPROVED'].includes(installment.status)) {
      result.toReview.push(entry);
    }
  }

  if (changed) await commission.save();
  return result;
};

/** Warning when the seller was linked but its commission could not be updated. */
export const SELLER_COMMISSION_FAILED = 'El asesor quedó en el contrato, pero la comisión no se pudo actualizar. Revísala en Comisiones.';

/** Warning when the commission keeps the previous seller because some installment was already filed. */
export const COMMISSION_KEPT_WARNING = 'La comisión de este contrato ya tiene cuotas radicadas, aprobadas o pagadas y sigue a nombre del asesor anterior.';

/**
 * Brings a contract's commission in line with the seller just linked to it («Vincular asesor» and
 * «Actualizar columnas»): without a commission one is created from the active plan; one with nothing
 * filed yet follows the new seller; one with installments filed, approved or paid stays with the
 * previous seller and the warning says so. Then the milestones already met are evaluated.
 * @returns {Promise<string|null>} COMMISSION_KEPT_WARNING or null
 */
export const syncCommissionSeller = async ({ contract, sellerId, tenantId, companyId }) => {
  let warning = null;
  const existing = await Commission.findOne({ contractId: contract._id, tenantId, companyId });
  if (!existing) {
    await buildCommissionForContract({ contract, tenantId, companyId });
  } else if (String(existing.sellerId) !== String(sellerId)
    && existing.installments.every((i) => ['PENDING', 'AVAILABLE'].includes(i.status))) {
    // Nothing filed yet: the commission follows the contract's new seller
    existing.sellerId = sellerId;
    await existing.save();
  } else if (String(existing.sellerId) !== String(sellerId)) {
    warning = COMMISSION_KEPT_WARNING;
  }
  await evaluateCommissionMilestones({ contractId: contract._id, tenantId, companyId });
  return warning;
};

/**
 * The contracts of some commissions that have a pending installment whose milestone is already met.
 * Asked once for the whole project; `evaluateCommissionMilestones` checks each one again and applies it.
 */
const contractsWithMetMilestones = async (commissions) => {
  const waiting = commissions.filter((c) => c.installments.some((i) => i.status === 'PENDING'));
  if (!waiting.length) return [];
  const numbers = [...new Set(waiting.flatMap((c) => c.installments
    .filter((i) => i.status === 'PENDING' && i.milestoneKey === 'QUOTA_NUMBER').map((i) => i.quotaNumber)))];
  const paid = { $eq: ['$status', 'pagado'] };
  const rows = await Quota.aggregate([
    { $match: { contract: { $in: waiting.map((c) => c.contractId) }, $or: [{ type: 'inicial' }, { status: 'pagado', number: { $in: numbers } }] } },
    {
      $group: {
        _id: '$contract',
        initial: { $sum: { $cond: [{ $eq: ['$type', 'inicial'] }, 1, 0] } },
        initialPaid: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'inicial'] }, paid] }, 1, 0] } },
        paidNumbers: { $addToSet: { $cond: [{ $and: [{ $ne: ['$type', 'inicial'] }, paid] }, '$number', null] } },
      },
    },
  ]);
  const stateOf = new Map(rows.map((row) => [String(row._id), row]));
  return waiting.filter(({ contractId, installments }) => {
    const state = stateOf.get(String(contractId));
    return state && installments.some((i) => i.status === 'PENDING' && (i.milestoneKey === 'INITIAL_QUOTA'
      ? state.initial > 0 && state.initial === state.initialPaid
      : state.paidNumbers.includes(i.quotaNumber)));
  }).map((c) => c.contractId);
};

/**
 * Synchronizes commissions retroactively for all existing contracts with a seller
 * that do not have a commission generated yet or need milestone evaluation. The list of commissions
 * runs it on every visit, so it only goes contract by contract where there is something to write.
 */
export const syncRetroactiveCommissions = async ({ tenantId, companyId }) => {
  const Contract = (await import('../models/Contract.js')).default;
  const contracts = await Contract.find({
    tenantId,
    companyId,
    sellerId: { $exists: true, $ne: null },
    // A terminated contract (desistimiento) gets no new commission
    status: { $ne: 'TERMINADO' },
  }).select('_id sellerId totalValue initialQuotaPercentage').lean();
  const existing = await Commission.find({ tenantId, companyId, contractId: { $in: contracts.map((c) => c._id) } })
    .select('contractId installments.status installments.milestoneKey installments.quotaNumber').lean();

  const withCommission = new Set(existing.map((c) => String(c.contractId)));
  const missing = contracts.filter((c) => !withCommission.has(String(c._id)));
  const plan = missing.length ? await activePlan({ tenantId, companyId }) : null;
  const created = [];
  if (plan) {
    for (const contract of missing) {
      const commission = await buildCommissionForContract({ contract, tenantId, companyId, plan });
      if (commission) created.push(commission);
    }
  }

  const commissions = [...existing, ...created];
  for (const contractId of await contractsWithMetMilestones(commissions)) {
    await evaluateCommissionMilestones({ contractId, tenantId, companyId });
  }

  return { createdCount: created.length, evaluatedCount: commissions.length, totalContracts: contracts.length };
};

/**
 * A commission notice to someone of the team by WhatsApp, from the project's number with the
 * `operix_aviso_comision` template: Meta drops free text outside the 24-hour window. `detail` is
 * the news in one lowercase sentence without a final period.
 */
export const sendTeamCommissionNotice = async ({ companyId, account, detail }) => {
  // The template needs the sentence: never send it with an empty one
  if (!account?.phone || !detail) return null;
  const company = await Company.findById(companyId);
  if (!company) return null;
  return sendCompanyNotice({ company, to: account.phone, notice: 'aviso_comision', values: { name: account.fullName, detail } });
};

/** The accountants of a project (contador, auxiliar contable) who are active, with their account. */
export const projectAccountants = async ({ tenantId, companyId }) => {
  const memberships = await UserCompany.find({ tenantId, companyId, role: { $in: ['contador', 'auxiliar_contable'] } }).select('userId').lean();
  if (!memberships.length) return [];
  return User.find({ _id: { $in: memberships.map((m) => m.userId) }, tenantId, status: 'active' })
    .populate({ path: 'accountId', select: 'fullName email phone' });
};

const notifySellerCommissionAvailable = async (commission, activated) => {
  try {
    const seller = await User.findById(commission.sellerId).populate({
      path: 'accountId',
      select: 'fullName email phone',
    });
    if (!seller?.accountId) return;

    const total = activated.reduce((s, a) => s + a.amount, 0);
    const message = `Hola ${seller.accountId.fullName}, ¡buenas noticias! Ya tienes una comisión disponible por $${total.toLocaleString('es-CO')}. Radica tu cuenta de cobro desde el sistema para gestionar su pago.`;

    // A profile without access has an internal placeholder email: nothing to send there
    if (seller.accountId.email && !isPlaceholderEmail(seller.accountId.email)) {
      await sendEmail(seller.accountId.email, 'Comisión disponible - Radica tu cuenta de cobro', `<p>${message}</p>`);
    }
    await sendTeamCommissionNotice({
      companyId: commission.companyId,
      account: seller.accountId,
      detail: `ya tienes una comisión disponible por $${total.toLocaleString('es-CO')}; radica tu cuenta de cobro para gestionar su pago`,
    });
  } catch (error) {
    console.error('[COMMISSION] Error notificando comisión disponible:', stackForLog(error));
  }
};

