import {
  DEFAULT_PRICING_PLANS, planCost, bestPlan, crossover, crossovers, quote, projectCharge, effectivePlan,
  validatePlanChanges, validatePricing,
} from '../src/services/pricingRules.js';

// Operix plans per project (planes/2026-12-10-plantillas-operix-inmobiliarias.md, part 2): pure math
const PLANS = DEFAULT_PRICING_PLANS;
const plan = (key) => PLANS.find((p) => p.key === key);

describe('Pricing rules: plan cost', () => {
  it('charges the base while the units fit in the plan', () => {
    expect(planCost(plan('cimiento'), 0)).toBe(490000);
    expect(planCost(plan('cimiento'), 30)).toBe(490000);
    expect(planCost(plan('torre'), 300)).toBe(4200000);
  });

  it('adds each unit above the included ones (examples of the spec)', () => {
    expect(planCost(plan('cimiento'), 45)).toBe(730000);
    expect(planCost(plan('estructura'), 150)).toBe(2290000);
    expect(planCost(plan('torre'), 500)).toBe(6200000);
  });

  it('Ciudadela charges tranches of 500 units that go down 10 % to the floor', () => {
    expect(planCost(plan('ciudadela'), 800)).toBe(9200000);
    // 9.200.000 + 500 × 9.000 + 500 × 8.000 + 200 × 7.000. The spec's example says 19.150.000 because it
    // writes 8.100 for the second tranche, but its own rule rounds 10.000 × 0,9² to 1.000 (8.000), as the demo does
    expect(planCost(plan('ciudadela'), 2000)).toBe(19100000);
    expect(planCost(plan('ciudadela'), 801)).toBe(9209000);
    // Far past the floor every unit costs 7.000
    expect(planCost(plan('ciudadela'), 10000)).toBe(9200000 + 500 * 9000 + 500 * 8000 + 8200 * 7000);
  });

  it('never returns fractions of a peso and ignores negative or empty units', () => {
    expect(Number.isInteger(planCost(plan('ciudadela'), 1733))).toBe(true);
    expect(planCost(plan('cimiento'), -5)).toBe(490000);
    expect(planCost(plan('cimiento'), undefined)).toBe(490000);
  });
});

describe('Pricing rules: best plan and crossovers', () => {
  it('picks the cheapest plan for the units', () => {
    expect(bestPlan(PLANS, 10).key).toBe('cimiento');
    expect(bestPlan(PLANS, 98).key).toBe('cimiento');
    expect(bestPlan(PLANS, 99).key).toBe('estructura');
    expect(bestPlan(PLANS, 286).key).toBe('estructura');
    expect(bestPlan(PLANS, 287).key).toBe('torre');
    expect(bestPlan(PLANS, 799).key).toBe('torre');
  });

  it('Ciudadela from 800 units', () => {
    expect(bestPlan(PLANS, 800).key).toBe('ciudadela');
    expect(bestPlan(PLANS, 2000).key).toBe('ciudadela');
  });

  it('Estructura pays off from 99 units and Torre from 287', () => {
    expect(crossover(plan('cimiento'), plan('estructura'))).toBe(99);
    expect(crossover(plan('estructura'), plan('torre'))).toBe(287);
    expect(crossovers(PLANS)).toEqual([
      { from: 'cimiento', to: 'estructura', units: 99 },
      { from: 'estructura', to: 'torre', units: 287 },
    ]);
  });

  it('inactive plans are never chosen', () => {
    const withoutEstructura = PLANS.map((p) => (p.key === 'estructura' ? { ...p, active: false } : p));
    expect(bestPlan(withoutEstructura, 150).key).toBe('cimiento');
    expect(quote(withoutEstructura, 150).plans.map((p) => p.key)).not.toContain('estructura');
  });

  it('quotes every active plan and marks the best one', () => {
    const q = quote(PLANS, 150);
    expect(q.units).toBe(150);
    expect(q.best).toBe('estructura');
    expect(q.plans.find((p) => p.key === 'estructura').cost).toBe(2290000);
    expect(q.plans.find((p) => p.key === 'cimiento').cost).toBe(490000 + 120 * 16000);
  });
});

describe('Pricing rules: what a project pays', () => {
  it('missing pricing is auto: the cheapest plan for its active units', () => {
    const charge = projectCharge(PLANS, undefined, 45);
    expect(charge).toMatchObject({ mode: 'auto', planKey: 'cimiento', units: 45, base: 490000, extraUnits: 15, total: 730000, custom: false });
  });

  it('a fixed plan is charged even if another one is cheaper', () => {
    const charge = projectCharge(PLANS, { mode: 'fixed', planKey: 'torre' }, 45);
    expect(charge).toMatchObject({ mode: 'fixed', planKey: 'torre', total: 4200000, extraUnits: 0 });
  });

  it('honours the negotiated values of the project', () => {
    const custom = { base: 8000000, includedUnits: 1000, floor: 6000 };
    const charge = projectCharge(PLANS, { mode: 'fixed', planKey: 'ciudadela', custom }, 2000);
    // tranche 1 (1.001-1.500) at 9.000, tranche 2 (1.501-2.000) at 8.000
    expect(charge.total).toBe(8000000 + 500 * 9000 + 500 * 8000);
    expect(charge.custom).toBe(true);
    // In Ciudadela the negotiated extra unit is the reference the tranches start from
    const ref = projectCharge(PLANS, { mode: 'fixed', planKey: 'ciudadela', custom: { extraUnit: 12000 } }, 1300);
    expect(ref.total).toBe(9200000 + 500 * 11000);
    // A negotiated extra unit in a flat plan replaces its price
    expect(projectCharge(PLANS, { mode: 'fixed', planKey: 'cimiento', custom: { extraUnit: 10000 } }, 45).total).toBe(490000 + 15 * 10000);
  });

  it('auto ignores negotiated values, and a fixed plan that no longer exists falls back to auto', () => {
    expect(projectCharge(PLANS, { mode: 'auto', custom: { base: 1 } }, 45).total).toBe(730000);
    const gone = projectCharge(PLANS, { mode: 'fixed', planKey: 'nope' }, 45);
    expect(gone).toMatchObject({ mode: 'auto', planKey: 'cimiento', missingPlan: 'nope' });
    expect(effectivePlan(PLANS, { mode: 'fixed', planKey: 'torre' }, 10).key).toBe('torre');
  });
});

describe('Pricing rules: validation', () => {
  it('accepts whole non-negative pesos and units, and reports what changed', () => {
    const { changes, errors } = validatePlanChanges(plan('cimiento'), { base: 500000, includedUnits: 30, name: ' Cimiento ' });
    expect(errors).toEqual([]);
    expect(changes).toEqual({ base: 500000 });
  });

  it('refuses fractions, negatives, text and tiers in flat plans', () => {
    expect(validatePlanChanges(plan('cimiento'), { base: 10.5 }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('cimiento'), { extraUnit: -1 }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('cimiento'), { users: 'x' }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('cimiento'), { name: '' }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('cimiento'), { tiers: { floor: 1 } }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('ciudadela'), { tiers: { discountPct: 120 } }).errors).toHaveLength(1);
    expect(validatePlanChanges(plan('ciudadela'), { tiers: { size: 0 } }).errors).toHaveLength(1);
  });

  it('changes Ciudadela tiers field by field', () => {
    const { changes, errors } = validatePlanChanges(plan('ciudadela'), { tiers: { floor: 6500 } });
    expect(errors).toEqual([]);
    expect(changes).toEqual({ tiers: { ...plan('ciudadela').tiers, floor: 6500 } });
  });

  it('validates a project assignment', () => {
    expect(validatePricing({ mode: 'auto' }, PLANS)).toEqual({ pricing: { mode: 'auto' }, errors: [] });
    expect(validatePricing({ mode: 'fixed', planKey: 'torre' }, PLANS).pricing).toEqual({ mode: 'fixed', planKey: 'torre' });
    expect(validatePricing({ mode: 'fixed' }, PLANS).errors).toHaveLength(1);
    expect(validatePricing({ mode: 'fixed', planKey: 'nope' }, PLANS).errors).toHaveLength(1);
    expect(validatePricing({ mode: 'other' }, PLANS).errors).toHaveLength(1);
    const custom = validatePricing({ mode: 'fixed', planKey: 'ciudadela', custom: { base: 8000000, floor: null, extraUnit: '' } }, PLANS);
    expect(custom).toEqual({ pricing: { mode: 'fixed', planKey: 'ciudadela', custom: { base: 8000000 } }, errors: [] });
    expect(validatePricing({ mode: 'fixed', planKey: 'torre', custom: { floor: 5000 } }, PLANS).errors).toHaveLength(1);
    expect(validatePricing({ mode: 'fixed', planKey: 'ciudadela', custom: { base: -3 } }, PLANS).errors).toHaveLength(1);
  });
});
