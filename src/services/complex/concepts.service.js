import mongoose from 'mongoose';
import ChargeConcept, {
  CONCEPT_KINDS, AMOUNT_MODES, GROUP_BY, RECURRENCES, ROUND_TO,
} from '../../models/ChargeConcept.js';
import PropertyUnit, { UNIT_KINDS } from '../../models/PropertyUnit.js';
import BillingRun from '../../models/BillingRun.js';
import { bumpBillingRevision } from './billingRevision.service.js';
import AppError from '../../utils/AppError.js';
import { bogotaYmd, monthText } from '../../utils/dates.js';
import { scopeOf, textOf } from './units.service.js';
import { amountsFor, rateFor, unitsInScope } from './chargeAmounts.service.js';

/**
 * Charge concepts of a residential complex: create, preview, change and raise them. The pure parts
 * (warnings, raised rate, retroactive) take plain objects; the rest reads and writes the database.
 */

export const EQUAL_AMOUNT_MESSAGE = 'La ley reparte la administración por coeficiente. Confirma que así lo aprobó la asamblea';

export const SCOPE_NARROWED_MESSAGE = 'Este cobro de administración no incluye a todas las unidades. Confirma que así lo aprobó la asamblea';
const ONCE_MESSAGE = 'Un cobro de una sola vez no se aumenta; crea otro';
export const CHANGED_MESSAGE = 'El cobro cambió mientras lo revisabas. Vuelve a revisar';
export const ISSUING_MESSAGE = 'Se está emitiendo un mes. Intenta de nuevo en un momento';
export const MONTH_ALREADY_ISSUED_MESSAGE = 'Ese mes ya se emitió: este cobro no se cobrará en él. Si hace falta, haz un cargo ocasional';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const NARROWING_KEYS = ['blocks', 'unitTypes', 'unitIds', 'excludedUnitIds'];
// Changes that move amounts: they are previewed first and saved only with `confirm: true`
const AMOUNT_CHANGE_KEYS = ['scope', 'unitQuantities', 'roundTo'];
const RATE_KEYS = ['amountMode', 'totalBudget', 'equalAmount', 'unitPrice', 'groupBy', 'groupAmounts', 'unitAmounts'];
// Set when the concept is created; a different way of charging is another concept
const FIXED_KEYS = ['kind', 'recurrence', 'installments', 'startsOn'];
const MISSING_LABELS_SHOWN = 5;

const idOf = (value) => String(value?._id ?? value);
const listOf = (value) => (Array.isArray(value) ? value : []);
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);
const has = (body, key) => body[key] !== undefined;

const monthIndex = (period) => {
  const [y, m] = period.split('-').map(Number);
  return y * 12 + (m - 1);
};
const addMonths = (period, count) => {
  const index = monthIndex(period) + count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};
const currentMonth = () => bogotaYmd().slice(0, 7);

export const unitLabel = (unit) => (unit.block ? `${unit.block}-${unit.number}` : String(unit.number));
/** A unit as people read it, on screens, documents and messages: «A 101» (tower, space, number). */
export const unitName = (unit) => (unit.block ? `${unit.block} ${unit.number}` : String(unit.number));

const percentText = (value) => value.toLocaleString('es-CO', { maximumFractionDigits: 4 });

/** The concept as if it charged every month from its start, to read the amounts of any month. */
const everyMonth = (concept) => ({ ...plain(concept), recurrence: 'monthly', active: true, endsOn: null });

/** The whole amount of a concept: one month, all its installments, or a year of a monthly one. */
const wholeTotal = (concept, units) => {
  if (!concept.startsOn) return 0;
  let months = 1;
  if (concept.recurrence === 'installments') months = concept.installments || 1;
  else if (concept.recurrence === 'monthly') {
    months = concept.endsOn ? Math.min(monthIndex(concept.endsOn) - monthIndex(concept.startsOn) + 1, 12) : 12;
  }
  let total = 0;
  for (let i = 0; i < months; i += 1) total += amountsFor(concept, addMonths(concept.startsOn, i), units).total;
  return total;
};

/**
 * Warnings of a concept; they never stop saving it. `context.period` is the month to look at (its
 * start by default) and `context.ordinaryMonthlyTotal` what the administration charges a month.
 * Codes: EQUAL_AMOUNT, COEFFICIENTS_NOT_100, MISSING_UNITS, EXTRAORDINARY_70.
 */
export const conceptWarnings = (conceptDoc, units, context = {}) => {
  const concept = plain(conceptDoc);
  const period = context.period || concept.startsOn;
  const rate = rateFor(concept, period) || listOf(concept.rates)[0];
  const inScope = unitsInScope(concept, units);
  const warnings = [];
  if (!rate) return warnings;

  if (concept.kind === 'ordinary' && rate.amountMode === 'equal') {
    const coefficients = inScope.map((u) => u.coefficient);
    const allSame = coefficients.length > 0
      && coefficients.every((c) => typeof c === 'number' && c > 0 && Math.abs(c - coefficients[0]) < 1e-9);
    if (!allSame) warnings.push({ code: 'EQUAL_AMOUNT', message: EQUAL_AMOUNT_MESSAGE });
  }

  // The coefficients of the whole complex (every active billable unit), whatever this concept's scope
  if (concept.kind === 'ordinary' && rate.amountMode === 'coefficient') {
    const sum = unitsInScope({ scope: {} }, units)
      .reduce((total, u) => total + (typeof u.coefficient === 'number' ? u.coefficient : 0), 0);
    if (sum > 0 && Math.abs(sum - 100) > 0.01) {
      warnings.push({
        code: 'COEFFICIENTS_NOT_100',
        sum: Math.round(sum * 1e6) / 1e6,
        message: `Los coeficientes del conjunto suman ${percentText(sum)} %, no 100 %`,
      });
    }
  }

  const scope = concept.scope || {};
  if (concept.kind === 'ordinary' && NARROWING_KEYS.some((key) => listOf(scope[key]).length)) {
    warnings.push({ code: 'SCOPE_NARROWED', message: SCOPE_NARROWED_MESSAGE });
  }

  const { missing } = amountsFor({ ...concept, active: true }, period, units);
  if (missing.length) {
    const byId = new Map(units.map((u) => [idOf(u), u]));
    const labels = missing.map((m) => byId.get(idOf(m))).filter(Boolean).map(unitName);
    const shown = labels.slice(0, MISSING_LABELS_SHOWN).join(', ');
    const more = missing.length > MISSING_LABELS_SHOWN ? ` y ${missing.length - MISSING_LABELS_SHOWN} más` : '';
    warnings.push({
      code: 'MISSING_UNITS',
      count: missing.length,
      units: labels.slice(0, MISSING_LABELS_SHOWN),
      message: missing.length === 1
        ? `1 apartamento no tiene valor en este cobro: ${shown}`
        : `${missing.length} apartamentos no tienen valor en este cobro: ${shown}${more}`,
    });
  }

  const ordinary = context.ordinaryMonthlyTotal || 0;
  if (concept.kind === 'extraordinary' && ordinary > 0 && wholeTotal({ ...concept, active: true }, units) > 4 * ordinary) {
    warnings.push({
      code: 'EXTRAORDINARY_70',
      message: 'Esta cuota extraordinaria pasa de cuatro veces la administración del mes: la ley pide que la apruebe el 70 % de los coeficientes',
    });
  }
  return warnings;
};

/**
 * Compares the charges already issued from the new rate's month with what the new rate charges:
 * `{ retroactive: [{ unitId, amount, periods }], decreases: [...], skipped: [{ unitId, label, reason, periods }] }`.
 *
 * `charges` (what issuedChargesOf gives) holds two kinds of charge, voided ones always left out:
 * - the concept's own: `{ unitId, conceptId, period, amount, status }`;
 * - retroactives already charged for it: `{ unitId, conceptId, sourceConceptId, status,
 *   retroactiveFor: [{ period, amount }] }`, the difference charged for each month.
 * A month's effective amount is its own charge plus the retroactive differences charged for that
 * month, so a second raise only asks for what the first one did not. Months before the rate are left
 * out; a unit that would pay less never gets a retroactive, it goes to decreases. Units that are now
 * inactive, out of the concept or without a value go to skipped.
 */
export const issuedDifferences = (conceptDoc, newRate, charges, units) => {
  const concept = plain(conceptDoc);
  const raised = { ...everyMonth(concept), rates: [...listOf(concept.rates).filter((r) => r.from < newRate.from), newRate] };
  const order = unitsInScope(raised, units).map(idOf);
  const inScope = new Set(order);
  const unitsById = new Map(units.map((u) => [idOf(u), u]));
  const byPeriod = new Map();
  const amountsOf = (period) => {
    if (!byPeriod.has(period)) byPeriod.set(period, amountsFor(raised, period, units));
    return byPeriod.get(period);
  };

  const live = listOf(charges).filter((c) => c && c.status !== 'voided');
  const ofConcept = (value) => !concept._id || idOf(value) === idOf(concept._id);
  const charged = new Map();
  live.filter((c) => c.sourceConceptId && ofConcept(c.sourceConceptId)).forEach((retro) => {
    listOf(retro.retroactiveFor).forEach(({ period, amount }) => {
      const key = `${idOf(retro.unitId)}|${period}`;
      charged.set(key, (charged.get(key) || 0) + (amount || 0));
    });
  });

  const ups = new Map();
  const downs = new Map();
  const skips = new Map();
  const add = (map, unitId, amount, period, extra = {}) => {
    const entry = map.get(idOf(unitId)) || { unitId, ...extra, amount: 0, periods: [] };
    entry.amount += amount;
    entry.periods.push(period);
    map.set(idOf(unitId), entry);
  };
  live
    .filter((c) => !c.sourceConceptId && (!c.conceptId || ofConcept(c.conceptId)) && c.period >= newRate.from)
    .forEach((charge) => {
      const uid = idOf(charge.unitId);
      const result = amountsOf(charge.period);
      const line = result.lines.find((l) => idOf(l.unitId) === uid);
      if (!line) {
        const unit = unitsById.get(uid);
        let reason = null;
        if (!unit || unit.status !== 'active') reason = 'inactive';
        else if (!inScope.has(uid)) reason = 'out_of_scope';
        else if (result.missing.some((m) => idOf(m) === uid)) reason = 'missing';
        if (reason) {
          add(skips, charge.unitId, 0, charge.period, { label: unit ? unitName(unit) : '', reason });
          return;
        }
      }
      const effective = (charge.amount || 0) + (charged.get(`${uid}|${charge.period}`) || 0);
      const difference = (line ? line.amount : 0) - effective;
      if (difference > 0) add(ups, charge.unitId, difference, charge.period);
      if (difference < 0) add(downs, charge.unitId, -difference, charge.period);
    });

  const sorted = (map) => [...map.values()]
    .map((e) => ({ ...e, periods: [...e.periods].sort() }))
    .sort((a, b) => order.indexOf(idOf(a.unitId)) - order.indexOf(idOf(b.unitId)));
  return {
    retroactive: sorted(ups),
    decreases: sorted(downs),
    skipped: sorted(skips).map(({ unitId, label, reason, periods }) => ({ unitId, label, reason, periods })),
  };
};

/** What each unit owes for the months already issued that the new rate charges more. */
export const retroactiveLines = (concept, newRate, issuedCharges, units) => issuedDifferences(concept, newRate, issuedCharges, units).retroactive;

const pesosOf = (value, message = 'El valor debe ser en pesos enteros') => {
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isInteger(value) || value < 0) throw new AppError(message, 400);
  return value;
};

/** A rate without ids or empty fields, as plain data. */
const cleanRate = (rate) => {
  const data = plain(rate);
  const out = { from: data.from, amountMode: data.amountMode };
  ['totalBudget', 'equalAmount', 'unitPrice', 'groupBy'].forEach((key) => {
    if (data[key] !== null && data[key] !== undefined) out[key] = data[key];
  });
  if (listOf(data.groupAmounts).length) out.groupAmounts = data.groupAmounts.map(({ group, amount }) => ({ group, amount }));
  if (listOf(data.unitAmounts).length) out.unitAmounts = data.unitAmounts.map(({ unitId, amount }) => ({ unitId, amount }));
  return out;
};

const checkUnitIds = (ids, units) => {
  const known = new Set(units.map(idOf));
  ids.forEach((value) => {
    if (!known.has(idOf(value))) throw new AppError('No encontramos esa unidad', 404);
  });
};

/**
 * The new rate of a raise from `from`, based on the rate in force that month. `change.mode`: budget
 * (new coefficient budget), percent (all five modes), amount (adds pesos to the same amount, to
 * each group's or unit's amount, or to the price of each one by quantity; not by coefficient) or
 * manual (`unitAmounts`; the units not written keep what they pay).
 */
export const raisedRate = (conceptDoc, from, change = {}, units = []) => {
  const concept = plain(conceptDoc);
  const base = rateFor(concept, from);
  if (!base) throw new AppError('El nuevo valor no puede regir antes de que empiece el cobro', 400);
  const rate = { ...cleanRate(base), from };
  const mode = change?.mode;
  const value = change?.value;

  const apply = (fn) => {
    switch (rate.amountMode) {
    case 'coefficient': rate.totalBudget = fn(rate.totalBudget || 0); break;
    case 'equal': rate.equalAmount = fn(rate.equalAmount || 0); break;
    case 'quantity': rate.unitPrice = fn(rate.unitPrice || 0); break;
    case 'by_group': rate.groupAmounts = listOf(rate.groupAmounts).map((g) => ({ ...g, amount: fn(g.amount) })); break;
    case 'per_unit': {
      // The written amounts, and the unit's monthly amount where none is written
      const amounts = new Map(listOf(rate.unitAmounts).map((e) => [idOf(e.unitId), e]));
      unitsInScope(concept, units).forEach((u) => {
        if (!amounts.has(idOf(u)) && typeof u.monthlyAmount === 'number') amounts.set(idOf(u), { unitId: u._id, amount: u.monthlyAmount });
      });
      rate.unitAmounts = [...amounts.values()].map((e) => ({ unitId: e.unitId, amount: fn(e.amount) }));
      break;
    }
    default: throw new AppError('Elige cómo se calcula el cobro', 400);
    }
  };
  const notNegative = (amount) => {
    if (amount < 0) throw new AppError('El nuevo valor no puede quedar por debajo de cero', 400);
    return amount;
  };

  switch (mode) {
  case 'budget':
    if (rate.amountMode !== 'coefficient') throw new AppError('El nuevo presupuesto solo aplica a un cobro por coeficiente', 400);
    if (!Number.isInteger(value) || value <= 0) throw new AppError('Escribe el nuevo presupuesto en pesos enteros', 400);
    rate.totalBudget = value;
    break;
  case 'percent':
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= -100 || value > 1000) {
      throw new AppError('Escribe un porcentaje válido', 400);
    }
    apply((amount) => Math.round((amount * (100 + value)) / 100));
    break;
  case 'amount':
    if (rate.amountMode === 'coefficient') throw new AppError('Para un cobro por coeficiente usa el nuevo presupuesto o un porcentaje', 400);
    if (!Number.isInteger(value) || value === 0) throw new AppError('Escribe cuánto cambia el valor, en pesos enteros', 400);
    apply((amount) => notNegative(amount + value));
    break;
  case 'manual': {
    const written = listOf(change.unitAmounts);
    if (!written.length) throw new AppError('Escribe el nuevo valor de al menos un apartamento', 400);
    checkUnitIds(written.map((e) => e?.unitId), units);
    const amounts = new Map(amountsFor(everyMonth(concept), from, units).lines.map((l) => [idOf(l.unitId), { unitId: l.unitId, amount: l.amount }]));
    written.forEach((e) => {
      const unit = units.find((u) => idOf(u) === idOf(e.unitId));
      amounts.set(idOf(unit), { unitId: unit._id, amount: pesosOf(e.amount) ?? 0 });
    });
    Object.assign(rate, { amountMode: 'per_unit', unitAmounts: [...amounts.values()] });
    ['totalBudget', 'equalAmount', 'unitPrice', 'groupBy', 'groupAmounts'].forEach((key) => delete rate[key]);
    break;
  }
  default:
    throw new AppError('Elige cómo cambia el valor: presupuesto, porcentaje, valor fijo o manual', 400);
  }
  return rate;
};

/** The amounts each way of computing needs; per_unit may fall back to the units' monthly amount. */
const checkAmounts = (rate, unitQuantities) => {
  switch (rate.amountMode) {
  case 'coefficient':
    if (!(rate.totalBudget > 0)) throw new AppError('Escribe el presupuesto que se reparte por coeficiente', 400);
    break;
  case 'equal':
    if (!(rate.equalAmount > 0)) throw new AppError('Escribe el valor que paga cada apartamento', 400);
    break;
  case 'quantity':
    if (!(rate.unitPrice > 0)) throw new AppError('Escribe el valor de cada uno', 400);
    if (!listOf(unitQuantities).length) throw new AppError('Escribe cuántos tiene al menos un apartamento', 400);
    break;
  case 'by_group':
    if (!GROUP_BY.includes(rate.groupBy)) throw new AppError('Elige si el valor va por tipo de apartamento o por torre', 400);
    if (!listOf(rate.groupAmounts).length) throw new AppError('Escribe el valor de al menos un grupo', 400);
    break;
  case 'per_unit':
    break;
  default:
    throw new AppError('Elige cómo se calcula el cobro', 400);
  }
};

/** The amount fields that come in a request, cleaned. */
const readRate = (body, units) => {
  const rate = {};
  if (has(body, 'amountMode')) {
    if (!AMOUNT_MODES.includes(body.amountMode)) throw new AppError('Elige cómo se calcula el cobro', 400);
    rate.amountMode = body.amountMode;
  }
  ['totalBudget', 'equalAmount', 'unitPrice'].forEach((key) => {
    if (has(body, key)) rate[key] = pesosOf(body[key]);
  });
  if (has(body, 'groupBy')) {
    if (body.groupBy !== null && !GROUP_BY.includes(body.groupBy)) throw new AppError('Elige si el valor va por tipo de apartamento o por torre', 400);
    rate.groupBy = body.groupBy ?? undefined;
  }
  if (has(body, 'groupAmounts')) {
    if (!Array.isArray(body.groupAmounts)) throw new AppError('Los valores por grupo no son válidos', 400);
    rate.groupAmounts = body.groupAmounts.map((g) => {
      const group = textOf(g?.group, 'El grupo', 60);
      if (!group) throw new AppError('Escribe el nombre de cada grupo', 400);
      return { group, amount: pesosOf(g?.amount) ?? 0 };
    });
  }
  if (has(body, 'unitAmounts')) {
    if (!Array.isArray(body.unitAmounts)) throw new AppError('Los valores por apartamento no son válidos', 400);
    checkUnitIds(body.unitAmounts.map((e) => e?.unitId), units);
    rate.unitAmounts = body.unitAmounts.map((e) => ({ unitId: e.unitId, amount: pesosOf(e.amount) ?? 0 }));
  }
  return rate;
};

const readIdList = (value, units, label) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AppError(`${label} no es válido`, 400);
  checkUnitIds(value, units);
  return value;
};
const readTextList = (value, label) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AppError(`${label} no es válido`, 400);
  return value.map((v) => textOf(v, label, 60)).filter(Boolean);
};

/** The concept fields that come in a request (not the amounts), cleaned. */
const readFields = (body, units, { partial }) => {
  const fields = {};
  if (has(body, 'name') || !partial) {
    fields.name = textOf(body.name, 'El nombre', 80);
    if (!fields.name) throw new AppError('Escribe el nombre del cobro', 400);
  }
  if (!partial) {
    if (body.kind === 'retroactive') throw new AppError('Los retroactivos los crea Operix al aumentar un cobro', 400);
    if (!CONCEPT_KINDS.includes(body.kind)) throw new AppError('Elige qué vas a cobrar', 400);
    fields.kind = body.kind;
    fields.recurrence = body.recurrence ?? 'monthly';
    if (!RECURRENCES.includes(fields.recurrence)) throw new AppError('Elige si se cobra cada mes, una vez o en cuotas', 400);
    if (fields.recurrence === 'installments') fields.installments = body.installments;
    if (!MONTH.test(body.startsOn || '')) throw new AppError('Escribe el mes de inicio (AAAA-MM)', 400);
    fields.startsOn = body.startsOn;
  }
  if (has(body, 'endsOn')) {
    if (body.endsOn !== null && body.endsOn !== '' && !MONTH.test(body.endsOn)) throw new AppError('Escribe el mes final (AAAA-MM)', 400);
    fields.endsOn = body.endsOn || null;
  }
  if (has(body, 'roundTo')) {
    if (!ROUND_TO.includes(body.roundTo)) throw new AppError('El redondeo debe ser a 1, 100 o 1.000 pesos', 400);
    fields.roundTo = body.roundTo;
  }
  if (has(body, 'dueDay')) fields.dueDay = body.dueDay;
  if (has(body, 'earlyPayment')) fields.earlyPayment = body.earlyPayment || null;
  if (has(body, 'causesLateInterest')) fields.causesLateInterest = body.causesLateInterest !== false;
  if (has(body, 'active')) {
    if (typeof body.active !== 'boolean') throw new AppError('El estado del cobro no es válido', 400);
    fields.active = body.active;
  }
  if (has(body, 'approval')) {
    fields.approval = { date: body.approval?.date || null, note: textOf(body.approval?.note, 'La nota del acta', 500) };
  }
  if (has(body, 'scope')) {
    const scope = body.scope || {};
    fields.scope = {
      blocks: readTextList(scope.blocks, 'La lista de torres'),
      unitTypes: readTextList(scope.unitTypes, 'La lista de tipos'),
      kinds: readTextList(scope.kinds, 'La lista de clases de unidad'),
      unitIds: readIdList(scope.unitIds, units, 'La lista de apartamentos'),
      excludedUnitIds: readIdList(scope.excludedUnitIds, units, 'La lista de apartamentos excluidos'),
    };
  }
  if (has(body, 'unitQuantities')) {
    if (!Array.isArray(body.unitQuantities)) throw new AppError('Las cantidades no son válidas', 400);
    checkUnitIds(body.unitQuantities.map((e) => e?.unitId), units);
    fields.unitQuantities = body.unitQuantities.map((e) => ({ unitId: e.unitId, quantity: e.quantity }));
  }
  return fields;
};

/** The model's own checks (dates, due day, early payment), as a 400 with its Spanish message. */
const validated = async (doc) => {
  try {
    await doc.validate();
  } catch (error) {
    if (error.name === 'ValidationError') {
      const first = Object.values(error.errors)[0];
      const message = first?.kind === 'enum' || first?.name === 'CastError' ? 'Revisa los datos del cobro' : first?.message;
      throw new AppError(message || 'Revisa los datos del cobro', 400);
    }
    throw error;
  }
  return doc;
};

/**
 * A new rate's month: on or after the concept's start and never before the last rate. The same month
 * as the last rate is allowed (an increase approved later that rules from the month the current value
 * started): the new rate is appended and, among rates of the same month, the last one rules.
 */
const checkFrom = (concept, from) => {
  if (typeof from !== 'string' || !MONTH.test(from)) throw new AppError('Escribe desde qué mes rige el nuevo valor (AAAA-MM)', 400);
  if (from < concept.startsOn) throw new AppError('El nuevo valor no puede regir antes de que empiece el cobro', 400);
  const last = listOf(concept.rates).reduce((max, r) => (r.from > max ? r.from : max), '');
  if (from < last) throw new AppError(`El nuevo valor debe regir desde ${monthText(last)} o después`, 400);
};

const unitsOf = (user, session) => PropertyUnit.find(scopeOf(user))
  .select('block number kind unitType coefficient monthlyAmount status')
  .session(session || null)
  .lean();

export const findConcept = async (user, id, session) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('No encontramos ese cobro', 404);
  const concept = await ChargeConcept.findOne({ _id: id, ...scopeOf(user) }).session(session || null);
  if (!concept) throw new AppError('No encontramos ese cobro', 404);
  return concept;
};

/**
 * What the administration charges a month: the active ordinary concepts that charge every month and
 * are in force that month (started, not ended). The coefficient budget when it is by coefficient,
 * otherwise the total of the month's lines. Several ordinary concepts add up.
 */
export const ordinaryMonthlyTotal = async (user, period, units, session) => {
  const month = period || currentMonth();
  const ordinary = await ChargeConcept.find({ ...scopeOf(user), kind: 'ordinary', active: true, recurrence: 'monthly' })
    .session(session || null).lean();
  return ordinary
    .filter((concept) => concept.startsOn <= month && (!concept.endsOn || concept.endsOn >= month))
    .reduce((sum, concept) => {
      const rate = rateFor(concept, month);
      if (!rate) return sum;
      if (rate.amountMode === 'coefficient') return sum + (rate.totalBudget || 0);
      return sum + amountsFor(concept, month, units).total;
    }, 0);
};

/**
 * The charges issued for a concept that a raise from `fromPeriod` compares with (see
 * issuedDifferences): its own charges from that month, and every retroactive charged for it
 * (`sourceConceptId` = the concept, with `retroactiveFor: [{ period, amount }]`). Voided ones may
 * come; they are left out there. Until charges exist there is no source and it gives [].
 */
let issuedChargesSource = null;
export const setIssuedChargesSource = (fn) => { issuedChargesSource = fn; };
export const issuedChargesOf = async (scope, conceptId, fromPeriod) => (issuedChargesSource ? issuedChargesSource(scope, conceptId, fromPeriod) : []);

/**
 * The first month a retroactive can still be charged in: after the last month already issued (or
 * being issued), and never before the current one.
 */
const nextOpenPeriod = async (user, session) => {
  const last = await BillingRun.findOne({ ...scopeOf(user), status: { $in: ['issuing', 'issued'] } })
    .sort({ period: -1 }).select('period').session(session || null).lean();
  const current = currentMonth();
  const after = last ? addMonths(last.period, 1) : current;
  return after > current ? after : current;
};

/** The difference each unit owes for each month: `[{ unitId, period, amount }]`, adding up to the retroactive lines. */
const retroactiveMonths = (concept, newRate, issued, units, lines) => {
  const periods = [...new Set(lines.flatMap((l) => l.periods))].sort();
  return periods.flatMap((period) => {
    // The month's own charges plus every retroactive charge: issuedDifferences only counts a
    // retroactive's part for this month (retroactiveFor), so the other months' parts add nothing
    const ofMonth = listOf(issued).filter((c) => c?.sourceConceptId || c?.period === period);
    return issuedDifferences(concept, newRate, ofMonth, units).retroactive.map((l) => ({ unitId: l.unitId, period, amount: l.amount }));
  });
};

/**
 * A new rate is not saved while a month of the complex is being issued (409): that month's charges are
 * being written with the old rate, and the retroactive could not know whether it counts. Read in the
 * change's transaction, which also writes the revision: an issue claiming a month at the same time is
 * a write conflict, so the month is either seen issuing here or claimed after this change.
 */
const refuseWhileIssuing = async (user, session) => {
  if (await BillingRun.exists({ ...scopeOf(user), status: 'issuing' }).session(session || null)) throw new AppError(ISSUING_MESSAGE, 409);
};

/**
 * A confirmed raise of months already issued becomes a concept of its own: kind retroactive, charged
 * once in the next month that can still be issued, per unit, with its own due day (no late interest
 * before it). It keeps the raised concept (`sourceConceptId`) and, per unit, the difference of each
 * month (`retroactiveFor`), which the charges copy. Null when no unit owes a difference.
 */
const createRetroactive = async (user, source, newRate, issued, units, lines, session) => {
  if (!lines.length) return null;
  const startsOn = await nextOpenPeriod(user, session);
  const [retroactive] = await ChargeConcept.create([{
    ...scopeOf(user),
    name: `Retroactivo ${source.name}`.slice(0, 80),
    kind: 'retroactive',
    rates: [{ from: startsOn, amountMode: 'per_unit', unitAmounts: lines.map((l) => ({ unitId: l.unitId, amount: l.amount })) }],
    scope: { unitIds: lines.map((l) => l.unitId), kinds: [...UNIT_KINDS] },
    recurrence: 'once',
    startsOn,
    roundTo: 1,
    dueDay: source.dueDay,
    earlyPayment: null,
    causesLateInterest: source.causesLateInterest !== false,
    approval: { date: source.approval?.date ?? null, note: source.approval?.note ?? '' },
    sourceConceptId: source._id,
    retroactiveFor: retroactiveMonths(plain(source), newRate, issued, units, lines),
  }], { session });
  return retroactive;
};

const warningsOf = async (user, concept, units, session, period = concept.startsOn) => conceptWarnings(concept, units, {
  period,
  ordinaryMonthlyTotal: concept.kind === 'extraordinary' ? await ordinaryMonthlyTotal(user, period, units, session) : 0,
});

const buildConcept = (user, body, units) => {
  const fields = readFields(body, units, { partial: false });
  const rate = { amountMode: fields.kind === 'contingency_fund' ? 'coefficient' : undefined, ...readRate(body, units), from: fields.startsOn };
  checkAmounts(rate, fields.unitQuantities);
  return new ChargeConcept({ ...fields, rates: [rate], ...scopeOf(user) });
};

const withLabels = (lines, units) => {
  const byId = new Map(units.map((u) => [idOf(u), u]));
  return lines.map((l) => ({ ...l, label: byId.has(idOf(l.unitId)) ? unitLabel(byId.get(idOf(l.unitId))) : '' }));
};

/** What each unit pays in a month before and after a change: `{ lines: [{ unitId, label, before, after }], total }`. */
const compareMonth = (before, after, period, units) => {
  const old = amountsFor(everyMonth(before), period, units);
  const now = amountsFor(everyMonth(after), period, units);
  const beforeOf = new Map(old.lines.map((l) => [idOf(l.unitId), l.amount]));
  const afterOf = new Map(now.lines.map((l) => [idOf(l.unitId), l.amount]));
  const lines = units
    .filter((u) => beforeOf.has(idOf(u)) || afterOf.has(idOf(u)))
    .sort((a, b) => String(a.block ?? '').localeCompare(String(b.block ?? ''), 'en', { numeric: true })
      || String(a.number ?? '').localeCompare(String(b.number ?? ''), 'en', { numeric: true }))
    .map((u) => ({ unitId: u._id, before: beforeOf.get(idOf(u)) ?? 0, after: afterOf.get(idOf(u)) ?? 0 }));
  return { lines: withLabels(lines, units), total: { before: old.total, after: now.total } };
};

/** Version of a concept for confirmations: its last save time, which every change moves. */
const versionOf = (concept) => (concept.updatedAt ? new Date(concept.updatedAt).toISOString() : null);

/** A confirmation must come from a preview of the concept as it is now. */
const checkUnchanged = (version, expectedVersion) => {
  if (!version || expectedVersion !== version) throw new AppError(CHANGED_MESSAGE, 409);
};

/**
 * What a new concept would charge in its first month, without saving it. A contingency fund without
 * amounts gets a proposal: 1 % of a year of administration (`proposedBudget`); a monthly fund charges
 * 1 % of the administration's month. The user may change it.
 */
export const previewConcept = async (user, body) => {
  const units = await unitsOf(user);
  let request = body || {};
  let proposedBudget = null;
  const noAmounts = ['totalBudget', 'equalAmount', 'unitPrice', 'groupAmounts', 'unitAmounts'].every((key) => !has(request, key));
  if (request.kind === 'contingency_fund' && noAmounts && MONTH.test(request.startsOn || '')) {
    const ordinary = await ordinaryMonthlyTotal(user, request.startsOn, units);
    if (ordinary > 0) {
      proposedBudget = Math.round((ordinary * 12) / 100);
      const monthly = (request.recurrence ?? 'monthly') === 'monthly';
      request = { ...request, amountMode: 'coefficient', totalBudget: monthly ? Math.round(ordinary / 100) : proposedBudget };
    }
  }
  const concept = await validated(buildConcept(user, request, units));
  const period = concept.startsOn;
  const result = amountsFor(concept, period, units);
  return {
    period,
    ...result,
    lines: withLabels(result.lines, units),
    warnings: await warningsOf(user, concept, units),
    proposedBudget,
    rate: cleanRate(concept.rates[0]),
  };
};

export const listConcepts = async (user, query = {}) => {
  const filter = scopeOf(user);
  if (query.active === 'true' || query.active === 'false') filter.active = query.active === 'true';
  const concepts = await ChargeConcept.find(filter).sort({ active: -1, createdAt: 1 }).lean();
  const month = currentMonth();
  return concepts.map((c) => ({ ...c, currentRate: rateFor(c, month) }));
};

export const createConcept = async (user, body, session) => {
  const units = await unitsOf(user, session);
  const concept = await validated(buildConcept(user, body || {}, units));
  await concept.save({ session });
  await bumpBillingRevision(scopeOf(user), session);
  const warnings = await warningsOf(user, concept, units, session);
  // A month already issued (or being issued) will not get this concept: said, not stopped
  if (await BillingRun.exists({ ...scopeOf(user), period: concept.startsOn, status: { $in: ['issuing', 'issued'] } }).session(session || null)) {
    warnings.push({ code: 'MONTH_ALREADY_ISSUED', message: MONTH_ALREADY_ISSUED_MESSAGE });
  }
  return { concept, warnings };
};

/**
 * Changes a concept. Amounts never change in place: they come with `from` and are added as a new
 * rate, so the months already issued keep theirs. Kind, recurrence, installments and start are
 * fixed, and an extraordinary in installments keeps its amounts. A concept is never deleted;
 * `active: false` stops it. Changes that move amounts (a new rate, scope, quantities, rounding) are
 * only previewed (`confirmed: false`) unless they come with `confirm: true` and the `expectedVersion`
 * of that preview (`version`): any change made meanwhile, by anyone, makes it a 409.
 */
export const updateConcept = async (user, id, body = {}, session) => {
  const concept = await findConcept(user, id, session);
  const units = await unitsOf(user, session);
  FIXED_KEYS.forEach((key) => {
    if (has(body, key) && body[key] !== concept[key]) throw new AppError('Eso no se cambia en un cobro creado; crea otro', 400);
  });
  const ratesChange = RATE_KEYS.some((key) => has(body, key));
  if (ratesChange && concept.recurrence === 'installments') throw new AppError('Una cuota extraordinaria no se aumenta; crea otra', 409);
  if (ratesChange && concept.recurrence === 'once') throw new AppError(ONCE_MESSAGE, 400);
  const fields = readFields(body, units, { partial: true });
  const amounts = readRate(body, units);
  const before = plain(concept);
  const version = versionOf(before);
  let newRate = null;
  // The rate that rules last: the latest month, and the last appended among rates of that month
  const last = listOf(concept.rates).reduce((max, r) => (!max || r.from >= max.from ? r : max), null);
  if (ratesChange) {
    if (!has(body, 'from')) throw new AppError('Escribe desde qué mes rige el nuevo valor (AAAA-MM)', 400);
    checkFrom(concept, body.from);
    const base = !amounts.amountMode || amounts.amountMode === last.amountMode ? cleanRate(last) : {};
    newRate = { ...base, ...amounts, from: body.from };
  }
  checkAmounts(newRate || cleanRate(last), fields.unitQuantities ?? concept.unitQuantities);
  concept.set(fields);
  if (newRate) concept.rates.push(newRate);
  await validated(concept);

  const movesAmounts = ratesChange || AMOUNT_CHANGE_KEYS.some((key) => has(body, key));
  const after = plain(concept);
  const period = newRate?.from ?? (currentMonth() > concept.startsOn ? currentMonth() : concept.startsOn);
  const issued = newRate ? await issuedChargesOf(scopeOf(user), concept._id, newRate.from) : [];
  const differences = newRate
    ? issuedDifferences(after, newRate, issued, units)
    : { retroactive: [], decreases: [], skipped: [] };
  const result = {
    newRate,
    version,
    period,
    ...(movesAmounts ? compareMonth(before, after, period, units) : {}),
    ...differences,
    warnings: await warningsOf(user, after, units, session, period),
  };
  if (movesAmounts && body.confirm !== true) return { confirmed: false, concept: after, ...result };
  if (movesAmounts) checkUnchanged(version, body.expectedVersion);
  if (newRate) await refuseWhileIssuing(user, session);
  await concept.save({ session });
  const retroactiveConcept = newRate
    ? await createRetroactive(user, after, newRate, issued, units, differences.retroactive, session)
    : null;
  await bumpBillingRevision(scopeOf(user), session);
  return { confirmed: true, concept, retroactiveConcept, ...result };
};

/**
 * Raises a concept from a month (`{ from, change, confirm, expectedVersion }`): the new rate, what
 * each unit pays before and after, the retroactive of the months already issued, the units that would
 * pay less and the charged units left out. It is only a preview (`confirmed: false`) unless it comes
 * with `confirm: true` and the `expectedVersion` of that preview (`version`); then the rate is added
 * and the retroactive, if any, becomes its own concept (`retroactiveConcept`, see createRetroactive).
 */
export const raiseConcept = async (user, id, body = {}, session) => {
  const concept = await findConcept(user, id, session);
  if (concept.recurrence === 'installments') throw new AppError('Una cuota extraordinaria no se aumenta; crea otra', 409);
  if (concept.recurrence === 'once') throw new AppError(ONCE_MESSAGE, 400);
  checkFrom(concept, body.from);
  const units = await unitsOf(user, session);
  const newRate = raisedRate(concept, body.from, body.change, units);
  checkAmounts(newRate, concept.unitQuantities);

  const current = plain(concept);
  const version = versionOf(current);
  const raised = { ...current, rates: [...current.rates, newRate] };
  const issued = await issuedChargesOf(scopeOf(user), concept._id, body.from);
  const result = {
    newRate,
    version,
    period: body.from,
    ...compareMonth(current, raised, body.from, units),
    ...issuedDifferences(current, newRate, issued, units),
    warnings: await warningsOf(user, raised, units, session, body.from),
  };
  if (body.confirm !== true) return { confirmed: false, concept: null, ...result };
  checkUnchanged(version, body.expectedVersion);
  await refuseWhileIssuing(user, session);
  concept.rates.push(newRate);
  await validated(concept);
  await concept.save({ session });
  const retroactiveConcept = await createRetroactive(user, current, newRate, issued, units, result.retroactive, session);
  await bumpBillingRevision(scopeOf(user), session);
  return { confirmed: true, concept, retroactiveConcept, ...result };
};
