import mongoose from 'mongoose';
import PricingPlan from '../models/PricingPlan.js';
import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE, businessTypeOf } from '../config/businessTypes.js';
import { crossovers, planNameTaken, quote, validateNewPlan, validatePlanChanges, validatePricing } from '../services/pricingRules.js';
import { businessTypeOfCompany, loadPlans, listProjectCharges, projectChargeOf } from '../services/pricing.service.js';

/**
 * Administración › Plataforma › Planes (superadmin only, see platformPlans.routes.js): Operix plans per
 * project, the quoter and the plan of every project. No invoices or billing here.
 */

const MODULE = 'PLATFORM_PLANS';
const MAX_QUOTE_UNITS = 100000;

const audit = (req, action, targetId, details) => logAudit(req, { action: `PLATFORM_PLANS_${action}`, module: MODULE, targetId: String(targetId), details });

/** Plain copy of the stored pricing of a project, for the audit log (missing = auto). */
const pricingOf = (company) => {
  const p = company.pricing?.toObject ? company.pricing.toObject() : company.pricing;
  if (!p?.mode) return { mode: 'auto' };
  return { mode: p.mode, ...(p.planKey && { planKey: p.planKey }), ...(p.custom && Object.keys(p.custom).length && { custom: p.custom }) };
};

/** The product asked for in the query (real estate when omitted), or null if it is unknown. */
const queryBusinessType = (req) => {
  const { businessType = DEFAULT_BUSINESS_TYPE } = req.query;
  return BUSINESS_TYPES.includes(businessType) ? businessType : null;
};

/** GET /api/platform/plans?businessType=: the plans of a product in order and where each flat plan starts paying off. */
export const listPlans = async (req, res, next) => {
  try {
    const businessType = queryBusinessType(req);
    if (!businessType) return next(new AppError('El tipo de negocio no es válido', 400));
    const plans = await loadPlans(businessType);
    res.json({ success: true, data: { plans, crossovers: crossovers(plans) } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/platform/plans/quote?units=&businessType=: cost of every active plan of a product for the units and the best one. */
export const quotePlans = async (req, res, next) => {
  try {
    const businessType = queryBusinessType(req);
    if (!businessType) return next(new AppError('El tipo de negocio no es válido', 400));
    const units = Number(req.query.units);
    if (!Number.isInteger(units) || units < 0 || units > MAX_QUOTE_UNITS) {
      return next(new AppError(`Escribe un número entero de unidades entre 0 y ${MAX_QUOTE_UNITS}`, 400));
    }
    res.json({ success: true, data: quote(await loadPlans(businessType), units) });
  } catch (error) {
    next(error);
  }
};

/** POST /api/platform/plans: creates a plan of a product; the audit log keeps the values. */
export const createPlan = async (req, res, next) => {
  try {
    const { plan: values, errors } = validateNewPlan(req.body || {}, await loadPlans());
    if (errors.length) return next(new AppError(errors.join('. '), 400));

    let plan;
    try {
      plan = await PricingPlan.create({ ...values, updatedBy: req.user.accountId || req.user._id });
    } catch (error) {
      // Two creations at the same time with the same name
      if (error.code === 11000) return next(new AppError('Ya existe un plan con ese nombre', 400));
      throw error;
    }
    const { key, name, ...after } = values;
    await audit(req, 'CREATE_PLAN', plan.key, { name: plan.name, before: null, after });

    res.status(201).json({ success: true, data: { plan } });
  } catch (error) {
    next(error);
  }
};

/** PUT /api/platform/plans/:key: edits the values of a plan; the audit log keeps before and after. */
export const updatePlan = async (req, res, next) => {
  try {
    const all = await loadPlans();
    const plan = await PricingPlan.findOne({ key: String(req.params.key) });
    if (!plan) return next(new AppError('Plan no encontrado', 404));

    const { changes, errors } = validatePlanChanges(plan.toObject(), req.body || {});
    if (errors.length) return next(new AppError(errors.join('. '), 400));
    if (changes.name && planNameTaken(all, businessTypeOf(plan), changes.name, plan.key)) {
      return next(new AppError('Ya existe un plan con ese nombre', 400));
    }
    if (!Object.keys(changes).length) return res.json({ success: true, data: { plan } });

    const before = {};
    for (const field of Object.keys(changes)) {
      const value = plan.get(field);
      before[field] = value?.toObject ? value.toObject() : value;
    }
    plan.set(changes);
    plan.updatedBy = req.user.accountId || req.user._id;
    await plan.save();
    await audit(req, 'UPDATE_PLAN', plan.key, { name: plan.name, before, after: changes });

    res.json({ success: true, data: { plan } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/platform/plans/projects: every project with its inmobiliaria, units, plan and estimate. */
export const listProjects = async (req, res, next) => {
  try {
    res.json({ success: true, data: await listProjectCharges() });
  } catch (error) {
    next(error);
  }
};

/** PUT /api/platform/plans/projects/:id { mode, planKey, custom }: the plan a project is charged. */
export const setProjectPlan = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return next(new AppError('Proyecto no encontrado', 404));
    const company = await Company.findById(req.params.id);
    if (!company) return next(new AppError('Proyecto no encontrado', 404));

    const { pricing, errors } = validatePricing(req.body || {}, await loadPlans(await businessTypeOfCompany(company)));
    if (errors.length) return next(new AppError(errors.join('. '), 400));

    const before = pricingOf(company);
    company.pricing = { ...pricing, assignedAt: new Date(), assignedBy: req.user.accountId || req.user._id };
    await company.save();
    await audit(req, 'SET_PROJECT_PLAN', company._id, {
      projectName: company.name, tenantId: String(company.tenantId), before, after: pricing,
    });

    const { activeUnits, charge } = await projectChargeOf(company);
    res.json({
      success: true,
      data: { project: { _id: company._id, name: company.name, tenantId: company.tenantId, pricing: company.pricing, activeUnits, charge } },
    });
  } catch (error) {
    next(error);
  }
};
