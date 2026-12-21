import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import UserCompany from '../models/UserCompany.js';
import Company from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import XLSX from 'xlsx';
import { escapeRegex } from '../utils/regex.js';
import mongoose from 'mongoose';
import { uploadToR2, deleteFromR2 } from '../utils/storage.js';
import AuditLog from '../models/AuditLog.js';
import { logAudit } from '../utils/auditLogger.js';
import { sendEmail } from '../utils/notifications.js';
import AppError from '../utils/AppError.js';
import { visibleEmail } from '../utils/portalAccount.js';
import { teamPhone, PHONE_ERROR } from '../utils/teamPhone.js';
import { PERMISSIONS, canAssignRole, canManageMember, hasPermission } from '../config/permissions.js';
import { normalizeDocumentNumber, DOCUMENT_ERROR, NO_ACCESS_LABEL } from '../utils/teamProfile.js';
import { sendTeamAccess, accessBlock } from '../services/teamAccess.service.js';
import { isPlatformAccount, PLATFORM_ACCOUNT_ERROR } from '../utils/platformAccount.js';
import { isSamePhone, opensAnotherTenant, SHARED_ACCOUNT_ERROR } from '../utils/sharedAccount.js';
import { INVITATION_PENDING_ERROR, invitationTo } from '../utils/teamInvitation.js';
import { issueEmailChange, emailChangePath, emailNotice, escapeHtml, appUrl, EMAIL_CHANGE_HOURS } from '../utils/emailChange.js';
import { stackForLog } from '../utils/logPrivacy.js';
import { realRoleOf } from '../utils/actor.js';

/**
 * The cédula sent for a member: { value } normalized ('' clears it), or { error } when it is not a
 * document or another member of the tenant already has it.
 */
const checkDocumentNumber = async (tenantId, raw, exceptMembershipId) => {
  if (raw === undefined) return { value: undefined };
  const value = normalizeDocumentNumber(raw);
  if (value === null) return { error: new AppError(DOCUMENT_ERROR, 400) };
  if (!value) return { value: '' };
  const taken = await User.exists({ tenantId, documentNumber: value, ...(exceptMembershipId ? { _id: { $ne: exceptMembershipId } } : {}) });
  if (taken) return { error: new AppError('Otra persona del equipo ya tiene esa cédula', 409) };
  return { value };
};

const INTERNAL_EMAIL_ERROR = 'Ese correo es interno de Operix y no recibe mensajes. Escribe el correo de la persona.';

/** What the team screen shows of a member's access: a profile without access is marked. */
const accessFields = (account) => (account?.noAccess
  ? { profileIncomplete: true, accessLabel: NO_ACCESS_LABEL }
  : { profileIncomplete: false });

/**
 * What the team sees of the person of a membership. Until an invitation is accepted, only the email
 * the team wrote: the rest is of an account of someone who does not work with them yet.
 */
const personFields = (membership, account) => {
  const email = visibleEmail(account.email);
  if (membership.invitedEmail) return { email: membership.invitedEmail, fullName: membership.invitedEmail, phone: '', invitationPending: true };
  return { email, fullName: account.fullName, phone: account.phone || '' };
};

/**
 * Get all users (memberships) within the current tenant.
 * Only tenant_admin can access.
 */
export const getAllUsers = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const { page = 1, limit = 10, search } = req.query;
    
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // Filter by tenant
    const query = { tenantId };

    // Find memberships and populate account
    let memberships = await User.find(query)
      .populate({
        path: 'accountId',
        select: 'email fullName phone status lastLogin documentoIdentidad noAccess',
      })
      .sort({ createdAt: -1 });

    // Search by email, name, the account's document or the member's cédula
    const pattern = search ? new RegExp(escapeRegex(String(search)), 'i') : null;
    memberships = memberships.filter((m) => m.accountId !== null && (!pattern || [
      ...(m.invitedEmail ? [m.invitedEmail] : [visibleEmail(m.accountId.email), m.accountId.fullName, m.accountId.documentoIdentidad]), m.documentNumber,
    ].some((value) => value && pattern.test(value))));

    const total = memberships.length;
    const paginatedMemberships = memberships.slice(skip, skip + limitNum);

    // Projects of each member, so the team screen can show and take them away
    const assignments = await UserCompany.find({ tenantId, userId: { $in: paginatedMemberships.map((m) => m._id) } })
      .populate('companyId', 'name')
      .lean();
    const projectsOf = new Map();
    for (const a of assignments) {
      if (!a.companyId) continue;
      const key = String(a.userId);
      if (!projectsOf.has(key)) projectsOf.set(key, []);
      projectsOf.get(key).push({ id: a.companyId._id, name: a.companyId.name });
    }

    const users = paginatedMemberships.map((m) => ({
      id: m._id,
      accountId: m.accountId._id,
      // A buyer without email has an internal placeholder; the team sees the document instead
      ...personFields(m, m.accountId),
      ...(m.role === 'cliente' ? { cedula: m.accountId.documentoIdentidad || '' } : {}),
      documentNumber: m.documentNumber || '',
      ...accessFields(m.accountId),
      role: m.role,
      status: m.status,
      accountStatus: m.accountId.status,
      lastLogin: m.invitedEmail ? undefined : m.accountId.lastLogin,
      createdAt: m.createdAt,
      companies: projectsOf.get(String(m._id)) || [],
    }));

    res.json({
      success: true,
      data: { 
        users,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          pages: Math.ceil(total / limitNum),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get all users with 'vendedor' role within the current tenant.
 */
export const getSellers = async (req, res, next) => {
  try {
    const { tenantId, isTenantAdmin } = req.user;
    const { companyId } = req.query; // If provided, filter by company

    let query = { 
      tenantId, 
      role: { $in: ['vendedor', 'ejecutivo_comercial'] },
      status: 'active',
    };

    let memberships;
    // If companyId is provided AND user is not a tenant/super admin, filter by company
    // If they ARE tenant/super admin, they should see all sellers of the tenant anyway
    if (companyId && !isTenantAdmin) {
      // Find memberships linked to this company
      const companyMemberships = await UserCompany.find({ companyId, tenantId })
        .populate({
          path: 'userId',
          match: { role: { $in: ['vendedor', 'ejecutivo_comercial'] }, status: 'active' },
          populate: { path: 'accountId', select: 'fullName email' },
        });
      
      memberships = companyMemberships
        .filter((cm) => cm.userId !== null)
        .map((cm) => cm.userId);
    } else {
      memberships = await User.find(query)
        .populate({
          path: 'accountId',
          select: 'email fullName',
        });
    }

    const sellers = memberships
      .filter((m) => m.accountId !== null)
      .map((m) => ({
        id: m._id,
        fullName: m.accountId.fullName,
        email: visibleEmail(m.accountId.email),
        documentNumber: m.documentNumber || '',
      }));

    res.json({
      success: true,
      data: sellers,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Whether every company in `companyIds` may be given to a member by the requester:
 * it must belong to the requester's tenant and, unless the requester owns the
 * tenant, be one of the requester's own companies.
 */
const canAssignCompanies = async (reqUser, companyIds) => {
  const ids = [...new Set(companyIds.map(String))];
  if (ids.length === 0) return true;
  if (!ids.every((id) => mongoose.isValidObjectId(id))) return false;

  const found = await Company.countDocuments({ _id: { $in: ids }, tenantId: reqUser.tenantId });
  if (found !== ids.length) return false;

  if (['superadmin', 'tenant_admin'].includes(reqUser.role)) return true;
  const own = (reqUser.companies || []).map((c) => String(c.id));
  return ids.every((id) => own.includes(id));
};

/**
 * Invite / create a new user within the current tenant.
 * If email already has a UserAccount → only an invitation, that the person accepts with the link sent to
 * that email (utils/teamInvitation.js): `access` says how it went.
 * If not → create UserAccount + User.
 */
export const createUser = async (req, res, next) => {
  try {
    const { fullName, email, password, role } = req.body;
    const phone = teamPhone(req.body.phone);
    if (phone === null) return next(new AppError(PHONE_ERROR, 400));
    let { companyIds, companyId } = req.body;
    const { tenantId } = req.user;

    // Support both companyIds (array) and companyId (singular string)
    if (!companyIds && companyId) {
      companyIds = [companyId];
    } else if (!companyIds) {
      companyIds = [];
    }

    if (role === 'cliente') {
      return next(new AppError('Los compradores se crean desde Clientes, no desde Usuarios', 400));
    }

    if (!canAssignRole(req.user.role, role, req.user.businessType)) {
      return next(new AppError('No puedes asignar ese rol', 403));
    }

    if (!Array.isArray(companyIds) || !(await canAssignCompanies(req.user, companyIds))) {
      return next(new AppError('No puedes asignar ese proyecto', 403));
    }

    const documentNumber = await checkDocumentNumber(tenantId, req.body.documentNumber);
    if (documentNumber.error) return next(documentNumber.error);

    // Check if a membership already exists in this tenant for this email
    let account = await UserAccount.findOne({ email });
    let invitation = {};

    if (account) {
      // Check if membership already exists
      const existingMembership = await User.findOne({
        accountId: account._id,
        tenantId,
      });

      if (existingMembership) {
        return next(new AppError('Ese correo ya tiene un usuario en esta empresa', 400));
      }
      // An Operix account (superadmin) never joins an inmobiliaria's team from here: its admin could
      // then change its password or WhatsApp
      if (req.user.role !== 'superadmin' && await isPlatformAccount(account)) {
        return next(new AppError('Ese correo no se puede agregar a esta empresa.', 403));
      }
      // An internal address (a buyer without email, a profile without access) never gets the link
      if (accessBlock(account)) return next(new AppError(INTERNAL_EMAIL_ERROR, 400));
      invitation = await invitationTo(account);
    } else {
      // Create new UserAccount
      if (!password || password.length < 8) {
        return next(new AppError('Escribe una contraseña de al menos 8 caracteres', 400));
      }

      account = await UserAccount.create({
        email,
        passwordHash: password,
        fullName,
        phone,
      });
    }
    // Create membership
    const membership = await User.create({
      accountId: account._id,
      tenantId,
      role,
      ...invitation,
      ...(documentNumber.value ? { documentNumber: documentNumber.value } : {}),
    });

    // Assign companies if provided
    if (companyIds && companyIds.length > 0 && role !== 'tenant_admin') {
      const companyRole = role; // company_admin or agent
      const assignments = companyIds.map((companyId) => ({
        userId: membership._id,
        companyId,
        tenantId,
        role: companyRole,
      }));

      await UserCompany.insertMany(assignments);
    }

    const access = membership.invitedEmail
      ? await sendTeamAccess({ membership, account, actor: req.user, companyId: companyIds[0] || req.query.companyId })
      : undefined;

    res.status(201).json({
      success: true,
      data: {
        user: {
          id: membership._id,
          accountId: account._id,
          ...personFields(membership, account),
          documentNumber: membership.documentNumber || '',
          role: membership.role,
          status: membership.status,
        },
        ...(access ? { access } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Completes a profile without access with its email: the account takes the real email (or, when
 * another account already uses it and it is not on this team, the membership moves to that account,
 * as an invitation like in createUser, and the placeholder is deleted). Returns the account the
 * membership points at, or an AppError.
 */
const completeProfileEmail = async (membership, email, actor) => {
  const placeholder = membership.accountId;
  const existing = await UserAccount.findOne({ email, _id: { $ne: placeholder._id } });
  if (!existing) {
    placeholder.email = email;
    placeholder.noAccess = undefined;
    await placeholder.save({ validateBeforeSave: false });
    return placeholder;
  }
  if (await User.exists({ accountId: existing._id, tenantId: membership.tenantId })) {
    return new AppError('Ese correo ya es de otra persona del equipo', 409);
  }
  if (actor.role !== 'superadmin' && await isPlatformAccount(existing)) {
    return new AppError('Ese correo no se puede agregar a esta empresa.', 403);
  }
  if (accessBlock(existing)) return new AppError(INTERNAL_EMAIL_ERROR, 400);
  membership.set({ accountId: existing._id, ...(await invitationTo(existing)) });
  await membership.save();
  await UserAccount.deleteOne({ _id: placeholder._id, noAccess: true });
  return existing;
};

/**
 * Update a user's membership (role, status).
 * A profile without access (an advisor loaded by the import) is completed here: with its email and
 * its WhatsApp it gets access, and Operix sends it the link to create its password (sendTeamAccess).
 */
/**
 * PUT /update/:id/email { email } (superadmin only, see admin.routes.js): changes the email a team
 * member signs in with. The account is shared across inmobiliarias, so the new email applies to all
 * of them; the password, the memberships and a pending password link stay as they are. Both
 * addresses get a notice, and the change goes to the audit log.
 */
export const changeUserEmail = async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return next(new AppError('Escribe un correo válido', 400));
    if (!mongoose.isValidObjectId(req.params.id)) return next(new AppError('No encontramos ese usuario en esta empresa', 404));

    const membership = await User.findOne({ _id: req.params.id, tenantId: req.user.tenantId }).populate('accountId');
    const account = membership?.accountId;
    if (!account || membership.role === 'cliente') return next(new AppError('No encontramos ese usuario en esta empresa', 404));
    if (account.noAccess) return next(new AppError('Ese perfil todavía no tiene acceso: ponle el correo desde Editar', 400));

    const previous = account.email;
    if (email === String(previous || '').toLowerCase()) return next(new AppError('Ese ya es su correo', 400));
    if (await UserAccount.exists({ email, _id: { $ne: account._id } })) {
      return next(new AppError('Ese correo ya tiene una cuenta en Operix', 409));
    }

    try {
      await UserAccount.updateOne({ _id: account._id }, { $set: { email }, $unset: { emailChange: 1 } });
    } catch (error) {
      if (error?.code === 11000) return next(new AppError('Ese correo ya tiene una cuenta en Operix', 409));
      throw error;
    }

    const otherTenants = await User.countDocuments({ accountId: account._id, tenantId: { $ne: req.user.tenantId } });
    await logAudit(req, {
      action: 'CHANGE_USER_EMAIL',
      module: 'USERS',
      targetId: String(account._id),
      details: { from: previous, to: email, membershipId: String(membership._id), otherTenants },
    });

    // A notice to both addresses; a failed send never undoes the change
    await Promise.allSettled([
      sendEmail(previous, 'Cambió tu correo de Operix', emailNotice(account.fullName, `El equipo de Operix cambió el correo con el que entras a Operix a <b>${escapeHtml(email)}</b>. Desde ahora entras con ese correo y la misma contraseña.`)),
      sendEmail(email, 'Este es tu nuevo correo de Operix', emailNotice(account.fullName, 'Desde ahora entras a Operix con este correo y la misma contraseña de siempre.')),
    ]);

    res.json({
      success: true,
      data: { user: { _id: membership._id, email }, otherTenants },
      message: 'Correo actualizado',
    });
  } catch (error) {
    next(error);
  }
};

export const updateUser = async (req, res, next) => {
  try {
    const { role, status, fullName } = req.body;
    const phone = req.body.phone === undefined ? undefined : teamPhone(req.body.phone);
    if (phone === null) return next(new AppError(PHONE_ERROR, 400));
    const membershipId = req.params.id;
    const { tenantId } = req.user;

    const membership = await User.findOne({
      _id: membershipId,
      tenantId,
    }).populate('accountId');

    if (!membership) {
      return next(new AppError('No encontramos ese usuario en esta empresa', 404));
    }

    // Members may edit their own name, never their own role or status
    const isSelf = membership._id.toString() === req.user.userId?.toString();
    if (isSelf && ((role && role !== membership.role) || (status && status !== membership.status))) {
      return next(new AppError('No puedes cambiar tu propio rol ni tu estado', 403));
    }

    if (!isSelf && !canManageMember(req.user.role, membership.role)) {
      return next(new AppError('No puedes modificar a este usuario', 403));
    }

    if (!isSelf && req.user.role !== 'superadmin' && await isPlatformAccount(membership.accountId)) {
      return next(new AppError(PLATFORM_ACCOUNT_ERROR, 403));
    }

    if (role && role !== membership.role && role === 'cliente') {
      return next(new AppError('Los compradores se crean desde Clientes, no desde Usuarios', 400));
    }

    // Changing someone's role is its own permission: editing a member is not enough
    if (role && role !== membership.role && !hasPermission(req.user.role, PERMISSIONS.EQUIPO_ROLES, req.user.businessType)) {
      return next(new AppError('Tu rol no puede cambiar el rol de otras personas', 403));
    }

    if (role && role !== membership.role && !canAssignRole(req.user.role, role, req.user.businessType)) {
      return next(new AppError('No puedes asignar ese rol', 403));
    }

    // Only the person accepts, with the link sent to their email
    if (membership.invitedEmail && status === 'active') return next(new AppError(INVITATION_PENDING_ERROR, 400));

    // Projects to take away from the member (only ones the requester may assign)
    const { removeCompanyIds } = req.body;
    if (removeCompanyIds !== undefined && (!Array.isArray(removeCompanyIds) || !(await canAssignCompanies(req.user, removeCompanyIds)))) {
      return next(new AppError('No puedes quitar ese proyecto', 403));
    }
    const removing = new Set((removeCompanyIds || []).map(String));
    if (isSelf && removing.size > 0) {
      return next(new AppError('No puedes quitarte un proyecto a ti mismo', 403));
    }

    let { companyIds, companyId } = req.body;
    if (!companyIds && companyId) companyIds = [companyId];
    if (companyIds && (!Array.isArray(companyIds) || !(await canAssignCompanies(req.user, companyIds)))) {
      return next(new AppError('No puedes asignar ese proyecto', 403));
    }
    // The app always sends the open project; it never re-adds one being removed
    if (companyIds) companyIds = companyIds.filter((id) => !removing.has(String(id)));

    const documentNumber = await checkDocumentNumber(tenantId, req.body.documentNumber, membership._id);
    if (documentNumber.error) return next(documentNumber.error);

    // Email: only a profile without access takes one here (it completes the profile)
    const account = membership.accountId;
    let email;
    if (req.body.email !== undefined && String(req.body.email || '').trim()) {
      email = String(req.body.email).trim().toLowerCase();
      if (!account?.noAccess) {
        if (email !== String(account?.email || '').toLowerCase()) {
          return next(new AppError('El correo con el que entra una persona no se cambia desde Equipo', 400));
        }
        email = undefined;
      } else if (!/^\S+@\S+\.\S+$/.test(email)) {
        return next(new AppError('Escribe un correo válido', 400));
      } else if (!(phone || account.phone)) {
        return next(new AppError('Para darle acceso escribe su correo y su celular de WhatsApp', 400));
      }
    }

    // The app sends the name and phone with every edit: only a real change counts, and never on the
    // account of someone who has not accepted yet
    const invited = Boolean(membership.invitedEmail);
    const renamed = !invited && Boolean(fullName) && fullName !== account?.fullName;
    const newPhone = !invited && phone !== undefined && phone !== (account?.phone || '') && !isSamePhone(phone, account?.phone);
    if ((renamed || newPhone) && !isSelf && req.user.role !== 'superadmin' && await opensAnotherTenant(account?._id, tenantId)) {
      return next(new AppError(SHARED_ACCOUNT_ERROR, 403));
    }

    // A buyer who joins the team is invited too: their password may still be the document
    const joinsTeam = membership.role === 'cliente' && Boolean(role) && role !== 'cliente';
    if (joinsTeam && accessBlock(account)) {
      return next(new AppError('Para pasar a esta persona al equipo, escribe primero su correo en su ficha de cliente: ahí le llega el enlace para crear su contraseña.', 400));
    }

    if (role) membership.role = role;
    if (status) membership.status = status;
    if (joinsTeam) membership.set(await invitationTo(account));
    if (documentNumber.value !== undefined) membership.documentNumber = documentNumber.value || undefined;
    await membership.save();

    // Handle company assignments if provided
    
    if (companyIds && companyIds.length > 0 && membership.role !== 'tenant_admin') {
      // For each companyId, check if assignment already exists
      // If not, create it
      for (const targetCompanyId of companyIds) {
        const existingAssignment = await UserCompany.findOne({
          userId: membership._id,
          companyId: targetCompanyId,
          tenantId,
        });

        if (!existingAssignment) {
          await UserCompany.create({
            userId: membership._id,
            companyId: targetCompanyId,
            tenantId,
            role: membership.role,
          });
        }
      }
    }

    if (removing.size > 0) {
      await UserCompany.deleteMany({ userId: membership._id, tenantId, companyId: { $in: [...removing] } });
      await logAudit(req, {
        action: 'REMOVE_USER_PROJECTS',
        module: 'USERS',
        targetId: membership._id,
        details: { email: membership.accountId?.email, companyIds: [...removing] },
      });
    }

    // Update fullName on the account if provided
    if ((renamed || newPhone) && membership.accountId) {
      if (renamed) membership.accountId.fullName = fullName;
      if (newPhone) membership.accountId.phone = phone;
      await membership.accountId.save({ validateBeforeSave: false });
    }

    // A profile without access that now has email and WhatsApp gets access and the link
    let access;
    let current = membership.accountId;
    if (email && current?.noAccess) {
      const completed = await completeProfileEmail(membership, email, req.user);
      if (completed instanceof AppError) return next(completed);
      current = completed;
      await logAudit(req, {
        action: 'COMPLETE_TEAM_PROFILE',
        module: 'USERS',
        targetId: membership._id,
        details: { email: current.email, by: req.user.role === 'superadmin' ? 'operix' : 'project' },
      });
    }
    if (email || (joinsTeam && membership.invitedEmail)) {
      access = await sendTeamAccess({ membership, account: current, actor: req.user, companyId: req.body.companyId || req.query.companyId });
    }

    res.json({
      success: true,
      ...(email ? { message: 'Perfil completado' } : {}),
      data: {
        user: {
          id: membership._id,
          ...personFields(membership, current),
          documentNumber: membership.documentNumber || '',
          ...accessFields(current),
          role: membership.role,
          status: membership.status,
        },
        ...(access ? { access } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * «Reenviar acceso»: a new one-time link to create the password, by email and WhatsApp (same
 * channels and numbers as when the profile was completed: Operix's for a superadmin, the project's
 * for the inmobiliaria).
 */
export const resendAccess = async (req, res, next) => {
  try {
    const { tenantId } = req.user;
    const membership = await User.findOne({ _id: req.params.id, tenantId }).populate('accountId');
    if (!membership) return next(new AppError('No encontramos ese usuario en esta empresa', 404));
    if (membership.role === 'cliente') return next(new AppError('Los compradores entran con su documento, no con este acceso', 400));
    if (String(membership._id) === String(req.user.userId)) return next(new AppError('Para tu propia contraseña usa tu perfil', 400));
    if (!canManageMember(req.user.role, membership.role)) return next(new AppError('No puedes enviarle el acceso a este usuario', 403));
    if (req.user.role !== 'superadmin' && await isPlatformAccount(membership.accountId)) return next(new AppError(PLATFORM_ACCOUNT_ERROR, 403));
    const block = accessBlock(membership.accountId);
    if (block) return next(new AppError(block, 400));

    const access = await sendTeamAccess({ membership, account: membership.accountId, actor: req.user, companyId: req.body?.companyId || req.query.companyId });
    await logAudit(req, {
      action: 'RESEND_TEAM_ACCESS',
      module: 'USERS',
      targetId: membership._id,
      details: { by: access.by, whatsapp: access.whatsapp.sent, email: access.email.sent },
    });
    const sent = access.whatsapp.sent || access.email.sent;
    res.json({ success: true, message: sent ? 'Acceso enviado' : 'No se pudo enviar el acceso', data: { access } });
  } catch (error) {
    next(error);
  }
};

/**
 * Change a user's password (by tenant_admin).
 */
export const changeUserPassword = async (req, res, next) => {
  try {
    const { password } = req.body;
    const membershipId = req.params.id;
    const { tenantId } = req.user;

    if (!password || password.length < 8) {
      return next(new AppError('La contraseña debe tener al menos 8 caracteres', 400));
    }

    const membership = await User.findOne({
      _id: membershipId,
      tenantId,
    });

    if (!membership) {
      return next(new AppError('No encontramos ese usuario en esta empresa', 404));
    }

    if (membership._id.toString() === req.user.userId?.toString()) {
      return next(new AppError('Para cambiar tu propia contraseña usa tu perfil', 400));
    }

    if (!canManageMember(req.user.role, membership.role)) {
      return next(new AppError('No puedes cambiar la contraseña de este usuario', 403));
    }

    const account = await UserAccount.findById(membership.accountId);
    if (!account) {
      return next(new AppError('No encontramos la cuenta de ese usuario', 404));
    }
    if (req.user.role !== 'superadmin' && await isPlatformAccount(account)) {
      return next(new AppError(PLATFORM_ACCOUNT_ERROR, 403));
    }
    if (account.noAccess) {
      return next(new AppError('Este perfil no tiene acceso: completa su correo y su WhatsApp y Operix le envía el enlace para crear su contraseña', 400));
    }

    if (membership.invitedEmail) return next(new AppError(INVITATION_PENDING_ERROR, 403));
    if (req.user.role !== 'superadmin' && await opensAnotherTenant(account._id, tenantId)) {
      return next(new AppError(SHARED_ACCOUNT_ERROR, 403));
    }

    account.passwordHash = password;
    await account.save();

    res.json({
      success: true,
      message: 'Contraseña actualizada',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Remove a user's membership from this tenant.
 */
export const deleteUser = async (req, res, next) => {
  try {
    const membershipId = req.params.id;
    const { tenantId } = req.user;

    // Prevent deleting yourself
    if (membershipId === req.user.userId.toString()) {
      return next(new AppError('No puedes eliminar tu propio usuario', 400));
    }

    const membership = await User.findOne({
      _id: membershipId,
      tenantId,
    });

    if (!membership) {
      return next(new AppError('No encontramos ese usuario en esta empresa', 404));
    }

    if (!canManageMember(req.user.role, membership.role)) {
      return next(new AppError('No puedes eliminar a este usuario', 403));
    }

    // Remove company assignments
    await UserCompany.deleteMany({ userId: membership._id, tenantId });

    // Remove membership
    await User.findByIdAndDelete(membership._id);

    res.json({
      success: true,
      message: 'Usuario eliminado del equipo',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Superadmin: Get system audit logs
 */
// The filters of «Logs del sistema», shared by the list and the download
const systemLogsQuery = ({ search, action, module, tenantId, from, to }) => {
  const query = {};
  if (tenantId && mongoose.isValidObjectId(tenantId)) query.tenantId = tenantId;
  if (action) query.action = String(action);
  if (module) query.module = String(module);
  if (from || to) {
    query.createdAt = {};
    // Dates are Bogotá days (UTC-5): «to» includes the whole day
    if (from) query.createdAt.$gte = new Date(`${from}T00:00:00-05:00`);
    if (to) query.createdAt.$lte = new Date(`${to}T23:59:59.999-05:00`);
  }
  if (search) {
    const pattern = { $regex: escapeRegex(String(search).trim()), $options: 'i' };
    query.$or = ['userFullName', 'userEmail', 'targetId', 'action', 'module'].map((field) => ({ [field]: pattern }));
  }
  return query;
};

// Each log with the names of its inmobiliaria and project (the log keeps only their ids)
const withPlaceNames = async (logs) => {
  const ids = (field) => [...new Set(logs.map((l) => l[field]).filter(Boolean).map(String))];
  const [tenants, companies] = await Promise.all([
    Tenant.find({ _id: { $in: ids('tenantId') } }, 'name').lean(),
    Company.find({ _id: { $in: ids('companyId') } }, 'name').lean(),
  ]);
  const tenantName = new Map(tenants.map((t) => [String(t._id), t.name]));
  const companyName = new Map(companies.map((c) => [String(c._id), c.name]));
  return logs.map((log) => ({
    ...log,
    tenantName: log.tenantId ? tenantName.get(String(log.tenantId)) || null : null,
    companyName: log.companyId ? companyName.get(String(log.companyId)) || null : null,
  }));
};

export const getSystemLogs = async (req, res, next) => {
  try {
    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const query = systemLogsQuery(req.query);

    const [total, logs] = await Promise.all([
      AuditLog.countDocuments(query),
      AuditLog.find(query).sort({ createdAt: -1 }).skip((pageNum - 1) * limitNum).limit(limitNum).lean(),
    ]);

    res.json({
      success: true,
      data: {
        logs: await withPlaceNames(logs),
        pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) },
      },
    });
  } catch (error) {
    next(error);
  }
};

/** The modules and actions found in the log, for the filters */
export const getSystemLogsMetadata = async (req, res, next) => {
  try {
    const [modules, actions] = await Promise.all([AuditLog.distinct('module'), AuditLog.distinct('action')]);
    res.json({ success: true, data: { modules: modules.sort(), actions: actions.sort() } });
  } catch (error) {
    next(error);
  }
};

export const SYSTEM_LOGS_EXPORT_LIMIT = 20000;

/** «Logs del sistema» as an Excel file, with the same filters as the list (newest first) */
export const exportSystemLogs = async (req, res, next) => {
  try {
    const query = systemLogsQuery(req.query);
    const total = await AuditLog.countDocuments(query);
    const logs = await withPlaceNames(
      await AuditLog.find(query).sort({ createdAt: -1 }).limit(SYSTEM_LOGS_EXPORT_LIMIT).lean(),
    );
    const bogota = (date) => new Date(new Date(date).getTime() - 5 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const rows = logs.map((log) => [
      bogota(log.createdAt), log.userFullName || '', log.userEmail || '', log.role || '', log.viewAs?.role || '',
      log.tenantName || '', log.companyName || '', log.module || '', log.action || '', log.targetId || '',
      log.details === undefined ? '' : JSON.stringify(log.details), log.ip || '', log.userAgent || '',
    ]);
    const headers = ['Fecha (Bogotá)', 'Usuario', 'Correo', 'Rol', 'Viendo como', 'Inmobiliaria', 'Proyecto', 'Módulo', 'Acción', 'Registro afectado', 'Detalles', 'IP', 'Navegador'];
    const worksheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    worksheet['!cols'] = [20, 24, 28, 16, 16, 28, 24, 18, 32, 26, 80, 16, 40].map((wch) => ({ wch }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Logs');

    // Downloading the log is itself recorded
    await logAudit(req, {
      action: 'EXPORT_SYSTEM_LOGS',
      module: 'PLATFORM',
      details: { filters: req.query, rows: logs.length, total },
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=logs-operix-${new Date().toISOString().slice(0, 10)}.xlsx`);
    res.setHeader('X-Total-Rows', String(total));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Total-Rows');
    res.send(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) {
    next(error);
  }
};

/**
 * Update current user's profile info (fullName).
 */
export const updateProfile = async (req, res, next) => {
  try {
    const { fullName } = req.body;
    const { accountId } = req.user;
    const phone = req.body.phone === undefined ? undefined : teamPhone(req.body.phone);
    if (phone === null) return next(new AppError(PHONE_ERROR, 400));

    if (!fullName) {
      return next(new AppError('Escribe tu nombre completo', 400));
    }

    const account = await UserAccount.findById(accountId);
    if (!account) {
      return next(new AppError('No encontramos tu cuenta', 404));
    }

    account.fullName = fullName;
    if (phone !== undefined) account.phone = phone;
    await account.save();

    res.json({
      success: true,
      message: 'Perfil actualizado',
      data: { fullName: account.fullName, phone: account.phone || '' }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Change current user's password.
 */
/**
 * PUT /profile/email { email, currentPassword } (Mi perfil): asks to change the email one signs in
 * with. Nothing changes yet: a one-time link goes to the new address (that proves it is theirs) and
 * a notice to the current one. The current password guards against someone using an open session.
 */
export const requestMyEmailChange = async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return next(new AppError('Escribe un correo válido', 400));

    const account = await UserAccount.findById(req.user.accountId).select('+passwordHash');
    if (!account || account.status !== 'active') return next(new AppError('No encontramos tu cuenta', 404));
    if (account.noAccess) return next(new AppError('Tu perfil no tiene acceso a Operix', 400));
    if (!req.body?.currentPassword || !(await account.comparePassword(String(req.body.currentPassword)))) {
      return next(new AppError('La contraseña actual no es correcta', 400));
    }
    if (email === String(account.email || '').toLowerCase()) return next(new AppError('Ese ya es tu correo', 400));
    if (await UserAccount.exists({ email, _id: { $ne: account._id } })) {
      return next(new AppError('Ese correo ya tiene una cuenta en Operix', 409));
    }

    const token = await issueEmailChange({ accountId: account._id, email, tenantId: req.user.tenantId, role: realRoleOf(req.user) });
    const link = `${appUrl()}/${emailChangePath(token)}`;
    const sent = await sendEmail(email, 'Confirma tu nuevo correo de Operix', emailNotice(
      account.fullName,
      `Pediste entrar a Operix con este correo. Para confirmarlo, abre este enlace (sirve una sola vez y vence en ${EMAIL_CHANGE_HOURS} horas):<br><a href="${link}">${link}</a>`,
      'Si no lo pediste tú, ignora este correo: no cambia nada.',
    )).catch((error) => ({ success: false, error: error.message }));
    if (!sent?.success || sent.provider === 'disabled') {
      await UserAccount.updateOne({ _id: account._id }, { $unset: { emailChange: 1 } });
      return next(new AppError(sent?.provider === 'disabled'
        ? 'Los correos de Operix están apagados: pídele el cambio al equipo de Operix.'
        : 'No pudimos enviar el enlace a ese correo. Revisa que esté bien escrito e inténtalo otra vez.', 502));
    }
    await sendEmail(account.email, 'Pidieron cambiar tu correo de Operix', emailNotice(
      account.fullName,
      `Desde tu perfil pidieron cambiar el correo con el que entras a Operix a <b>${escapeHtml(email)}</b>. El cambio solo se hace cuando alguien abra el enlace que enviamos a ese correo.`,
      'Si no fuiste tú, cambia tu contraseña en Operix y responde este correo.',
    )).catch(() => null);

    await logAudit(req, {
      action: 'REQUEST_EMAIL_CHANGE',
      module: 'USERS',
      targetId: String(account._id),
      details: { from: account.email, to: email },
    });

    res.json({
      success: true,
      message: `Te enviamos un enlace a ${email}. Ábrelo para confirmar el cambio; hasta entonces sigues entrando con tu correo actual.`,
      data: { pendingEmail: email },
    });
  } catch (error) {
    next(error);
  }
};

export const changeMyPassword = async (req, res, next) => {
  try {
    const { password } = req.body;
    const { accountId } = req.user;

    if (!password || password.length < 8) {
      return next(new AppError('La contraseña debe tener al menos 8 caracteres', 400));
    }

    const account = await UserAccount.findById(accountId);
    if (!account) {
      return next(new AppError('No encontramos tu cuenta', 404));
    }

    account.passwordHash = password;
    await account.save();

    res.json({
      success: true,
      message: 'Contraseña actualizada'
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Upload profile photo for current user.
 */
export const uploadProfileImage = async (req, res, next) => {
  try {
    const { accountId } = req.user;
    const file = req.file;

    if (!file) {
      return next(new AppError('Sube una imagen', 400));
    }

    const account = await UserAccount.findById(accountId);
    if (!account) {
      return next(new AppError('No encontramos tu cuenta', 404));
    }

    // Delete old image if exists
    if (account.profileImage) {
      try {
        await deleteFromR2(account.profileImage);
      } catch (err) {
        console.error('Error deleting old profile image:', stackForLog(err));
      }
    }

    // Upload new image
    const imageUrl = await uploadToR2(file, `profiles/${accountId}`);
    account.profileImage = imageUrl;
    await account.save();

    res.json({
      success: true,
      message: 'Foto de perfil actualizada',
      data: { profileImage: imageUrl }
    });
  } catch (error) {
    next(error);
  }
};

