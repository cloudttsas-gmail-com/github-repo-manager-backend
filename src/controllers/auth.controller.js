import mongoose from 'mongoose';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import Tenant from '../models/Tenant.js';
import Company from '../models/Company.js';
import UserCompany from '../models/UserCompany.js';
import AppError from '../utils/AppError.js';
import { businessTypeOf } from '../config/businessTypes.js';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { visibleEmail, passwordMatches, MIN_PORTAL_PASSWORD } from '../utils/portalAccount.js';
import { findPasswordSetupAccount, consumePasswordSetupToken } from '../utils/passwordSetup.js';
import { consumeEmailChange, emailNotice, escapeHtml } from '../utils/emailChange.js';
import { sendEmail } from '../utils/notifications.js';
import AuditLog from '../models/AuditLog.js';
import { whatsappNumber } from '../services/tenantMessages.service.js';
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  generateTenantSelectionToken,
  isTokenReplaced,
  verifyTenantSelectionToken,
  setTokenCookies,
  clearTokenCookies,
} from '../utils/jwt.js';
import { clientIpOf } from '../utils/actor.js';
import { consumeOTPCode } from '../utils/otpHelper.js';
import { acceptInvitations } from '../utils/teamInvitation.js';
import { canResetByPhone, phoneKey, phoneProof } from '../utils/sharedAccount.js';
import { MEMBERSHIP_TENANT_FIELDS, teamMembershipsOf } from '../services/businesses.service.js';
import { companyFor, tenantFor } from '../utils/companyView.js';
import { stackForLog } from '../utils/logPrivacy.js';
import { documentSpellings, exactFirst } from '../utils/identityDocument.js';

/**
 * Build JWT payload for a given membership.
 */
const buildTokenPayload = async (account, membership) => {
  // Handle populated vs non-populated tenantId
  const tenantId = membership.tenantId?._id
    ? membership.tenantId._id.toString()
    : membership.tenantId.toString();

  // Load companies the user has access to
  let companies = [];

  if (membership.role === 'tenant_admin') {
    // Tenant admins can see all companies in the tenant
    const allCompanies = await Company.find({
      tenantId,
      status: 'active',
    }).select('_id');
    companies = allCompanies.map((c) => ({ id: c._id.toString(), role: 'tenant_admin' }));
  } else {
    const userCompanies = await UserCompany.find({
      userId: membership._id,
      tenantId,
    }).populate('companyId', '_id');
    companies = userCompanies.map((uc) => ({
      id: uc.companyId._id.toString(),
      role: uc.role,
    }));
  }

  const payload = {
    accountId: account._id.toString(),
    userId: membership._id.toString(),
    tenantId,
    role: membership.role,
    companies,
  };

  if (membership.clientId) {
    payload.clientId = membership.clientId.toString();
  }

  return payload;
};

/**
 * Build a clean user response object for the frontend.
 */
const buildUserResponse = (account, membership) => {
  const tenantObj = membership.tenantId; // may be populated object or ObjectId
  return {
    id: account._id.toString(),
    email: visibleEmail(account.email),
    fullName: account.fullName,
    phone: account.phone || '',
    ...(membership.role === 'cliente' ? { cedula: account.documentoIdentidad || '' } : {}),
    profileImage: account.profileImage,
    role: membership.role,
    tenantId: tenantObj?._id ? tenantObj._id.toString() : tenantObj.toString(),
    tenantName: tenantObj?.name || '',
    businessType: businessTypeOf(tenantObj),
    activeModules: tenantObj?.activeModules || ['cobranzas'],
    subscriptionStart: tenantObj?.subscriptionStart,
    subscriptionEnd: tenantObj?.subscriptionEnd,
  };
};

/**
 * POST /auth/register
 * Atomic: creates Tenant + UserAccount + User (tenant_admin) + a default Company.
 */
export const register = async (req, res, next) => {
  try {
    const { fullName, email, password, tenantName, companyName, propertyType } = req.body;
    // Optional WhatsApp of the person who registers. A public sign-up never makes Operix's number write to it
    const phone = whatsappNumber(req.body.phone) || '';

    // Check if account already exists
    const existingAccount = await UserAccount.findOne({ email });
    if (existingAccount) {
      return next(new AppError('Ese correo ya está registrado', 400));
    }

    // 1. Create Tenant
    const tenant = await Tenant.create({
      name: tenantName || `${fullName}'s Team`,
    });

    // 2. Create UserAccount
    const account = await UserAccount.create({
      email,
      passwordHash: password,
      fullName,
      phone,
    });

    // 3. Create User membership (tenant_admin)
    const membership = await User.create({
      accountId: account._id,
      tenantId: tenant._id,
      role: 'tenant_admin',
    });

    // 4. Create a default Company
    const resolvedCompanyName = companyName || 'Mi Empresa';
    const baseSlug = resolvedCompanyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    const company = await Company.create({
      tenantId: tenant._id,
      name: resolvedCompanyName,
      slug: `${baseSlug}-${Date.now().toString().slice(-4)}`,
      propertyType: propertyType || 'lotes',
    });

    // Generate tokens
    const payload = await buildTokenPayload(account, membership);
    const accessToken = generateAccessToken(payload);
    const refreshToken = generateRefreshToken(account._id);

    setTokenCookies(res, accessToken, refreshToken);

    res.status(201).json({
      success: true,
      data: {
        user: {
          ...account.toJSON(),
          role: membership.role,
          tenantId: tenant._id,
          tenantName: tenant.name,
        },
        tenant: tenant.toJSON(),
        company: company.toJSON(),
        accessToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

const maskPhone = (phone) => {
  const value = String(phone || '');
  return value.length > 4 ? '*'.repeat(value.length - 4) + value.slice(-4) : value;
};

/**
 * Send a buyer's code by WhatsApp. A person with properties in several projects has one client (and
 * one membership) per project: each phone gets one code, and once inside the buyer can switch, without
 * another, to the projects with the phone of the code they typed. Only the first phone is named.
 */
const sendBuyerCode = async (clientMemberships, purpose) => {
  const Client = (await import('../models/Client.js')).default;
  const clients = await Client.find({ _id: { $in: clientMemberships.map((m) => m.clientId) } });
  const byId = new Map(clients.map((c) => [c._id.toString(), c]));
  const byPhone = new Map();
  for (const membership of clientMemberships) {
    const client = byId.get(String(membership.clientId));
    const key = phoneKey(client?.phone);
    if (key && !byPhone.has(key)) byPhone.set(key, { client, tenantId: membership.tenantId?._id || membership.tenantId });
  }
  if (byPhone.size === 0) {
    throw new AppError('No tienes un celular registrado para enviarte el código. Pídele a tu inmobiliaria que lo agregue.', 400);
  }

  const { newOTPToken, sendOTPCode } = await import('../utils/otpHelper.js');
  const { agencyName } = await import('../utils/agency.js');
  const otpToken = newOTPToken();
  const phones = [];
  let failure;
  for (const { client, tenantId } of byPhone.values()) {
    try {
      const company = await Company.findById(client.companyId);
      await sendOTPCode(tenantId, client.companyId, client._id, 'phone', client.phone, await agencyName(company, 'Inmobiliaria'), purpose, otpToken);
      phones.push(client.phone);
    } catch (error) {
      failure ||= error;
    }
  }
  if (phones.length === 0) throw failure;
  return { phone: maskPhone(phones[0]), otpToken };
};

/** The active buyer memberships of an account, with active tenants */
const activeClientMemberships = async (accountId) => {
  const memberships = await User.find({ accountId, role: 'cliente', status: 'active' })
    .populate('tenantId', MEMBERSHIP_TENANT_FIELDS);
  return memberships.filter((m) => m.tenantId && m.tenantId.status !== 'suspended' && m.clientId);
};

/**
 * The tokens of a session: a buyer's renews only that portal, a team one only the teams.
 * `verifiedPhone` (phoneProof) is the phone that received the code of a buyer's.
 */
const sessionTokens = async (account, membership, verifiedPhone) => {
  const payload = await buildTokenPayload(account, membership);
  if (membership.role !== 'cliente') return { accessToken: generateAccessToken(payload), refreshToken: generateRefreshToken(account._id) };
  return {
    accessToken: generateAccessToken({ ...payload, ...(verifiedPhone ? { verifiedPhone } : {}) }),
    refreshToken: generateRefreshToken(account._id, { clientMembershipId: membership._id, verifiedPhone }),
  };
};

/** Open the session of one membership (team or buyer): cookies and the user with a new access token */
const openSession = async (res, account, membership, verifiedPhone) => {
  const { accessToken, refreshToken } = await sessionTokens(account, membership, verifiedPhone);
  setTokenCookies(res, accessToken, refreshToken);
  return res.json({
    success: true,
    data: { user: buildUserResponse(account, membership), accessToken },
  });
};

/** The membership and account the code was sent to */
const buyerOfCode = async (vToken) => {
  const membership = await User.findOne({
    clientId: vToken.clientId,
    tenantId: vToken.tenantId,
    role: 'cliente',
    status: 'active',
  }).populate('tenantId', MEMBERSHIP_TENANT_FIELDS);
  if (!membership || membership.tenantId?.status === 'suspended') {
    throw new AppError('Tu acceso al portal no está activo. Pídele ayuda a tu inmobiliaria.', 401);
  }
  const account = await UserAccount.findById(membership.accountId);
  if (!account || account.status !== 'active') {
    throw new AppError('Tu acceso al portal no está activo. Pídele ayuda a tu inmobiliaria.', 401);
  }
  return { membership, account };
};

/**
 * POST /auth/login
 * Step 1: Verify credentials.
 * If user has ONE active membership → return JWT directly.
 * If user has MULTIPLE memberships → return list for selection.
 */
// A hash with the same cost as real passwords, compared when the user does not exist
const DUMMY_HASH = bcrypt.hashSync('operix-no-account', 12);

export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    // Find account with password (supporting email or document number)
    const query = email.includes('@')
      ? { email: email.toLowerCase() }
      : { documentoIdentidad: { $in: documentSpellings(email) } };

    // Two accounts can have one document written in two ways: the one written as typed goes first
    const accounts = await UserAccount.find(query).select('+passwordHash');
    let account = exactFirst(accounts, email, 'documentoIdentidad');

    // On-the-fly auto-onboarding for clients loaded via Excel/massive upload
    if (!account && !email.includes('@')) {
      const Client = (await import('../models/Client.js')).default;
      const client = exactFirst(await Client.find({ idNumber: { $in: documentSpellings(email) } }), email);
      const emailValue = client && (client.email || `${client.idNumber}@portal.com`);

      // The email may already be another person's account: then there is nothing to create here, and
      // the answer is the one of a wrong password
      if (client && !(await UserAccount.exists({ email: emailValue.toLowerCase() }))) {
        const defaultPassword = client.idNumber;

        account = await UserAccount.create({
          email: emailValue,
          passwordHash: defaultPassword,
          fullName: client.name,
          documentoIdentidad: client.idNumber,
        });

        const UserModel = (await import('../models/User.js')).default;
        await UserModel.create({
          accountId: account._id,
          tenantId: client.tenantId,
          role: 'cliente',
          clientId: client._id,
        });

        console.log(`[AUTH_LOGIN] On-the-fly UserAccount & User created for client: ${client._id}`);
        
        // Re-query account to include passwordHash
        account = await UserAccount.findById(account._id).select('+passwordHash');
      }
    }

    // An unknown user costs the same hash check as a wrong password, so neither the message
    // nor the time tells whether the document or email has an account
    let passwordOk = account
      ? await passwordMatches(account, password)
      : (await bcrypt.compare(String(password), DUMMY_HASH), false);
    for (const other of accounts) {
      if (passwordOk) break;
      if (other === account || !await passwordMatches(other, password)) continue;
      account = other;
      passwordOk = true;
    }
    // A profile without access (an advisor loaded by the import) never signs in, whatever is typed
    if (!passwordOk || account.noAccess) {
      return next(new AppError('Usuario o contraseña incorrectos', 401));
    }

    if (account.status !== 'active') {
      return next(new AppError('Esta cuenta está desactivada. Pídele ayuda a tu inmobiliaria.', 401));
    }

    // Find all active memberships
    const memberships = await User.find({
      accountId: account._id,
      status: 'active',
    }).populate('tenantId', MEMBERSHIP_TENANT_FIELDS);

    // Filter memberships with active tenants
    const activeMemberships = memberships.filter(
      (m) => m.tenantId && m.tenantId.status !== 'suspended'
    );

    if (activeMemberships.length === 0) {
      return next(new AppError('Tu acceso no está activo. Pídele ayuda a tu inmobiliaria.', 401));
    }

    // Update last login
    account.lastLogin = new Date();
    await account.save({ validateBeforeSave: false });

    // A buyer signs in with a code sent to their phone. Another company can register a buyer with
    // the email of someone's team account, so a team membership wins in the panel login and the
    // buyer flow runs only without one, or when the client portal asks for it
    const clientMemberships = activeMemberships.filter((m) => m.role === 'cliente');
    const teamMemberships = activeMemberships.filter((m) => m.role !== 'cliente');
    if (clientMemberships.length > 0 && teamMemberships.length === 0 && req.body.portal !== 'cliente') {
      // A buyer in the company sign-in: say where to go before a code is spent
      return res.status(403).json({
        success: false,
        code: 'BUYER_ACCOUNT',
        message: 'Esta cuenta es de comprador. Entra por el portal cliente.',
      });
    }
    if (clientMemberships.length > 0 && req.body.portal === 'cliente') {
      const sent = await sendBuyerCode(clientMemberships, 'login');
      return res.json({ success: true, data: { requiresOtp: true, ...sent } });
    }

    if (teamMemberships.length === 1) {
      // Single membership — generate JWT directly
      const membership = teamMemberships[0];
      const payload = await buildTokenPayload(account, membership);
      const accessToken = generateAccessToken(payload);
      const refreshToken = generateRefreshToken(account._id);

      setTokenCookies(res, accessToken, refreshToken);

      return res.json({
        success: true,
        data: {
          requiresTenantSelection: false,
          user: buildUserResponse(account, membership),
          accessToken,
        },
      });
    }

    // Multiple memberships — return list for selection
    return res.json({
      success: true,
      data: {
        requiresTenantSelection: true,
        selectionToken: generateTenantSelectionToken(account._id),
        memberships: teamMemberships.map((m) => ({
          userId: m._id,
          tenantId: m.tenantId._id,
          tenantName: m.tenantId.name,
          businessType: businessTypeOf(m.tenantId),
          role: m.role,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/verify-client-otp
 * The session is issued for the client the code was sent to, never for ids sent in the body.
 */
export const verifyClientOtp = async (req, res, next) => {
  try {
    const { otpCode, otpToken } = req.body;
    // Only a sign-in code opens the portal (not one asked for a payment or a statement)
    const vToken = await consumeOTPCode(otpToken, otpCode, { purpose: 'login' });
    const { membership, account } = await buyerOfCode(vToken);
    return openSession(res, account, membership, phoneProof(vToken.destination));
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/client-password/request { document }
 * A buyer who forgot the password asks for a code to the phone the company has on file.
 * The answer is the same whether or not the document has access, so it never tells who is a
 * buyer: an unknown document, one without a phone or one that already asked for several codes
 * gets a token that matches no code. So does an account a phone is not enough for (canResetByPhone).
 */
export const RESET_REQUEST_MESSAGE = 'Si ese documento tiene acceso al portal, te enviamos un código por WhatsApp al celular registrado.';

export const requestClientPasswordReset = async (req, res, next) => {
  try {
    const document = String(req.body?.document || '').trim();
    if (!document) return next(new AppError('Escribe tu número de documento', 400));
    let otpToken = crypto.randomBytes(32).toString('hex');
    const account = exactFirst(await UserAccount.find({ documentoIdentidad: { $in: documentSpellings(document) } }), document, 'documentoIdentidad');
    const memberships = account && account.status === 'active' ? await activeClientMemberships(account._id) : [];
    if (memberships.length > 0 && await canResetByPhone(account, memberships.map((m) => m.clientId))) {
      try {
        ({ otpToken } = await sendBuyerCode(memberships, 'password_reset'));
      } catch (error) {
        // No phone on file (400) or too many codes (429): answer as if nothing happened.
        // A failed WhatsApp send (502) is not about the document, so the buyer hears about it
        if (![400, 429].includes(error.statusCode)) throw error;
      }
    }
    res.json({ success: true, message: RESET_REQUEST_MESSAGE, data: { otpToken } });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/client-password/reset { otpToken, otpCode, password }
 * Sets the new password and opens the portal.
 */
export const resetClientPassword = async (req, res, next) => {
  try {
    const { otpToken, otpCode, password } = req.body || {};
    if (typeof password !== 'string' || password.length < MIN_PORTAL_PASSWORD) {
      return next(new AppError(`La contraseña debe tener al menos ${MIN_PORTAL_PASSWORD} caracteres`, 400));
    }
    const vToken = await consumeOTPCode(otpToken, otpCode, { purpose: 'password_reset' });
    const { membership, account } = await buyerOfCode(vToken);
    // Again: the account may have joined a team since the code was sent
    const clientIds = (await activeClientMemberships(account._id)).map((m) => m.clientId);
    if (!(await canResetByPhone(account, clientIds))) return next(new AppError('Código de verificación incorrecto o expirado', 400));
    const withPassword = await UserAccount.findById(account._id).select('+passwordHash');
    withPassword.passwordHash = password;
    await withPassword.save({ validateBeforeSave: false });
    return openSession(res, account, membership, phoneProof(vToken.destination));
  } catch (error) {
    next(error);
  }
};

/**
 * The clients of the account this session may open: its own and the ones with the phone that received
 * its code. The code only proved that phone, and each company writes the one of its buyers.
 */
const reachableClients = async (req, memberships) => {
  const Client = (await import('../models/Client.js')).default;
  const clients = await Client.find({ _id: { $in: memberships.map((m) => m.clientId) } })
    .select('companyId phone').populate('companyId', 'name');
  return clients.filter((c) => c._id.equals(req.user.clientId)
    || (phoneKey(c.phone) && phoneProof(c.phone) === req.user.verifiedPhone));
};

/**
 * GET /auth/client-projects
 * The projects where the signed-in buyer has properties, to switch between them.
 */
export const getClientProjects = async (req, res, next) => {
  try {
    if (req.user.role !== 'cliente') return next(new AppError('Solo para compradores', 403));
    const memberships = await activeClientMemberships(req.user.accountId);
    const projects = (await reachableClients(req, memberships)).map((c) => {
      const membership = memberships.find((m) => String(m.clientId) === c._id.toString());
      return {
        clientId: c._id.toString(),
        projectName: c.companyId?.name || '',
        tenantName: membership?.tenantId?.name || '',
        current: c._id.toString() === String(req.user.clientId),
      };
    });
    res.json({ success: true, data: { projects } });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/switch-client { clientId }
 * Opens another project of the same buyer account and phone (already verified by its code).
 */
export const switchClient = async (req, res, next) => {
  try {
    if (req.user.role !== 'cliente') return next(new AppError('Solo para compradores', 403));
    const memberships = await activeClientMemberships(req.user.accountId);
    const client = (await reachableClients(req, memberships)).find((c) => String(c._id) === String(req.body?.clientId));
    const membership = client && memberships.find((m) => String(m.clientId) === String(client._id));
    if (!membership) return next(new AppError('No tienes inmuebles en ese proyecto', 404));
    const account = await UserAccount.findById(req.user.accountId);
    if (!account || account.status !== 'active') {
      return next(new AppError('Tu acceso al portal no está activo. Pídele ayuda a tu inmobiliaria.', 401));
    }
    return openSession(res, account, membership, req.user.verifiedPhone);
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /auth/client-password { currentPassword, password }
 * The buyer changes the password from Mi perfil.
 */
export const changeClientPassword = async (req, res, next) => {
  try {
    if (req.user.role !== 'cliente') return next(new AppError('Solo para compradores', 403));
    const { currentPassword, password } = req.body || {};
    if (typeof password !== 'string' || password.length < MIN_PORTAL_PASSWORD) {
      return next(new AppError(`La contraseña nueva debe tener al menos ${MIN_PORTAL_PASSWORD} caracteres`, 400));
    }
    const account = await UserAccount.findById(req.user.accountId).select('+passwordHash');
    if (!account || !(await account.comparePassword(String(currentPassword || '')))) {
      return next(new AppError('La contraseña actual no es correcta', 400));
    }
    account.passwordHash = password;
    await account.save({ validateBeforeSave: false });
    res.json({ success: true, message: 'Contraseña actualizada' });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/select-tenant
 * Step 2 (only if multiple memberships): select which tenant to work with.
 * Requires the selection token that /auth/login returns after checking the password.
 */
export const selectTenant = async (req, res, next) => {
  try {
    const { selectionToken, tenantId } = req.body;

    if (!selectionToken || !tenantId) {
      return next(new AppError('Elige con qué empresa quieres entrar', 400));
    }

    let decoded;
    try {
      decoded = verifyTenantSelectionToken(selectionToken);
    } catch {
      return next(new AppError('La selección de equipo expiró. Inicia sesión de nuevo.', 401));
    }

    const account = await UserAccount.findById(decoded.accountId);
    if (!account || account.status !== 'active' || isTokenReplaced(decoded, account)) {
      return next(new AppError('Tu cuenta no está activa. Inicia sesión de nuevo.', 401));
    }

    // A buyer membership never opens without its phone code
    const membership = await User.findOne({
      accountId: account._id,
      tenantId: tenantId,
      status: 'active',
      role: { $ne: 'cliente' },
    }).populate('tenantId', MEMBERSHIP_TENANT_FIELDS);

    if (!membership) {
      return next(new AppError('No tienes acceso activo a esa empresa', 401));
    }

    if (membership.tenantId.status === 'suspended') {
      return next(new AppError('Esta empresa está suspendida', 403));
    }

    return await openSession(res, account, membership);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/switch-tenant { tenantId }
 * Opens another business of the signed-in account without asking for the password again.
 * The membership comes from the database, never from the token or the body.
 */
export const switchTenant = async (req, res, next) => {
  try {
    if (req.user.role === 'cliente') return next(new AppError('Solo para el equipo', 403));
    const { tenantId } = req.body || {};
    if (typeof tenantId !== 'string' || !mongoose.isValidObjectId(tenantId)) {
      return next(new AppError('Elige a qué negocio quieres cambiar', 400));
    }
    const account = await UserAccount.findById(req.user.accountId);
    if (!account || account.status !== 'active') {
      return next(new AppError('Tu cuenta no está activa. Inicia sesión de nuevo.', 401));
    }
    const membership = (await teamMembershipsOf(account._id))
      .find((m) => m.tenantId._id.equals(tenantId));
    if (!membership) return next(new AppError('No tienes acceso activo a ese negocio', 403));
    return await openSession(res, account, membership);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /auth/businesses
 * The businesses the signed-in account can open, with the one of this session marked.
 */
export const getBusinesses = async (req, res, next) => {
  try {
    if (req.user.role === 'cliente') return next(new AppError('Solo para el equipo', 403));
    const memberships = await teamMembershipsOf(req.user.accountId);
    res.json({
      success: true,
      data: {
        businesses: memberships.map((m) => ({
          tenantId: m.tenantId._id.toString(),
          name: m.tenantId.name,
          businessType: businessTypeOf(m.tenantId),
          role: m.role,
          current: m.tenantId._id.toString() === String(req.user.tenantId),
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/logout
 */
export const logout = async (req, res, next) => {
  try {
    clearTokenCookies(res);

    res.json({
      success: true,
      message: 'Sesión cerrada',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /auth/me
 */
export const getMe = async (req, res, next) => {
  try {
    const account = await UserAccount.findById(req.user.accountId);

    // Load current tenant info
    const tenant = await Tenant.findById(req.user.tenantId);

    // Load companies
    let companies = [];
    if (req.user.role === 'tenant_admin') {
      companies = await Company.find({
        tenantId: req.user.tenantId,
        status: 'active',
      });
    } else {
      const userCompanies = await UserCompany.find({
        userId: req.user.userId,
        tenantId: req.user.tenantId,
      }).populate('companyId');
      companies = userCompanies.map((uc) => uc.companyId);
    }

    res.json({
      success: true,
      data: {
        user: {
          ...account.toJSON(),
          email: visibleEmail(account.email),
          role: req.user.role,
          tenantId: req.user.tenantId,
          tenantName: tenant?.name,
          businessType: businessTypeOf(tenant),
        },
        tenant: tenantFor(req.user, tenant),
        companies: companies.map((c) => companyFor(req.user, c)),
      },
    });
  } catch (error) {
    next(error);
  }
};

/** Whether a refresh token renews the session of that membership. */
const canRenew = (decoded, membership, all) => {
  if (decoded.scope === 'portal') return String(membership._id) === decoded.userId && membership.role === 'cliente';
  if (decoded.scope === 'team') return membership.role !== 'cliente';
  // Issued before tokens said their kind (they last 7 days): only when it cannot be confused
  return all.length === 1 || all.every((m) => m.role !== 'cliente');
};

/**
 * POST /auth/refresh
 */
export const refreshTokenHandler = async (req, res, next) => {
  try {
    const token = req.cookies.refreshToken;

    if (!token) {
      return next(new AppError('Tu sesión venció. Inicia sesión de nuevo.', 401));
    }

    const decoded = verifyRefreshToken(token);

    const account = await UserAccount.findById(decoded.accountId);

    if (!account || account.status !== 'active' || isTokenReplaced(decoded, account)) {
      return next(new AppError('Tu cuenta no está activa. Inicia sesión de nuevo.', 401));
    }

    // The session's inmobiliaria (sent by the app) keeps a multi-team account in the team it was
    // working in; without it, or without an active access there, the most recent membership is used
    const { tenantId } = req.body || {};
    const memberships = await User.find({ accountId: account._id, status: 'active' })
      .sort({ updatedAt: -1 }).populate('tenantId', MEMBERSHIP_TENANT_FIELDS);
    const asked = memberships.find((m) => m.tenantId && String(m.tenantId._id) === String(tenantId));
    const renewable = memberships.filter((m) => canRenew(decoded, m, memberships));
    // The portal and a team of the same account are two sessions: one never turns into the other
    const membership = asked && !renewable.includes(asked) ? null : asked || renewable[0];

    if (!membership || !membership.tenantId) {
      return next(new AppError('No tienes un acceso activo', 401));
    }
    if (membership.tenantId.status === 'suspended') {
      return next(new AppError('Esta empresa está suspendida', 403));
    }

    const { accessToken, refreshToken } = await sessionTokens(account, membership, decoded.verifiedPhone);
    setTokenCookies(res, accessToken, refreshToken);

    res.json({
      success: true,
      data: { user: buildUserResponse(account, membership), accessToken },
    });
  } catch (error) {
    clearTokenCookies(res);
    next(new AppError('Tu sesión venció. Inicia sesión de nuevo.', 401));
  }
};

/**
 * GET /auth/password-setup/:token: whether the one-time link of the welcome still works, with the
 * name and email of its account (to show who is creating the password). Does not burn it.
 */
export const checkPasswordSetup = async (req, res, next) => {
  try {
    const account = await findPasswordSetupAccount(req.params.token);
    if (!account) return next(new AppError('Este enlace ya se usó o venció. Pídele a Operix uno nuevo o entra con tu contraseña.', 400));
    // `kind` lets the page greet an invited Operix superadmin differently from an inmobiliaria's team,
    // and businessType a person who only works in residential complexes
    const teams = await teamMembershipsOf(account._id);
    const onlyComplexes = teams.length > 0 && teams.every((m) => businessTypeOf(m.tenantId) === 'residential_complex');
    res.json({ success: true, data: { fullName: account.fullName, email: visibleEmail(account.email), kind: account.role === 'superadmin' ? 'superadmin' : 'team', businessType: onlyComplexes ? 'residential_complex' : 'real_estate' } });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/password-setup { token, password }: creates the password and burns the link. The link of an
 * invitation also opens the teams that invited the person, and ends the sessions of the password before.
 */
export const completePasswordSetup = async (req, res, next) => {
  try {
    const account = await consumePasswordSetupToken(req.body.token);
    if (!account) return next(new AppError('Este enlace ya se usó o venció. Pídele a Operix uno nuevo o entra con tu contraseña.', 400));
    account.passwordHash = req.body.password;
    account.passwordCreatedAt = new Date();
    const invited = Boolean(account.passwordSetup?.invitation);
    if (invited) account.passwordReplacedAt = new Date();
    await account.save();
    if (invited) await acceptInvitations(account);
    res.json({ success: true, message: 'Contraseña creada. Ya puedes entrar a Operix.', data: { email: visibleEmail(account.email) } });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /confirm-email { token } (public): the one-time link sent to the new address when someone asked
 * to change their sign-in email from Mi perfil. Applies the change and tells the previous address.
 */
export const confirmEmailChange = async (req, res, next) => {
  try {
    const before = await consumeEmailChange(req.body?.token);
    const pending = before?.emailChange;
    if (!before || !pending?.email) return next(new AppError('Este enlace ya se usó o venció. Pide el cambio otra vez desde tu perfil.', 400));
    if (await UserAccount.exists({ email: pending.email, _id: { $ne: before._id } })) {
      return next(new AppError('Ese correo ya tiene una cuenta en Operix. Pide el cambio con otro correo.', 409));
    }
    try {
      await UserAccount.updateOne({ _id: before._id }, { $set: { email: pending.email } });
    } catch (error) {
      if (error?.code === 11000) return next(new AppError('Ese correo ya tiene una cuenta en Operix. Pide el cambio con otro correo.', 409));
      throw error;
    }

    await AuditLog.create({
      userId: before._id,
      userFullName: before.fullName,
      userEmail: pending.email,
      role: pending.role || before.role || 'unknown',
      action: 'CONFIRM_EMAIL_CHANGE',
      module: 'USERS',
      tenantId: pending.tenantId,
      targetId: String(before._id),
      details: { from: before.email, to: pending.email },
      ip: clientIpOf(req),
      userAgent: req.get('User-Agent'),
    }).catch((error) => console.error('Audit Log Error:', stackForLog(error)));
    await sendEmail(before.email, 'Cambió tu correo de Operix', emailNotice(
      before.fullName,
      `Desde ahora entras a Operix con <b>${escapeHtml(pending.email)}</b> y la misma contraseña.`,
      'Si no fuiste tú, responde este correo de inmediato.',
    )).catch(() => null);

    res.json({ success: true, message: 'Listo: desde ahora entras a Operix con tu correo nuevo.', data: { email: pending.email } });
  } catch (error) {
    next(error);
  }
};
