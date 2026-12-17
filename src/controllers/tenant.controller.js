import mongoose from 'mongoose';
import Tenant from '../models/Tenant.js';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE, businessTypeOf } from '../config/businessTypes.js';
import { mayBeKnownByOthers, needsPasswordLink, replacePassword } from '../utils/passwordSetup.js';
import { tenantFor } from '../utils/companyView.js';
import { loadMessagingSetting, notifyStatusChange, sendWelcome, whatsappNumber } from '../services/tenantMessages.service.js';

/**
 * Superadmin can create a brand new Tenant (Enterprise) along with its first Tenant Administrator.
 * The admin's WhatsApp (adminPhone) is required and kept on the account: Operix's welcome
 * (plataforma_bienvenida, by WhatsApp and email) goes there with a one-time link to create the password. When the welcome
 * cannot go out the tenant is still created and `welcome.reason` says why («Reenviar bienvenida»).
 * marketingOptIn: the inmobiliaria accepts Operix's news.
 * projectName: the name of its first project; without one the project takes the inmobiliaria's name.
 * businessType: real_estate (default) or residential_complex (one apartments project named after it).
 * useExistingAccount: true reuses the account of an email that already exists (409 ACCOUNT_EXISTS asks for it).
 * Its password stays, unless it may be the person's ID number (replacesPassword in the 409, passwordReplaced
 * in the answer). The welcome carries the link to create one when it is replaced or when the person never
 * got to create it (needsPassword in the 409, passwordLink in the answer). automaticWelcome in the 409 says
 * whether that welcome goes out on its own.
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
      businessType: requestedType,
      useExistingAccount,
    } = req.body;

    if (!tenantName || !email) {
      return next(new AppError('All fields are required', 400));
    }
    // Checked before anything is written: the type cannot change once the tenant exists
    const businessType = requestedType ?? DEFAULT_BUSINESS_TYPE;
    if (!BUSINESS_TYPES.includes(businessType)) {
      return next(new AppError('El tipo de negocio no es válido.', 400));
    }

    // The email as the model stores it (lowercase, trimmed), so " Ana@X.com" finds ana@x.com
    const accountEmail = String(email).trim().toLowerCase();
    const existingAccount = await UserAccount.findOne({ email: accountEmail });

    let needsPassword = false;
    let replacesPassword = false;
    if (existingAccount) {
      if (existingAccount.status !== 'active' || existingAccount.noAccess) {
        return next(new AppError('Esa cuenta no puede entrar a Operix. Actívala primero o usa otro correo.', 400));
      }
      replacesPassword = await mayBeKnownByOthers(existingAccount);
      needsPassword = replacesPassword || needsPasswordLink(existingAccount);
      // Never silently attach a business to someone's account: the superadmin confirms it first.
      // A platform account (superadmin) is allowed, as in createUser, which only blocks it for a tenant admin
      if (useExistingAccount !== true) {
        const memberships = await User.find({ accountId: existingAccount._id, status: 'active', role: { $ne: 'cliente' } }).populate('tenantId', 'name').lean();
        const businesses = [...new Set(memberships.map((m) => m.tenantId?.name).filter(Boolean))];
        const setting = await loadMessagingSetting();
        return res.status(409).json({
          success: false,
          code: 'ACCOUNT_EXISTS',
          message: 'Ya existe una cuenta con ese correo.',
          data: {
            fullName: existingAccount.fullName, businesses, needsPassword, replacesPassword,
            automaticWelcome: Boolean(setting.automatic?.welcome),
          },
        });
      }
    } else if (!fullName || !password) {
      // A new account (also when useExistingAccount came true but nobody has that email)
      return next(new AppError('All fields are required', 400));
    }

    const adminWhatsApp = whatsappNumber(adminPhone);
    if (!adminWhatsApp) {
      return next(new AppError('Escribe el WhatsApp del administrador: un celular colombiano de 10 dígitos o un número con su indicativo (+).', 400));
    }

    // Decided once, outside the transaction: a retried callback must not see a phone it never saved
    const fillsPhone = Boolean(existingAccount) && !existingAccount.phone;

    const isComplex = businessType === 'residential_complex';
    // A complex has one project, named after it and always apartments; the body's project fields do not apply
    const firstProjectName = isComplex ? tenantName : (String(projectName || '').trim() || tenantName);
    // With a slug, as /auth/register: the unique index takes a single project without one
    const baseSlug = String(firstProjectName).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') || 'proyecto';

    // Tenant, account, membership and project go together: a failed one leaves nothing behind
    const session = await mongoose.startSession();
    let newTenant; let account; let membership; let defaultCompany; let passwordLink; let passwordReplaced = false;
    try {
      await session.withTransaction(async () => {
        [newTenant] = await Tenant.create([{
          name: tenantName,
          status: 'active',
          businessType,
          nit: nit,
          address: tenantAddress,
          phone: tenantPhone,
          email: tenantEmail,
          platformMessages: marketingOptIn === true ? { marketingOptIn: true, marketingOptInAt: new Date() } : { marketingOptIn: false },
        }], { session });

        if (existingAccount) {
          account = existingAccount;
          // Not replaced after all when the person created a password in the meantime: no link either
          passwordReplaced = replacesPassword && await replacePassword(account, session);
          passwordLink = replacesPassword ? passwordReplaced : needsPassword;
          // Name and document stay as they are. The phone fills a gap, or replaces the one another
          // inmobiliaria may have written, as the password: the link goes to it
          if (passwordReplaced) {
            await UserAccount.updateOne({ _id: account._id }, { phone: adminWhatsApp }, { session });
          } else if (fillsPhone) {
            // The filter keeps a phone saved in the meantime
            await UserAccount.updateOne({ _id: account._id, $or: [{ phone: { $exists: false } }, { phone: null }, { phone: '' }] }, { phone: adminWhatsApp }, { session });
          }
        } else {
          passwordLink = true;
          [account] = await UserAccount.create([{
            email: accountEmail,
            passwordHash: password,
            fullName,
            documentoIdentidad,
            phone: adminWhatsApp,
            role: 'user',
          }], { session });
        }

        [membership] = await User.create([{
          accountId: account._id,
          tenantId: newTenant._id,
          role: 'tenant_admin',
        }], { session });

        [defaultCompany] = await Company.create([{
          tenantId: newTenant._id,
          name: firstProjectName,
          slug: `${baseSlug}-${Date.now().toString().slice(-6)}`,
          nit: nit,
          address: tenantAddress,
          phone: tenantPhone,
          email: tenantEmail,
          propertyType: isComplex ? 'apartamentos' : (propertyType || 'lotes'),
        }], { session });
      });
    } finally {
      await session.endSession();
    }

    // Set in memory only once the update is committed
    if (fillsPhone || passwordReplaced) account.phone = adminWhatsApp;

    // Operix's welcome, from Operix's number; a failure never undoes the creation.
    // An existing account that keeps its password only gets the link to sign in
    const welcome = await sendWelcome(newTenant, { account, passwordLink, actor: req.user });

    res.status(201).json({
      success: true,
      message: 'Enterprise and Admin created successfully',
      data: {
        tenant: newTenant,
        admin: { _id: account._id, fullName: account.fullName, email: account.email },
        membership,
        company: defaultCompany,
        welcome,
        passwordLink,
        passwordReplaced,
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
      data: { tenant: tenantFor(req.user, tenant) },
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
