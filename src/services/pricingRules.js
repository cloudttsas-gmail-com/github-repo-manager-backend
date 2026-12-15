/**
 * Operix plans per project (planes/2026-12-10-plantillas-operix-inmobiliarias.md, part 2): pure math,
 * no database. Money is in whole Colombian pesos, monthly, before IVA.
 *
 * A plan has a `base` that covers `includedUnits` active units of the project. Flat plans charge
 * `extraUnit` per unit above them. Tiered plans (Ciudadela, `tiers` set) charge the units above them in
 * tranches of `tiers.size`: tranche i (1, 2, …) costs per unit
 * max(floor, round to 1.000 of reference × (1 − discountPct/100)^i).
 * Each project pays its own base: units of two projects are never added up.
 */

import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE, businessTypeOf } from '../config/businessTypes.js';

export const DEFAULT_PRICING_PLANS = Object.freeze([
  { key: 'cimiento', name: 'Cimiento', order: 1, active: true, base: 490000, includedUnits: 30, extraUnit: 16000, executives: 3, users: 14 },
  { key: 'estructura', name: 'Estructura', order: 2, active: true, base: 1590000, includedUnits: 100, extraUnit: 14000, executives: 10, users: 21 },
  { key: 'torre', name: 'Torre', order: 3, active: true, base: 4200000, includedUnits: 300, extraUnit: 10000, executives: 25, users: 36 },
  {
    key: 'ciudadela', name: 'Ciudadela', order: 4, active: true, base: 9200000, includedUnits: 800, extraUnit: 0, executives: 25, users: 36,
    tiers: { size: 500, discountPct: 10, floor: 7000, reference: 10000 },
  },
].map((plan) => Object.freeze(plan)));

// How far crossover() looks for the unit count where one plan becomes cheaper than another
const CROSSOVER_LIMIT = 5000;

export const PRICING_MODES = ['auto', 'fixed'];
// Values a project can negotiate; floor only applies to tiered plans
export const CUSTOM_FIELDS = ['base', 'includedUnits', 'extraUnit', 'floor'];
const PLAN_NUMBER_FIELDS = ['base', 'includedUnits', 'extraUnit', 'executives', 'users', 'order'];
const TIER_FIELDS = ['size', 'discountPct', 'floor', 'reference'];

const roundToThousand = (value) => Math.round(value / 1000) * 1000;
const toUnits = (units) => Math.max(0, Math.floor(Number(units) || 0));
const isTiered = (plan) => Boolean(plan?.tiers && plan.tiers.size > 0);
const plainTiers = (tiers) => (tiers ? TIER_FIELDS.reduce((acc, f) => ({ ...acc, [f]: tiers[f] }), {}) : undefined);
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);
/** Plans of one product; a plan without the field is real estate. Each project is charged only with its own. */
export const plansFor = (plans, businessType) => (plans || []).filter((p) => businessTypeOf(p) === businessType);
const activePlans = (plans) => (plans || []).filter((p) => p.active !== false).sort(byOrder);

/**
 * The plan with the negotiated values of a project on top. In a tiered plan the negotiated extra unit
 * is the reference the tranches start from.
 */
export const withCustom = (plan, custom) => {
  if (!custom) return plan;
  const has = (field) => custom[field] !== undefined && custom[field] !== null;
  const merged = { ...plan, tiers: plainTiers(plan.tiers) };
  if (has('base')) merged.base = custom.base;
  if (has('includedUnits')) merged.includedUnits = custom.includedUnits;
  if (isTiered(plan)) {
    if (has('extraUnit')) merged.tiers.reference = custom.extraUnit;
    if (has('floor')) merged.tiers.floor = custom.floor;
  } else if (has('extraUnit')) {
    merged.extraUnit = custom.extraUnit;
  }
  return merged;
};

/** Per-unit price of tranche i (1, 2, …) of a tiered plan. */
export const tierRate = (tiers, i) => Math.max(tiers.floor, roundToThousand(tiers.reference * (1 - tiers.discountPct / 100) ** i));

/** Monthly cost of a plan for a number of active units. */
export const planCost = (plan, units) => {
  const u = toUnits(units);
  const extra = Math.max(0, u - plan.includedUnits);
  if (!isTiered(plan)) return plan.base + extra * plan.extraUnit;

  const { tiers } = plan;
  let total = plan.base;
  let left = extra;
  for (let i = 1; left > 0; i += 1) {
    const rate = tierRate(tiers, i);
    // Once the rate stops going down (the floor, or no discount) every remaining unit costs the same
    const count = rate === tiers.floor || !tiers.discountPct ? left : Math.min(left, tiers.size);
    total += count * rate;
    left -= count;
  }
  return total;
};

/**
 * Cheapest active plan for the units. A tiered plan (Ciudadela) is the plan from its included units
 * on, as in the demo (bestPlan); below them it is never chosen. Ties go to the lower order.
 */
export const bestPlan = (plans, units) => {
  const u = toUnits(units);
  const active = activePlans(plans);
  const tiered = active.filter((p) => isTiered(p) && u >= p.includedUnits);
  const candidates = tiered.length ? tiered : active.filter((p) => !isTiered(p));
  let best = null;
  let bestCost = Infinity;
  for (const plan of candidates) {
    const cost = planCost(plan, u);
    if (cost < bestCost) { best = plan; bestCost = cost; }
  }
  return best;
};

/** First unit count at which plan `to` costs less than plan `from`, or null up to CROSSOVER_LIMIT. */
export const crossover = (from, to, limit = CROSSOVER_LIMIT) => {
  for (let u = 1; u <= limit; u += 1) {
    if (planCost(to, u) < planCost(from, u)) return u;
  }
  return null;
};

/** Where each flat plan starts paying off against the previous one («Estructura conviene desde 99 u.»). */
export const crossovers = (plans) => {
  const flat = activePlans(plans).filter((p) => !isTiered(p));
  const result = [];
  for (let i = 1; i < flat.length; i += 1) {
    result.push({ from: flat[i - 1].key, to: flat[i].key, units: crossover(flat[i - 1], flat[i]) });
  }
  return result;
};

/** Cost of every active plan for the units and the one that pays off. */
export const quote = (plans, units) => {
  const u = toUnits(units);
  const best = bestPlan(plans, u);
  return {
    units: u,
    best: best?.key || null,
    plans: activePlans(plans).map((p) => ({
      key: p.key, name: p.name, cost: planCost(p, u), eligible: !isTiered(p) || u >= p.includedUnits,
    })),
  };
};

/** Plan a project is charged: the fixed one if it still exists and is active, otherwise the cheapest. */
export const effectivePlan = (plans, pricing, units) => {
  if (pricing?.mode === 'fixed' && pricing.planKey) {
    const fixed = (plans || []).find((p) => p.key === pricing.planKey && p.active !== false);
    if (fixed) return fixed;
  }
  return bestPlan(plans, units);
};

/**
 * What a project pays per month for its active units. Missing pricing is auto. Negotiated values
 * (`custom`) only apply to a fixed plan. `missingPlan` names a fixed plan that no longer exists.
 */
export const projectCharge = (plans, pricing, units) => {
  const u = toUnits(units);
  const fixedKey = pricing?.mode === 'fixed' ? pricing.planKey : null;
  const plan = effectivePlan(plans, pricing, u);
  if (!plan) return { mode: 'auto', planKey: null, planName: null, units: u, base: 0, extraUnits: 0, extraCost: 0, total: 0, custom: false };
  const isFixed = Boolean(fixedKey) && plan.key === fixedKey;
  const custom = isFixed && pricing.custom && CUSTOM_FIELDS.some((f) => pricing.custom[f] !== undefined && pricing.custom[f] !== null);
  const priced = custom ? withCustom(plan, pricing.custom) : plan;
  const total = planCost(priced, u);
  return {
    mode: isFixed ? 'fixed' : 'auto',
    planKey: plan.key,
    planName: plan.name,
    units: u,
    base: priced.base,
    includedUnits: priced.includedUnits,
    extraUnits: Math.max(0, u - priced.includedUnits),
    extraCost: total - priced.base,
    total,
    custom: Boolean(custom),
    ...(fixedKey && !isFixed && { missingPlan: fixedKey }),
  };
};

const isWholeAmount = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Checks the changes the superadmin makes to a plan. Returns { changes, errors }: `changes` only has the
 * fields whose value differs from the plan; tiers are returned whole.
 */
export const validatePlanChanges = (plan, body = {}) => {
  const changes = {};
  const errors = [];

  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 40) errors.push('El nombre del plan es obligatorio (máximo 40 caracteres)');
    else if (name !== plan.name) changes.name = name;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') errors.push('active debe ser verdadero o falso');
    else if (body.active !== (plan.active !== false)) changes.active = body.active;
  }
  for (const field of PLAN_NUMBER_FIELDS) {
    if (body[field] === undefined) continue;
    if (!isWholeAmount(body[field])) errors.push(`${field} debe ser un número entero mayor o igual a 0`);
    else if (body[field] !== plan[field]) changes[field] = body[field];
  }
  if (body.tiers !== undefined) {
    if (!isTiered(plan)) {
      errors.push('Este plan no tiene tramos');
    } else if (!body.tiers || typeof body.tiers !== 'object') {
      errors.push('tiers debe ser un objeto');
    } else {
      const tiers = plainTiers(plan.tiers);
      let changed = false;
      for (const field of TIER_FIELDS) {
        const value = body.tiers[field];
        if (value === undefined) continue;
        const valid = isWholeAmount(value)
          && (field !== 'size' || value > 0)
          && (field !== 'discountPct' || value < 100);
        if (!valid) errors.push(`tiers.${field} no es válido`);
        else if (value !== tiers[field]) { tiers[field] = value; changed = true; }
      }
      if (changed) changes.tiers = tiers;
    }
  }
  return { changes, errors };
};

const slugOf = (name) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Whether another plan of the product already has the name (ignoring case and accents). */
export const planNameTaken = (plans, businessType, name, exceptKey) => plansFor(plans, businessType)
  .some((p) => p.key !== exceptKey && slugOf(p.name) === slugOf(name));

/**
 * Checks a new plan. Returns { plan, errors }; `plans` are all the stored ones. The name is unique within
 * the product (ignoring case and accents); the key comes from it, with the `conjunto-` prefix for a
 * residential complex, and is unique in the whole collection. A new plan goes last in its product, active.
 */
export const validateNewPlan = (body = {}, plans = []) => {
  const errors = [];
  const businessType = body.businessType ?? DEFAULT_BUSINESS_TYPE;
  if (!BUSINESS_TYPES.includes(businessType)) return { plan: null, errors: ['El tipo de negocio no es válido'] };

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  let key = name && `${businessType === 'residential_complex' ? 'conjunto-' : ''}${slugOf(name)}`;
  if (!name || name.length > 40 || !slugOf(name)) {
    errors.push('El nombre del plan es obligatorio (máximo 40 caracteres)');
  } else if (planNameTaken(plans, businessType, name)) {
    errors.push('Ya existe un plan con ese nombre');
  } else {
    // The key is unique in the whole collection: another product's plan may already use it
    const base = key;
    for (let n = 2; plans.some((p) => p.key === key); n += 1) key = `${base}-${n}`;
  }

  const values = {};
  for (const field of PLAN_NUMBER_FIELDS.filter((f) => f !== 'order')) {
    // The prices and the included units are required (a missing extraUnit would mean free units); executives and users start at 0
    const value = body[field] === undefined && ['executives', 'users'].includes(field) ? 0 : body[field];
    if (!isWholeAmount(value)) errors.push(`${field} debe ser un número entero mayor o igual a 0`);
    else values[field] = value;
  }
  if (body.tiers !== undefined) errors.push('Un plan nuevo no tiene tramos');
  if (errors.length) return { plan: null, errors };

  const order = Math.max(0, ...plansFor(plans, businessType).map((p) => p.order ?? 0)) + 1;
  return { plan: { businessType, key, name, order, active: true, ...values }, errors };
};

/**
 * Checks the plan the superadmin assigns to a project. Returns { pricing, errors }; empty negotiated
 * values ('' or null) are dropped, and `floor` is only accepted in a tiered plan.
 */
export const validatePricing = (body = {}, plans = []) => {
  const errors = [];
  const mode = body.mode || 'auto';
  if (!PRICING_MODES.includes(mode)) return { pricing: null, errors: ['El modo debe ser auto o fixed'] };
  if (mode === 'auto') return { pricing: { mode: 'auto' }, errors };

  const plan = plans.find((p) => p.key === body.planKey && p.active !== false);
  if (!plan) return { pricing: null, errors: ['Elige un plan activo'] };

  const pricing = { mode: 'fixed', planKey: plan.key };
  const custom = {};
  for (const field of CUSTOM_FIELDS) {
    const value = body.custom?.[field];
    if (value === undefined || value === null || value === '') continue;
    if (field === 'floor' && !isTiered(plan)) { errors.push('El piso solo aplica a planes por tramos'); continue; }
    if (!isWholeAmount(value)) errors.push(`${field} debe ser un número entero mayor o igual a 0`);
    else custom[field] = value;
  }
  if (Object.keys(custom).length) pricing.custom = custom;
  return { pricing: errors.length ? null : pricing, errors };
};
