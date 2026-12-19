import express from 'express';
import { protect, restrictTo, checkAnyPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { businessTypeOf } from '../config/businessTypes.js';
import Tenant from '../models/Tenant.js';
import Company from '../models/Company.js';
import UsuryRate from '../models/UsuryRate.js';
import { currentUsury, monthlyRate, usuryOf } from '../services/usury.service.js';
import { parseBusinessDate } from '../utils/dates.js';
import { logAudit } from '../utils/auditLogger.js';
import { resolveInterestPolicy, validateInterestPolicy } from '../services/interestPolicy.service.js';

// Configuración › Intereses: the usury rate and the interest policy of the agency and its projects
const router = express.Router();

router.use(protect);

const HISTORY_PERIODS = 24;

/** GET /api/interest/usury: the rate in force (or the last known, «por confirmar») and the history. */
router.get('/usury', async (req, res) => {
  try {
    const { rate, stale } = await currentUsury();
    const history = await UsuryRate.find().sort({ validFrom: -1 }).limit(HISTORY_PERIODS).lean();
    res.json({
      success: true,
      data: { current: rate, stale, monthly: rate ? monthlyRate(rate.usuryEA) : null, history },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'No se pudo consultar la tasa de usura' });
  }
});

/** POST /api/interest/usury: loads a period by hand when datos.gov.co does not have it (superadmin). */
router.post('/usury', restrictTo('superadmin'), async (req, res) => {
  try {
    const { validFrom, validTo, resolution } = req.body || {};
    const ibcEA = Number(req.body?.ibcEA);
    const from = parseBusinessDate(validFrom, null);
    const to = parseBusinessDate(validTo, null);
    if (!from || !to || to < from) return res.status(400).json({ success: false, message: 'Indica las fechas de vigencia, del primer al último día.' });
    if (!Number.isFinite(ibcEA) || ibcEA <= 0 || ibcEA >= 100) return res.status(400).json({ success: false, message: 'El interés bancario corriente debe ser un porcentaje entre 0 y 100.' });
    if (await UsuryRate.exists({ validFrom: from })) return res.status(409).json({ success: false, message: 'Ya hay una tasa para ese periodo; las tasas de meses cargados no se cambian.' });
    const rate = await UsuryRate.create({
      validFrom: from, validTo: to, ibcEA, usuryEA: usuryOf(ibcEA),
      resolution: String(resolution || '').trim(), source: 'manual', createdBy: req.user.accountId,
    });
    await logAudit(req, { action: 'CREATE_USURY_RATE', module: 'INTEREST', targetId: rate._id, details: { validFrom, validTo, ibcEA, usuryEA: rate.usuryEA, resolution: rate.resolution } });
    res.status(201).json({ success: true, data: rate });
  } catch (error) {
    res.status(500).json({ success: false, message: 'No se pudo guardar la tasa de usura' });
  }
});

const AGENCY_EDITORS = ['tenant_admin', 'superadmin'];
// A residential complex uses the same policy for its late interest (Ley 675, art. 30)
const projectScope = [tenantMiddleware, requireBusinessType('real_estate', 'residential_complex'), companyMiddleware];
const isComplex = (req) => businessTypeOf(req.user) === 'residential_complex';
// Who reads the policy: a complex's team that sees its charges or payments, as well as who configures it
const POLICY_READERS = {
  real_estate: [PERMISSIONS.CONFIG_TENANT, PERMISSIONS.LOTES_VIEW],
  residential_complex: [PERMISSIONS.CONFIG_TENANT, PERMISSIONS.COBROS_VIEW, PERMISSIONS.RECAUDOS_VIEW],
};
const canReadPolicy = (req, res, next) => checkAnyPermission(POLICY_READERS[isComplex(req) ? 'residential_complex' : 'real_estate'])(req, res, next);

const policyAnswer = (tenant, company) => ({
  tenant: tenant?.interestPolicy || {},
  project: company?.interestPolicy || {},
  effective: resolveInterestPolicy(tenant?.interestPolicy, company?.interestPolicy),
});

/** GET /api/interest/policy?companyId=: the agency values, the project's own and the result. */
router.get('/policy', ...projectScope, canReadPolicy, async (req, res, next) => {
  try {
    const [tenant, company, usury] = await Promise.all([
      Tenant.findById(req.user.tenantId).select('interestPolicy').lean(),
      Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId }).select('interestPolicy').lean(),
      currentUsury(),
    ]);
    res.json({ success: true, data: { ...policyAnswer(tenant, company), usury: usury.rate, stale: usury.stale } });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/interest/policy?companyId= { scope, policy }: `tenant` changes the agency defaults (its
 * owner only); `project` changes the active project (CONFIG_TENANT, on a project assigned to them).
 * A residential complex always changes its own (its only Company): the scope it sends is ignored.
 * A null field goes back to inheriting.
 */
router.put('/policy', ...projectScope, async (req, res, next) => {
  try {
    const { policy: input } = req.body || {};
    const scope = isComplex(req) ? 'project' : req.body?.scope;
    if (!['tenant', 'project'].includes(scope)) return res.status(400).json({ success: false, message: 'Indica si cambias los valores de la inmobiliaria o los del proyecto.' });
    if (scope === 'tenant' && !AGENCY_EDITORS.includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Solo el dueño de la inmobiliaria cambia sus valores por defecto.' });
    }
    if (scope === 'project' && !hasPermission(req.user.role, PERMISSIONS.CONFIG_TENANT, req.user.businessType)) {
      return res.status(403).json({ success: false, message: isComplex(req) ? 'No tienes permiso para configurar el conjunto.' : 'No tienes permiso para configurar el proyecto.' });
    }
    const [tenant, company, usury] = await Promise.all([
      Tenant.findById(req.user.tenantId),
      Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId }),
      currentUsury(),
    ]);
    const target = scope === 'tenant' ? tenant : company;
    const before = target.interestPolicy || {};
    const { policy, warnings } = validateInterestPolicy(input, {
      stored: before,
      base: scope === 'project' ? tenant.interestPolicy : {},
      usuryEA: usury.rate?.usuryEA ?? null,
    });
    // The agency values are inherited: every project must still have a complete policy with them
    if (scope === 'tenant') {
      const projects = await Company.find({ tenantId: req.user.tenantId, interestPolicy: { $exists: true } }).select('name interestPolicy').lean();
      for (const project of projects) {
        try {
          validateInterestPolicy({}, { stored: project.interestPolicy, base: policy, usuryEA: usury.rate?.usuryEA ?? null });
        } catch (error) {
          return res.status(error.statusCode || 400).json({ success: false, message: `Con este cambio el proyecto «${project.name}» queda mal configurado: ${error.message} Corrige primero ese proyecto.` });
        }
      }
    }
    target.interestPolicy = policy;
    target.markModified('interestPolicy');
    await target.save();
    await logAudit(req, {
      action: 'UPDATE_INTEREST_POLICY', module: 'INTEREST', targetId: target._id, details: { scope, before, after: policy },
    });
    res.json({ success: true, data: { ...policyAnswer(tenant, company), warnings } });
  } catch (error) {
    next(error);
  }
});

export default router;
