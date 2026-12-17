import Company, { WHATSAPP_CONNECTION_FIELDS } from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import AppError from '../utils/AppError.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { logAudit } from '../utils/auditLogger.js';
import { validatePricing } from '../services/pricingRules.js';
import { loadPlans } from '../services/pricing.service.js';
import { companyFor } from '../utils/companyView.js';

/**
 * Get all companies for the current tenant.
 * If superadmin, return all tenants (enterprises) instead, or with ?scope=all every project of
 * every tenant with its tenant's name (the top bar picker), so the superadmin opens a real project.
 */
export const getCompanies = async (req, res, next) => {
  try {
    if (req.user.role === 'superadmin' && req.query.scope === 'all') {
      const tenants = await Tenant.find({}, 'name status businessType').lean();
      const tenantById = new Map(tenants.map((t) => [String(t._id), t]));
      const companies = (await Company.find({}).sort({ name: 1 }))
        .filter((c) => tenantById.has(String(c.tenantId)))
        .map((c) => {
          const tenant = tenantById.get(String(c.tenantId));
          return { ...c.toJSON(), tenantName: tenant.name, tenantStatus: tenant.status, tenantBusinessType: businessTypeOf(tenant) };
        });
      return res.json({ success: true, data: { companies } });
    }

    // Check if superadmin (we use req.user.role from the JWT)
    if (req.user.role === 'superadmin') {
      const tenants = await Tenant.find({}).sort({ createdAt: -1 });
      
      // Map tenants to company-like objects for frontend compatibility
      const mappedAsCompanies = tenants.map((t) => ({
        _id: t._id,
        name: t.name,
        status: t.status === 'suspended' ? 'inactive' : 'active',
        propertyType: 'lotes', // default for superadmin view
      }));

      return res.json({
        success: true,
        data: { companies: mappedAsCompanies },
      });
    }

    const { tenantId } = req.user;
    const companies = await Company.find({ tenantId }).sort({ createdAt: -1 });

    res.json({
      success: true,
      data: { companies: companies.map((company) => companyFor(req.user, company)) },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get a single company by ID.
 */
export const getCompany = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const companyId = req.params.id;

    let company = await Company.findOne({ _id: companyId, tenantId });

    // Fallback for superadmin: if they selected a tenant instead of a company
    if (!company && req.user.role === 'superadmin') {
      company = await Company.findOne({ tenantId }).sort({ createdAt: 1 });
    }

    if (!company) {
      return next(new AppError('Company not found', 404));
    }

    if (!company.slug) {
      // Basic slugification
      const baseSlug = company.name
        .toLowerCase()
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      
      // Attempt to save (if unique constraint fails, it will throw, which is fine for now)
      company.slug = baseSlug || company._id.toString();
      await company.save();
    }

    res.json({
      success: true,
      data: { company: companyFor(req.user, company) },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Create a new company within the tenant.
 */
export const createCompany = async (req, res, next) => {
  try {
    const { name, rfc, nit, address, phone, email, propertyType } = req.body;
    const { tenantId } = req.user;

    if (!name) {
      return next(new AppError('Company name is required', 400));
    }
    // req.user.businessType is the resolved tenant's, also the one a superadmin chose
    if (req.user.businessType === 'residential_complex') {
      return next(new AppError('Un conjunto tiene un solo proyecto. Las torres se crean como parte de él.', 409));
    }
    // The superadmin creates the project in the inmobiliaria it names (tenantMiddleware set it as the
    // context); without one it would land in the platform's own tenant
    if (req.user.role === 'superadmin' && !req.body.tenantId) {
      return next(new AppError('Elige la inmobiliaria del proyecto', 400));
    }

    // Only the superadmin chooses the Operix plan of a new project; otherwise it starts in auto
    let chosen = { mode: 'auto' };
    if (req.user.role === 'superadmin' && req.body.pricing) {
      const checked = validatePricing(req.body.pricing, await loadPlans(req.user.businessType));
      if (checked.errors.length) return next(new AppError(checked.errors.join('. '), 400));
      chosen = checked.pricing;
    }

    // Basic slugification
    const baseSlug = name
      .toLowerCase()
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    const company = await Company.create({
      tenantId,
      name,
      slug: `${baseSlug}-${Date.now().toString().slice(-4)}`,
      rfc,
      nit,
      address,
      phone,
      email,
      ...(propertyType && { propertyType }),
      pricing: { ...chosen, assignedAt: new Date(), assignedBy: req.user.accountId || req.user._id },
    });
    if (chosen.mode === 'fixed') {
      await logAudit(req, {
        action: 'PLATFORM_PLANS_SET_PROJECT_PLAN', module: 'PLATFORM_PLANS', targetId: String(company._id),
        details: { projectName: company.name, tenantId: String(company.tenantId), before: null, after: chosen },
      });
    }

    res.status(201).json({
      success: true,
      data: { company },
    });
  } catch (error) {
    next(error);
  }
};

// The only project of a complex stays on and of apartments: without it the business cannot be used,
// and a new one cannot be created. Suspending is done on the tenant.
const FIXED_PROJECT_ERROR = 'El proyecto de un conjunto no se puede desactivar, eliminar ni cambiar de tipo de inmueble.';
const isComplexProject = async (company) => businessTypeOf(await Tenant.findById(company.tenantId).select('businessType')) === 'residential_complex';

/**
 * Update a company.
 */
export const updateCompany = async (req, res, next) => {
  try {
    const { name, rfc, status, nit, address, phone, email, bankInfo, integrations, bankAccounts, logo, projectLogo, propertyType } = req.body;
    const { tenantId, role, companies = [] } = req.user;
    const companyId = req.params.id;

    // Company and project admins only edit the projects assigned to them, and never switch one off
    const isOwner = ['superadmin', 'tenant_admin'].includes(role);
    if (!isOwner && !companies.some((c) => String(c.id) === String(companyId))) {
      return next(new AppError('Solo puedes configurar los proyectos que tienes asignados', 403));
    }

    // The superadmin configures the project chosen in the top bar, whatever tenant it belongs to
    const company = role === 'superadmin'
      ? await Company.findById(companyId)
      : await Company.findOne({ _id: companyId, tenantId });

    if (!company) {
      return next(new AppError('Company not found', 404));
    }

    const fixedFieldChanges = (status && status !== 'active') || (propertyType !== undefined && propertyType !== company.propertyType);
    if (fixedFieldChanges && await isComplexProject(company)) {
      return next(new AppError(FIXED_PROJECT_ERROR, 409));
    }

    if (name) company.name = name;
    if (rfc !== undefined) company.rfc = rfc;
    if (status && isOwner) company.status = status;
    if (nit !== undefined) company.nit = nit;
    if (address !== undefined) company.address = address;
    if (phone !== undefined) company.phone = phone;
    if (email !== undefined) company.email = email;
    if (bankInfo !== undefined) company.bankInfo = bankInfo;
    if (integrations !== undefined) {
      // The WhatsApp connection is managed by the Meta flow: keep it as stored
      const current = company.integrations?.toObject ? company.integrations.toObject() : (company.integrations || {});
      const next = { ...current, ...integrations };
      WHATSAPP_CONNECTION_FIELDS.forEach((field) => { next[field] = current[field]; });
      delete next.whatsappConnected;
      company.integrations = next;
    }
    if (bankAccounts !== undefined) company.bankAccounts = bankAccounts;
    if (logo !== undefined) company.logo = logo;
    if (projectLogo !== undefined) company.projectLogo = projectLogo;
    if (propertyType !== undefined) company.propertyType = propertyType;

    await company.save();

    res.json({
      success: true,
      data: { company },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Delete (deactivate) a company.
 */
export const deleteCompany = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const companyId = req.params.id;

    const company = await Company.findOne({ _id: companyId, tenantId });

    if (!company) {
      return next(new AppError('Company not found', 404));
    }

    if (await isComplexProject(company)) {
      return next(new AppError(FIXED_PROJECT_ERROR, 409));
    }

    company.status = 'inactive';
    await company.save();

    res.json({
      success: true,
      message: 'Company deactivated successfully',
    });
  } catch (error) {
    next(error);
  }
};

export const getCompanyPublic = async (req, res, next) => {
  try {
    const company = await Company.findById(req.params.id).select('name status propertyType');
    if (!company) {
      return res.status(404).json({ success: false, message: 'Inmobiliaria no encontrada' });
    }
    res.json({ success: true, data: company });
  } catch (error) {
    next(error);
  }
};
