import AppError from '../utils/AppError.js';
import { QUOTA_CANCELLED } from '../models/Quota.js';
import { overdueCutoff } from '../utils/businessDays.js';
import { graceRules } from './businessCalendar.service.js';

/**
 * The seller bonus ("el vendedor otorga al comprador un bono de $1.000.000") is a discount on the
 * financing plan, applied to something specific. It lowers the value of the quotas it reaches (and so
 * the value of the contract); every other quota keeps its agreed value. Each quota keeps the part of
 * the bonus it took in `bonusDiscount`, so the agreed value is always value + bonusDiscount.
 */
export const BONUS_TARGETS = {
  firstQuota: 'Primera cuota mensual',
  initialBalance: 'Saldo de la cuota inicial',
  quota: 'Una cuota elegida',
  lastQuotas: 'Últimas cuotas',
  other: 'Otro concepto (solo se anota)',
};

const money = (v) => `$${Math.round(v).toLocaleString('es-CO')}`;
const quotaLabel = (q) => (q.type === 'inicial' ? `cuota inicial #${q.number}` : `cuota #${q.number}`);

/**
 * Validates the bonus of a request. `undefined` means "keep the contract's bonus", `null` means "no bonus".
 */
export const normalizePlanBonus = (input) => {
  if (input === undefined || input === null) return input;
  if (typeof input !== 'object') throw new AppError('El bono no es válido', 400);
  const value = Number(input.value);
  if (!(Number.isFinite(value) && value > 0)) throw new AppError('El valor del bono debe ser un número mayor a 0', 400);
  const target = String(input.target || '');
  if (!BONUS_TARGETS[target]) throw new AppError('Elige a qué se aplica el bono', 400);
  const reference = String(input.reference || '').trim();
  if (!reference) throw new AppError('Escribe la cláusula o la campaña del bono', 400);
  const bonus = { value: Math.round(value), target, reference };
  // The user confirmed that the contract value does not already discount a bonus of the sale or the import
  if (input.confirmPriorBonus === true) bonus.confirmPriorBonus = true;
  if (target === 'quota') {
    const number = Number(input.quota?.number);
    if (!Number.isInteger(number) || number < 1) throw new AppError('Elige la cuota a la que se aplica el bono', 400);
    bonus.quota = { type: input.quota?.type === 'inicial' ? 'inicial' : 'normal', number };
  }
  return bonus;
};

/** The status a quota has for its amount paid: paid, or pending / overdue by its due date. */
export const statusForAmount = (quota, companyId) => {
  if (quota.status === QUOTA_CANCELLED) return QUOTA_CANCELLED;
  if ((quota.amountPaid || 0) >= (quota.value || 0)) return 'pagado';
  return quota.dueDate && quota.dueDate < overdueCutoff(new Date(), graceRules(companyId)) ? 'mora' : 'pendiente';
};

/**
 * Takes a bonus discount off a quota (in memory): the quota goes back to its agreed value.
 * Returns whether it changed.
 */
export const restoreBonusDiscount = (quota, companyId) => {
  const discount = Number(quota.bonusDiscount) || 0;
  if (!discount) return false;
  quota.value = (Number(quota.value) || 0) + discount;
  quota.bonusDiscount = undefined;
  quota.bonusNote = undefined;
  quota.status = statusForAmount(quota, companyId);
  return true;
};

const ordered = (quotas) => [...quotas].sort((a, b) => (
  a.type === b.type ? a.number - b.number : (a.type === 'inicial' ? -1 : 1)
));

/** The quotas the bonus reaches, in the order it fills them. */
const targetsOf = (quotas, bonus) => {
  const price = ordered(quotas.filter((q) => !q.concept && q.status !== QUOTA_CANCELLED));
  const normal = price.filter((q) => q.type === 'normal');
  switch (bonus.target) {
  case 'firstQuota': return normal;
  case 'initialBalance': return price.filter((q) => q.type === 'inicial');
  case 'lastQuotas': return [...normal].reverse();
  case 'quota': {
    const chosen = price.find((q) => q.type === bonus.quota.type && q.number === bonus.quota.number);
    if (!chosen) throw new AppError(`La ${quotaLabel(bonus.quota)} no está en el plan: elige otra cuota para el bono`, 400);
    return [chosen];
  }
  default: return [];
  }
};

/**
 * Applies the bonus to the plan's quotas (in memory): each quota it reaches is lowered by what it still
 * owed, up to the bonus. A quota the bonus settles is paid. Never lowers a quota below what it received.
 * Returns the parts applied ({ quota, amount }). Throws when the target cannot take the whole bonus.
 */
export const applyPlanBonus = ({ quotas, bonus, companyId }) => {
  if (!bonus || bonus.target === 'other') return [];
  const note = `Bono del vendedor: ${bonus.reference}`;
  const targets = targetsOf(quotas, bonus);
  const available = targets.reduce((acc, q) => acc + Math.max(0, (q.value || 0) - (q.amountPaid || 0)), 0);
  if (available < bonus.value) {
    throw new AppError(`El bono de ${money(bonus.value)} es mayor que lo que queda por pagar en ${BONUS_TARGETS[bonus.target].toLowerCase()} (${money(available)}): revisa el valor o elige a qué se aplica`, 400);
  }

  let remaining = bonus.value;
  const applied = [];
  for (const quota of targets) {
    if (remaining <= 0) break;
    const part = Math.min(remaining, Math.max(0, (quota.value || 0) - (quota.amountPaid || 0)));
    if (part <= 0) continue;
    quota.value -= part;
    quota.bonusDiscount = (Number(quota.bonusDiscount) || 0) + part;
    quota.bonusNote = note;
    quota.status = statusForAmount(quota, companyId);
    applied.push({ quota, amount: part });
    remaining -= part;
  }
  return applied;
};

/**
 * A sale in Operix takes a catalog bonus off the total, and the import keeps BONO / VALOR BONO: such a
 * contract value may already be net. Applying a bonus on its plan could discount it twice, so the first
 * time the user has to confirm it (409 with the bonus the contract already has).
 */
export const assertNoPriorBonus = (contract, bonus) => {
  if (!bonus || bonus.target === 'other' || bonus.confirmPriorBonus) return;
  if (contract.planBonus?.value) return;
  const value = Number(contract.bonusValue) || 0;
  if (!(value > 0)) return;
  const name = contract.bonus || '';
  throw new AppError(
    `Este contrato ya registra un bono${name ? ` («${name}»)` : ''} de ${money(value)} desde la venta o la importación. Si el valor del contrato ya lo descuenta, aplicarlo en el plan lo descontaría dos veces: confirma que el valor del contrato no lo incluye`,
    409,
    { priorBonus: { name, value } },
  );
};
