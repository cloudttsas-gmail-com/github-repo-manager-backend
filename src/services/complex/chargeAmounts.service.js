import { isBusinessDay } from '../../utils/businessDays.js';
import { BILLABLE_KINDS } from './units.service.js';

/**
 * What each unit pays for a charge concept in a month. Pure functions: they take the concept and the
 * units as plain objects (documents or lean) and never touch the database. All money is whole pesos.
 * Months are 'YYYY-MM' and days 'YYYY-MM-DD' of Bogotá.
 */

const idOf = (value) => String(value?._id ?? value);
const norm = (value) => String(value ?? '').trim().toLowerCase();
const listOf = (value) => (Array.isArray(value) ? value : []);

const monthIndex = (period) => {
  const [y, m] = period.split('-').map(Number);
  return y * 12 + (m - 1);
};
const pad = (n) => String(n).padStart(2, '0');
const daysInMonth = (period) => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

// Same order as the units list: block, then number, numbers compared by value ('102' before '1012')
const unitOrder = (a, b) => String(a.block ?? '').localeCompare(String(b.block ?? ''), 'en', { sensitivity: 'base', numeric: true })
  || String(a.number ?? '').localeCompare(String(b.number ?? ''), 'en', { sensitivity: 'base', numeric: true });

/**
 * Units a concept applies to: active ones (any, for a retroactive) of the scope's kinds (apartments, houses and shops by
 * default), of its blocks and types (without case or surrounding spaces), only the chosen ones when it
 * names them, never the excluded ones. Chosen units are taken whatever their kind unless the scope
 * names kinds. Sorted by block and number.
 */
export const unitsInScope = (concept, units) => {
  const scope = concept.scope || {};
  const kinds = listOf(scope.kinds);
  const blocks = new Set(listOf(scope.blocks).map(norm));
  const types = new Set(listOf(scope.unitTypes).map(norm));
  const chosen = new Set(listOf(scope.unitIds).map(idOf));
  const excluded = new Set(listOf(scope.excludedUnitIds).map(idOf));
  // A retroactive charges debts already decided: its units keep it even if they became inactive
  const anyStatus = concept.kind === 'retroactive';
  return units
    .filter((u) => anyStatus || u.status === 'active')
    .filter((u) => (kinds.length ? kinds.includes(u.kind) : chosen.size > 0 || BILLABLE_KINDS.includes(u.kind)))
    .filter((u) => !blocks.size || blocks.has(norm(u.block)))
    .filter((u) => !types.size || types.has(norm(u.unitType)))
    .filter((u) => !chosen.size || chosen.has(idOf(u)))
    .filter((u) => !excluded.has(idOf(u)))
    .sort(unitOrder);
};

/** The rate in force in a month: the last one whose `from` is on or before it (the last appended among rates of the same month), or null. */
export const rateFor = (concept, period) => listOf(concept.rates)
  .filter((rate) => rate.from <= period)
  .reduce((last, rate) => (!last || rate.from >= last.from ? rate : last), null);

/** Which installment a month is (1-based), or null when the concept charges nothing that month. */
const installmentOf = (concept, period) => {
  if (concept.active === false || !concept.startsOn || period < concept.startsOn) return null;
  const offset = monthIndex(period) - monthIndex(concept.startsOn);
  if (concept.recurrence === 'once') return offset === 0 ? 1 : null;
  if (concept.recurrence === 'installments') return offset < concept.installments ? offset + 1 : null;
  if (concept.endsOn && period > concept.endsOn) return null;
  return offset + 1;
};

// Coefficients have up to 6 decimals: as integers the split is exact (BigInt, so budget × coefficient never loses pesos)
const SCALE = 1e6;
const scaled = (coefficient) => BigInt(Math.round(coefficient * SCALE));

/**
 * Splits a budget by coefficient. With roundTo 1 each unit gets the integer part and what is left
 * goes to the unit with the largest coefficient (the first in unit order on a tie), so the total is
 * the budget. With 100 or 1.000 each amount goes to the nearest multiple and the total may differ.
 */
const byCoefficient = (units, budget, roundTo) => {
  const weights = units.map((u) => scaled(u.coefficient));
  const sum = weights.reduce((a, b) => a + b, 0n);
  const total = BigInt(budget || 0);
  if (roundTo === 1) {
    const amounts = weights.map((w) => (total * w) / sum);
    const rest = total - amounts.reduce((a, b) => a + b, 0n);
    const largest = weights.reduce((best, w, i) => (w > weights[best] ? i : best), 0);
    amounts[largest] += rest;
    return amounts.map(Number);
  }
  const step = BigInt(roundTo);
  // Nearest multiple, halves up: floor((2·budget·w + sum·step) / (2·sum·step)) · step
  return weights.map((w) => Number(((2n * total * w + sum * step) / (2n * sum * step)) * step));
};

const amountOfGroup = (rate, unit) => {
  const group = norm(rate.groupBy === 'block' ? unit.block : unit.unitType);
  if (!group) return null;
  const match = listOf(rate.groupAmounts).find((g) => norm(g.group) === group);
  return match ? match.amount : null;
};

/**
 * The amount of each unit for the whole rate, before installments: `{ amounts: [{ unit, amount }],
 * missing, budget }`. A unit without coefficient, group or amount goes to missing; nothing is made up.
 */
const fullAmounts = (concept, rate, units) => {
  const missing = [];
  const amounts = [];
  const add = (unit, amount) => {
    if (amount === null || amount === undefined) missing.push(unit._id);
    else amounts.push({ unit, amount });
  };
  switch (rate.amountMode) {
  case 'coefficient': {
    // A coefficient too small to weigh anything at 6 decimals counts as missing, never as 0
    const withCoefficient = units.filter((u) => typeof u.coefficient === 'number' && Number.isFinite(u.coefficient) && scaled(u.coefficient) > 0n);
    units.filter((u) => !withCoefficient.includes(u)).forEach((u) => missing.push(u._id));
    if (withCoefficient.length) {
      byCoefficient(withCoefficient, rate.totalBudget, concept.roundTo || 1)
        .forEach((amount, i) => amounts.push({ unit: withCoefficient[i], amount }));
    }
    return { amounts, missing, budget: rate.totalBudget ?? 0 };
  }
  case 'per_unit': {
    const written = new Map(listOf(rate.unitAmounts).map((e) => [idOf(e.unitId), e.amount]));
    units.forEach((u) => add(u, written.has(idOf(u)) ? written.get(idOf(u)) : u.monthlyAmount));
    break;
  }
  case 'by_group':
    units.forEach((u) => add(u, amountOfGroup(rate, u)));
    break;
  case 'equal':
    units.forEach((u) => add(u, rate.equalAmount));
    break;
  case 'quantity': {
    // A unit without a quantity has nothing of this to pay: no line, not missing
    const quantities = new Map(listOf(concept.unitQuantities).map((e) => [idOf(e.unitId), e.quantity]));
    units.forEach((u) => {
      const quantity = quantities.get(idOf(u));
      if (quantity) amounts.push({ unit: u, amount: quantity * (rate.unitPrice ?? 0) });
    });
    break;
  }
  default:
    units.forEach((u) => missing.push(u._id));
  }
  return { amounts, missing, budget: null };
};

/**
 * Part of a whole amount in an installment: the amount / n rounded down to `roundTo`, and the last one
 * takes the rest, so the parts add up to the amount exactly.
 */
const installmentPart = (amount, number, of, roundTo = 1) => {
  const part = Math.floor(amount / of / roundTo) * roundTo;
  return number === of ? amount - part * (of - 1) : part;
};

/**
 * Amounts of a concept in a month: `{ lines: [{ unitId, amount }], total, budget, difference,
 * missing: [unitId], installment }`. Lines in 0 are left out. `budget` is the coefficient budget
 * (null in other modes) and `difference` is how much the rounded amounts move away from it; both
 * describe the whole rate, also in installments, while `total` is what the month charges.
 * `installment` is `{ number, of }` for concepts in installments, otherwise null.
 */
export const amountsFor = (concept, period, units) => {
  const empty = { lines: [], total: 0, budget: null, difference: 0, missing: [], installment: null };
  const number = installmentOf(concept, period);
  const rate = number ? rateFor(concept, period) : null;
  if (!rate) return empty;

  const { amounts, missing, budget } = fullAmounts(concept, rate, unitsInScope(concept, units));
  const fullTotal = amounts.reduce((sum, a) => sum + a.amount, 0);
  const installment = concept.recurrence === 'installments' ? { number, of: concept.installments } : null;
  const lines = amounts
    .map(({ unit, amount }) => ({ unitId: unit._id, amount: installment ? installmentPart(amount, number, installment.of, concept.roundTo || 1) : amount }))
    .filter((line) => line.amount > 0);
  return {
    lines,
    total: lines.reduce((sum, l) => sum + l.amount, 0),
    budget,
    difference: budget === null ? 0 : fullTotal - budget,
    missing,
    installment,
  };
};

/** Due day of a month: its `dueDay` (1 to 28) or its last day ('last', also when none is set). */
export const dueDateOf = (concept, period) => {
  const day = Number.isInteger(concept.dueDay) ? concept.dueDay : daysInMonth(period);
  return `${period}-${pad(day)}`;
};

/**
 * The n-th business day of a month: no Sundays, no Colombian holidays and, with `saturdayOff`, no
 * Saturdays. Null when the month has fewer business days.
 */
export const nthBusinessDay = (period, n, rules = {}) => {
  let count = 0;
  for (let day = 1; day <= daysInMonth(period); day += 1) {
    const ymd = `${period}-${pad(day)}`;
    if (isBusinessDay(ymd, rules)) {
      count += 1;
      if (count === n) return ymd;
    }
  }
  return null;
};

/**
 * Early payment discount of a charge: `{ amount, until, requiresNoDebt }` or null. A percent is
 * rounded down to whole pesos and a fixed amount never goes over the charge. `until` is the calendar
 * day or the n-th business day of the month, never after the due date. `rules` is the project's
 * calendar, `{ saturdayOff }` as businessCalendar.service.js gives it.
 */
export const discountOf = (concept, period, amount, rules = {}) => {
  const early = concept.earlyPayment;
  if (!early || !(amount > 0)) return null;
  let discount;
  if (early.mode === 'percent') {
    // Percent with up to 4 decimals, in integers so 10 % of 333.333 is 33.333 and not 33.333,3…
    const basisPoints = BigInt(Math.round((early.value || 0) * 1e4));
    discount = Number((BigInt(amount) * basisPoints) / 1000000n);
  } else {
    discount = Math.floor(early.value || 0);
  }
  // Never more than the charge, whatever the mode
  discount = Math.min(discount, amount);
  if (!(discount > 0)) return null;

  const due = dueDateOf(concept, period);
  const day = early.dayType === 'business'
    ? nthBusinessDay(period, early.untilDay, rules)
    : `${period}-${pad(Math.min(early.untilDay, daysInMonth(period)))}`;
  return {
    amount: discount,
    until: !day || day > due ? due : day,
    requiresNoDebt: early.requiresNoDebt !== false,
  };
};
