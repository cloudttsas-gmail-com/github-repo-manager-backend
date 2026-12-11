import AppError from '../utils/AppError.js';
import Tenant from '../models/Tenant.js';
import Company from '../models/Company.js';

/**
 * What an agency charges for financing and for arrears. The agency (Tenant) holds the defaults and
 * each project (Company) may change any field; both store only the fields they set. A sale keeps a
 * copy in the contract. Phase 1 only stores it: nothing is charged yet.
 * Spec: planes/2026-12-08-intereses-financiacion-mora.md, 5.3.
 */

export const INTEREST_DEFAULTS = Object.freeze({
  late: Object.freeze({
    enabled: false,
    rateMode: 'maxLegal',
    rateEA: null,
    rateMonthly: null,
    // actual365: daily rate equivalent to the E.A. one · monthly30: monthly rate ÷ 30 per calendar day
    dayBasis: 'actual365',
    // A quota due on a Sunday or holiday is late only after the next business day
    shiftNonBusinessDue: true,
    // 'dueDate' or the YYYY-MM-DD day arrears start to count on quotas already due
    startsOn: 'dueDate',
    graceDays: 0,
    graceMode: 'fromDueDate',
    onInitialQuota: false,
  }),
  default: Object.freeze({ afterDays: 90, penaltyText: '' }),
  financing: Object.freeze({ method: 'none', rateEA: null, ratePerQuota: null }),
});

// A rate this close to usury may go over it next month, when the rate is published again
const NEAR_USURY_POINTS = 1;
const PENALTY_TEXT_MAX = 300;
const REFERENCE_QUOTAS = 12;

const plain = (value) => (value && typeof value.toObject === 'function' ? value.toObject() : value) || {};

/** The policy in force: each field from the project, else the agency, else Operix. */
export const resolveInterestPolicy = (tenantPolicy, companyPolicy) => {
  const agency = plain(tenantPolicy);
  const project = plain(companyPolicy);
  const out = {};
  for (const [group, fields] of Object.entries(INTEREST_DEFAULTS)) {
    out[group] = {};
    for (const [field, fallback] of Object.entries(fields)) {
      const own = project[group]?.[field];
      const inherited = agency[group]?.[field];
      out[group][field] = own !== undefined && own !== null ? own : (inherited !== undefined && inherited !== null ? inherited : fallback);
    }
  }
  return out;
};

/**
 * Effective annual rate of charging `ratePerQuota` % on each quota: the internal rate of return of
 * `quotas` monthly quotas of (1 + r) over a capital of `quotas`, by bisection. 2 decimals.
 */
export const flatOnQuotaEA = (ratePerQuota, quotas = REFERENCE_QUOTAS) => {
  const payment = 1 + ratePerQuota / 100;
  const presentValue = (i) => (i === 0 ? payment * quotas : payment * (1 - (1 + i) ** -quotas) / i);
  let low = 0;
  let high = 1;
  for (let step = 0; step < 100; step += 1) {
    const mid = (low + high) / 2;
    if (presentValue(mid) > quotas) low = mid; else high = mid;
  }
  return Math.round(((1 + low) ** 12 - 1) * 10000) / 100;
};

const fail = (message, status = 400) => { throw new AppError(message, status); };
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const percent = (value) => `${String(value).replace('.', ',')} %`;
const isDay = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const bogotaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

/** E.A. rate, in percent with 2 decimals, equivalent to a monthly one: (1 + m)^12 − 1. */
export const monthlyToEA = (monthly) => Math.round(((1 + monthly / 100) ** 12 - 1) * 10000) / 100;

// Checks one field and returns its clean value; null clears it (the field inherits again)
const FIELD_RULES = {
  late: {
    enabled: (v) => (typeof v === 'boolean' ? v : fail('Indica si se cobran intereses de mora.')),
    rateMode: (v) => (['maxLegal', 'fixed', 'fixedMonthly'].includes(v) ? v : fail('La tasa de mora es la máxima legal, una fija efectiva anual o una fija mensual.')),
    rateEA: (v) => (isNumber(Number(v)) && Number(v) > 0 && Number(v) < 100 ? Number(v) : fail('La tasa de mora debe ser un porcentaje E.A. mayor que 0.')),
    rateMonthly: (v) => (isNumber(Number(v)) && Number(v) > 0 && Number(v) < 10 && v !== '' ? Number(v) : fail('La tasa de mora mensual debe ser un porcentaje mayor que 0 y menor que 10.')),
    dayBasis: (v) => (['actual365', 'monthly30'].includes(v) ? v : fail('Elige cómo se cuentan los días de mora.')),
    shiftNonBusinessDue: (v) => (typeof v === 'boolean' ? v : fail('Indica si una cuota que vence en domingo o festivo tiene mora solo después del día hábil siguiente.')),
    startsOn: (v) => (v === 'dueDate' || isDay(v) ? v : fail('Indica desde qué fecha se cobra la mora (AAAA-MM-DD) o «desde el vencimiento».')),
    graceDays: (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 365 && v !== '' ? Number(v) : fail('Los días de gracia deben ser un número entero entre 0 y 365.')),
    graceMode: (v) => (['fromDueDate', 'fromGraceEnd'].includes(v) ? v : fail('Elige desde cuándo se cobra la mora después de la gracia.')),
    onInitialQuota: (v) => (typeof v === 'boolean' ? v : fail('Indica si la cuota inicial causa mora.')),
  },
  default: {
    afterDays: (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 3650 && v !== '' ? Number(v) : fail('Los días de mora para el incumplimiento deben estar entre 1 y 3650.')),
    penaltyText: (v) => {
      const text = String(v ?? '').trim();
      return text.length <= PENALTY_TEXT_MAX ? text : fail(`La cláusula penal admite hasta ${PENALTY_TEXT_MAX} caracteres.`);
    },
  },
  financing: {
    method: (v) => (['none', 'french', 'german', 'flatOnQuota'].includes(v) ? v : fail('Elige cómo se cobra la financiación.')),
    rateEA: (v) => (isNumber(Number(v)) && Number(v) > 0 && Number(v) < 100 ? Number(v) : fail('La tasa de financiación debe ser un porcentaje E.A. mayor que 0.')),
    ratePerQuota: (v) => (isNumber(Number(v)) && Number(v) > 0 && Number(v) <= 100 ? Number(v) : fail('El porcentaje sobre cada cuota debe ser mayor que 0 y hasta 100.')),
  },
};

/**
 * Checks a change sent from Configuración. `stored` is what this scope already has, `base` the
 * agency policy when the scope is a project, `usuryEA` the usury in force (null if unknown).
 * Returns { policy (to store), effective, warnings }; throws an AppError on the first wrong field.
 */
export const validateInterestPolicy = (input = {}, { stored = {}, base = {}, usuryEA = null, today = bogotaToday() } = {}) => {
  const next = JSON.parse(JSON.stringify(plain(stored)));
  const wasOn = resolveInterestPolicy(base, next).late.enabled;
  for (const [group, value] of Object.entries(input || {})) {
    // Own keys only: «__proto__» or «constructor» must never reach the prototype
    if (!Object.hasOwn(FIELD_RULES, group)) fail(`No se reconoce «${group}» en la política de intereses.`);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('La política de intereses no tiene el formato esperado.');
    for (const [field, raw] of Object.entries(value)) {
      if (!Object.hasOwn(FIELD_RULES[group], field)) fail(`No se reconoce «${field}» en la política de intereses.`);
      next[group] = next[group] || {};
      if (raw === null) delete next[group][field];
      else next[group][field] = FIELD_RULES[group][field](raw);
    }
    if (next[group] && Object.keys(next[group]).length === 0) delete next[group];
  }

  // Turning arrears on does not charge months the buyer never saw: they count from today unless
  // the change chooses where they start
  if (!wasOn && resolveInterestPolicy(base, next).late.enabled && input?.late?.startsOn === undefined && next.late?.startsOn === undefined) {
    next.late = { ...next.late, startsOn: today };
  }

  const effective = resolveInterestPolicy(base, next);
  const warnings = [];
  const capped = (rate, label) => {
    if (!isNumber(usuryEA)) fail('Todavía no hay tasa de usura cargada; no se puede guardar una tasa.', 409);
    if (rate > usuryEA) fail(`${label} (${percent(rate)} E.A.) pasa la usura vigente (${percent(usuryEA)} E.A.).`);
    if (usuryEA - rate < NEAR_USURY_POINTS) warnings.push(`${label} (${percent(rate)} E.A.) queda a menos de ${NEAR_USURY_POINTS} punto de la usura (${percent(usuryEA)} E.A.): si la usura baja, puede pasarla.`);
  };

  const { late, financing } = effective;
  if (late.rateMode === 'fixed') {
    if (!isNumber(late.rateEA)) fail('Indica la tasa de mora fija.');
    capped(late.rateEA, 'La tasa de mora');
  }
  if (late.rateMode === 'fixedMonthly') {
    if (!isNumber(late.rateMonthly)) fail('Indica la tasa mensual de mora.');
    capped(monthlyToEA(late.rateMonthly), `La tasa de mora del ${percent(late.rateMonthly)} mensual`);
  }
  if (['french', 'german'].includes(financing.method)) {
    if (!isNumber(financing.rateEA)) fail('Indica la tasa de financiación.');
    capped(financing.rateEA, 'La tasa de financiación');
  }
  if (financing.method === 'flatOnQuota') {
    if (!isNumber(financing.ratePerQuota)) fail('Indica el porcentaje sobre cada cuota.');
    capped(flatOnQuotaEA(financing.ratePerQuota), `La tasa equivalente al ${percent(financing.ratePerQuota)} sobre cada cuota`);
  }
  return { policy: next, effective, warnings };
};

/** The policy in force in a project, read from its agency and the project itself. */
export const interestPolicyOf = async (tenantId, companyId) => {
  const [tenant, company] = await Promise.all([
    Tenant.findById(tenantId).select('interestPolicy').lean(),
    Company.findOne({ _id: companyId, tenantId }).select('interestPolicy').lean(),
  ]);
  return resolveInterestPolicy(tenant?.interestPolicy, company?.interestPolicy);
};
