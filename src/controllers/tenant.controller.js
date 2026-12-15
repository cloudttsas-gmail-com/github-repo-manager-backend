import Tenant from '../models/Tenant.js';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { notifyStatusChange, sendWelcome, whatsappNumber } from '../services/tenantMessages.service.js';

/**
 * Superadmin can create a brand new Tenant (Enterprise) along with its first Tenant Administrator.
 * The admin's WhatsApp (adminPhone) is required and kept on the account: Operix's welcome
 * (plataforma_bienvenida, by WhatsApp and email) goes there with a one-time link to create the password. When the welcome
 * cannot go out the tenant is still created and `welcome.reason` says why («Reenviar bienvenida»).
 * marketingOptIn: the inmobiliaria accepts Operix's news.
 * projectName: the name of its first project; without one the project takes the inmobiliaria's name.
 */
export const createTenantWithAdmin = async (req, res, next) => {
  try {
    const { 
      tenantName, 
      fullName, 
      email, 
      password, 
      nit, 
      documentoIdentidad, 
      tenantAddress, 
      tenantPhone, 
      tenantEmail,
      propertyType,
      adminPhone,
      marketingOptIn,
      projectName,
    } = req.body;

    if (!tenantName || !fullName || !email || !password) {
      return next(new AppError('All fields are required', 400));
    }
    const adminWhatsApp = whatsappNumber(adminPhone);
    if (!adminWhatsApp) {
      return next(new AppError('Escribe el WhatsApp del administrador: un celular colombiano de 10 dígitos o un número con su indicativo (+).', 400));
    }

    // Check if email already registered globally
    const existingAccount = await UserAccount.findOne({ email });
    if (existingAccount) {
      return next(new AppError('This email is already registered in the platform', 400));
    }

    // 1. Create the Tenant
    const newTenant = await Tenant.create({
      name: tenantName,
      status: 'active',
      nit: nit,
      address: tenantAddress,
      phone: tenantPhone,
      email: tenantEmail,
      platformMessages: marketingOptIn === true ? { marketingOptIn: true, marketingOptInAt: new Date() } : { marketingOptIn: false },
    });

    // 2. Create the UserAccount
    const newAccount = await UserAccount.create({
      email,
      passwordHash: password,
      fullName,
      documentoIdentidad,
      phone: adminWhatsApp,
      role: 'user',
    });

    // 3. Create the User membership (tenant_admin)
    const membership = await User.create({
      accountId: newAccount._id,
      tenantId: newTenant._id,
      role: 'tenant_admin',
    });

    // 4. Create a default Company for this new Enterprise
    // With a slug, as /auth/register: the unique index takes a single project without one
    const firstProjectName = String(projectName || '').trim() || tenantName;
    const baseSlug = String(firstProjectName).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') || 'proyecto';
    const defaultCompany = await Company.create({
      tenantId: newTenant._id,
      name: firstProjectName,
      slug: `${baseSlug}-${Date.now().toString().slice(-6)}`,
      nit: nit,
      address: tenantAddress,
      phone: tenantPhone,
      email: tenantEmail,
      propertyType: propertyType || 'lotes',
    });

    // 5. Operix's welcome, from Operix's number; a failure never undoes the creation
    const welcome = await sendWelcome(newTenant, { account: newAccount, passwordLink: true, actor: req.user });

    res.status(201).json({
      success: true,
      message: 'Enterprise and Admin created successfully',
      data: {
        tenant: newTenant,
        admin: newAccount,
        membership,
        company: defaultCompany,
        welcome,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Superadmin can list all tenants
 */
export const getAllTenants = async (req, res, next) => {
  try {
    const tenants = await Tenant.find({}).sort({ createdAt: -1 });
    res.json({
      success: true,
      data: { tenants },
    });
  } catch (error) {
    next(error);
  }
};

export const updateTenant = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { 
      name, 
      subscriptionStart, 
      subscriptionEnd, 
      activeModules, 
      status, 
      nit,
      address,
      phone,
      email,
      businessType,
    } = req.body;

    const tenant = await Tenant.findById(id);
    if (!tenant) {
      return next(new AppError('Tenant not found', 404));
    }

    // Fixed at creation: the same value is harmless, another one is refused before saving anything
    if (businessType !== undefined && businessType !== businessTypeOf(tenant)) {
      return next(new AppError('El tipo de negocio no se puede cambiar después de crear la empresa.', 400));
    }

    const statusBefore = tenant.status;
    if (name) tenant.name = name;
    if (subscriptionStart) tenant.subscriptionStart = subscriptionStart;
    if (subscriptionEnd) tenant.subscriptionEnd = subscriptionEnd;
    if (activeModules) tenant.activeModules = activeModules;
    if (status) tenant.status = status;
    if (nit !== undefined) tenant.nit = nit;
    if (address !== undefined) tenant.address = address;
    if (phone !== undefined) tenant.phone = phone;
    if (email !== undefined) tenant.email = email;

    await tenant.save();

    // Suspended or reactivated: Operix tells the admin (plataforma_cuenta_suspendida / _reactivada)
    const platformMessage = await notifyStatusChange(tenant, statusBefore, tenant.status, req.user);

    res.json({
      success: true,
      data: { tenant, platformMessage },
    });
  } catch (error) {
    next(error);
  }
};

export const getMyTenant = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      return next(new AppError('Tenant not found', 404));
    }
    res.json({
      success: true,
      data: { tenant },
    });
  } catch (error) {
    next(error);
  }
};

export const updateMyTenant = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const { name, nit, address, phone, email, city, legalRepresentative } = req.body;

    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      return next(new AppError('Tenant not found', 404));
    }

    if (name) tenant.name = name;
    if (nit !== undefined) tenant.nit = nit;
    if (address !== undefined) tenant.address = address;
    if (phone !== undefined) tenant.phone = phone;
    if (email !== undefined) tenant.email = email;
    if (city !== undefined) tenant.city = String(city ?? '').trim();
    // Who signs the contracts for the agency (only the known fields, as text)
    if (legalRepresentative && typeof legalRepresentative === 'object') {
      for (const key of ['name', 'idType', 'idNumber', 'idIssuedIn']) {
        if (legalRepresentative[key] !== undefined) tenant.set(`legalRepresentative.${key}`, String(legalRepresentative[key] ?? '').trim());
      }
    }

    await tenant.save();

    res.json({
      success: true,
      data: { tenant },
    });
  } catch (error) {
    next(error);
  }
};
