import mongoose from 'mongoose';
import PricingPlan from '../models/PricingPlan.js';
import Company from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import Lot from '../models/Lot.js';
import Contract, { NOT_TERMINATED } from '../models/Contract.js';
import Quota, { UNPAID_QUOTA_STATUSES } from '../models/Quota.js';
import { DEFAULT_PRICING_PLANS, projectCharge } from './pricingRules.js';

/**
 * Operix plans per project: the database side of services/pricingRules.js (seed of the plans, active
 * units of each project and the monthly estimate of every project for the superadmin).
 */

/**
 * Creates the initial plans that don't exist yet (by key). Never touches a plan that exists, so the
 * values the superadmin edited are kept: safe to run any number of times, in dev and prod
 * (`npm run seed:plans`), and also run on the first read of the plans.
 */
export const ensurePricingPlans = async () => {
  const result = await PricingPlan.bulkWrite(DEFAULT_PRICING_PLANS.map((plan) => ({
    updateOne: { filter: { key: plan.key }, update: { $setOnInsert: { ...plan } }, upsert: true },
  })), { ordered: false }).catch((error) => {
    // Two first reads at the same time: the other one created the plan
    if (error.code === 11000 || error.writeErrors?.every((e) => e.code === 11000)) return null;
    throw error;
  });
  return { created: result?.upsertedCount || 0 };
};

/** Every plan, in order; seeds the initial ones if one of them is missing. */
export const loadPlans = async () => {
  let plans = await PricingPlan.find().sort({ order: 1, key: 1 }).lean();
  const keys = new Set(plans.map((p) => p.key));
  if (DEFAULT_PRICING_PLANS.some((p) => !keys.has(p.key))) {
    await ensurePricingPlans();
    plans = await PricingPlan.find().sort({ order: 1, key: 1 }).lean();
  }
  return plans;
};

/**
 * Lot statuses behind the spec's «unidades activas» (disponible, separado, promesa o con cartera):
 * - disponible → `disponible`
 * - separado → `apartado` (5-day hold) and `separado` (30-day reservation)
 * - promesa / con cartera → `vendido` while it still has something to collect: it counts unless every
 *   contract of the lot has quotas and all of them are `pagado` (paid off). A sold lot without a
 *   contract or without quotas (contract without a plan) counts.
 * Deleted lots (`isDeleted`) never count.
 */
export const ACTIVE_LOT_STATUSES = ['disponible', 'apartado', 'separado', 'vendido'];

const toObjectIds = (ids) => ids.map((id) => new mongoose.Types.ObjectId(String(id)));

/** Lots of the given sold lot ids whose contracts are all paid off. */
const paidOffLots = async (soldLotIds) => {
  if (!soldLotIds.length) return new Set();
  const contracts = await Contract.find({ lot: { $in: soldLotIds }, status: NOT_TERMINATED }).select('_id lot').lean();
  if (!contracts.length) return new Set();
  const quotaStats = await Quota.aggregate([
    { $match: { contract: { $in: contracts.map((c) => c._id) } } },
    { $group: { _id: '$contract', total: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ['$status', UNPAID_QUOTA_STATUSES] }, 1, 0] } } } },
  ]);
  const paidContracts = new Set(quotaStats.filter((s) => s.total > 0 && s.open === 0).map((s) => String(s._id)));
  const byLot = new Map();
  for (const c of contracts) {
    const key = String(c.lot);
    byLot.set(key, (byLot.get(key) ?? true) && paidContracts.has(String(c._id)));
  }
  return new Set([...byLot].filter(([, paid]) => paid).map(([lot]) => lot));
};

/**
 * Active units per project: Map companyId → { total, disponible, separado, vendido }. `companyIds`
 * narrows it to some projects (all of them when omitted).
 */
export const activeUnitsByCompany = async (companyIds) => {
  const match = { isDeleted: { $ne: true }, status: { $in: ACTIVE_LOT_STATUSES } };
  if (companyIds) match.companyId = { $in: toObjectIds(companyIds) };

  const [counts, sold] = await Promise.all([
    Lot.aggregate([{ $match: match }, { $group: { _id: { companyId: '$companyId', status: '$status' }, count: { $sum: 1 } } }]),
    Lot.find({ ...match, status: 'vendido' }).select('_id companyId').lean(),
  ]);
  const paid = await paidOffLots(sold.map((l) => l._id));

  const units = new Map();
  const entry = (companyId) => {
    const key = String(companyId);
    if (!units.has(key)) units.set(key, { total: 0, disponible: 0, separado: 0, vendido: 0 });
    return units.get(key);
  };
  for (const { _id, count } of counts) {
    if (_id.status === 'vendido') continue;
    const e = entry(_id.companyId);
    const bucket = _id.status === 'disponible' ? 'disponible' : 'separado';
    e[bucket] += count;
    e.total += count;
  }
  for (const lot of sold) {
    if (paid.has(String(lot._id))) continue;
    const e = entry(lot.companyId);
    e.vendido += 1;
    e.total += 1;
  }
  return units;
};

const EMPTY_UNITS = { total: 0, disponible: 0, separado: 0, vendido: 0 };

/**
 * Every project of every inmobiliaria with its active units, mode, effective plan and monthly
 * estimate (Plataforma › Planes). Inactive projects are listed but left out of the total.
 */
export const listProjectCharges = async () => {
  const [plans, companies] = await Promise.all([
    loadPlans(),
    Company.find().select('name slug tenantId status propertyType pricing createdAt').sort({ name: 1 }).lean(),
  ]);
  const [tenants, units] = await Promise.all([
    Tenant.find({ _id: { $in: [...new Set(companies.map((c) => String(c.tenantId)))] } }).select('name').lean(),
    activeUnitsByCompany(),
  ]);
  const tenantNames = new Map(tenants.map((t) => [String(t._id), t.name]));

  const projects = companies.map((c) => {
    const activeUnits = units.get(String(c._id)) || EMPTY_UNITS;
    return {
      _id: c._id,
      name: c.name,
      slug: c.slug,
      status: c.status,
      propertyType: c.propertyType,
      tenantId: c.tenantId,
      tenantName: tenantNames.get(String(c.tenantId)) || null,
      activeUnits,
      pricing: c.pricing?.mode ? c.pricing : { mode: 'auto' },
      charge: projectCharge(plans, c.pricing, activeUnits.total),
    };
  });
  const monthlyTotal = projects.filter((p) => p.status !== 'inactive').reduce((sum, p) => sum + p.charge.total, 0);
  return { projects, monthlyTotal };
};

/** One project's row of listProjectCharges. */
export const projectChargeOf = async (company) => {
  const plans = await loadPlans();
  const units = (await activeUnitsByCompany([company._id])).get(String(company._id)) || EMPTY_UNITS;
  return { activeUnits: units, charge: projectCharge(plans, company.pricing, units.total) };
};
