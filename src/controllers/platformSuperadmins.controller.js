import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { getServerWhatsAppAccount, maskPhone, reviewTemplates } from '../services/platformWhatsapp.service.js';
import { emailAddress } from '../services/platformEmail.service.js';
import { whatsappNumber } from '../services/tenantMessages.service.js';
import { SUPERADMIN_INVITE_TEMPLATE, invitationState, sendSuperadminInvitation } from '../services/superadminInvite.service.js';

/**
 * Administración › Plataforma › Superadministradores (superadmin only, see platformSuperadmins.routes.js):
 * the list of Operix's superadmins, inviting a new one (account + superadmin membership in the
 * platform tenant of whoever invites, and the one-time link to create the password by WhatsApp and
 * email) and sending the invitation again while it is not accepted.
 */

const MODULE = 'PLATFORM_SUPERADMINS';
const audit = (req, action, targetId, details) => logAudit(req, { action: `PLATFORM_SUPERADMIN_${action}`, module: MODULE, targetId: targetId ? String(targetId) : undefined, details });
const sentSummary = (result) => ({ whatsapp: result.whatsapp.sent ? 'sent' : 'not_sent', email: result.email.sent ? 'sent' : 'not_sent' });

const row = (account, memberships = []) => ({
  accountId: String(account._id),
  fullName: account.fullName,
  email: account.email,
  phone: maskPhone(account.phone),
  status: account.status,
  tenants: memberships.map((m) => m.tenantId?.name).filter(Boolean),
  invitation: {
    state: invitationState(account),
    sentAt: account.invitation?.sentAt || null,
    sentBy: account.invitation?.sentBy?.name || null,
    count: account.invitation?.count || 0,
    expiresAt: account.passwordSetup?.expiresAt || null,
  },
  passwordCreatedAt: account.passwordCreatedAt || null,
  lastLogin: account.lastLogin || null,
  createdAt: account.createdAt,
});

/**
 * GET /: every account with an active superadmin membership, newest first; the state of the
 * invitation template in the WABA of Operix's sender number, and whether the sends are on.
 */
export const listSuperadmins = async (req, res, next) => {
  try {
    const memberships = await User.find({ role: 'superadmin', status: 'active' }).populate('tenantId', 'name').lean();
    const byAccount = new Map();
    memberships.forEach((m) => {
      const key = String(m.accountId);
      byAccount.set(key, [...(byAccount.get(key) || []), m]);
    });
    const accounts = await UserAccount.find({ _id: { $in: [...byAccount.keys()] } }).select('+passwordSetup').sort({ createdAt: -1 }).lean();
    const account = await getServerWhatsAppAccount();
    const review = account ? await reviewTemplates(account, [SUPERADMIN_INVITE_TEMPLATE]) : null;
    res.json({
      success: true,
      data: {
        superadmins: accounts.map((a) => row(a, byAccount.get(String(a._id)))),
        template: { name: SUPERADMIN_INVITE_TEMPLATE, ...(review?.error ? { error: review.error } : review?.templates?.[0] || { state: 'unknown' }) },
        sender: Boolean(account),
        notificationsEnabled: process.env.ENABLE_NOTIFICATIONS === 'true',
      },
    });
  } catch (error) { next(error); }
};

/** POST / { fullName, email, phone }: creates the superadmin and sends the invitation. */
export const inviteSuperadmin = async (req, res, next) => {
  try {
    const fullName = String(req.body?.fullName || '').trim().replace(/\s+/g, ' ');
    const email = emailAddress(req.body?.email);
    const phone = whatsappNumber(req.body?.phone);
    if (fullName.length < 2 || fullName.length > 150) return next(new AppError('Escribe el nombre de la persona (entre 2 y 150 caracteres).', 400));
    if (!email) return next(new AppError('Escribe un correo válido.', 400));
    if (!phone) return next(new AppError('Escribe el WhatsApp de la persona: un celular colombiano de 10 dígitos o un número con su indicativo (+).', 400));

    // An existing account is never turned into a superadmin here: the link would let whoever holds
    // that WhatsApp replace the password of someone else's account
    if (await UserAccount.exists({ email })) {
      return next(new AppError('Ese correo ya tiene una cuenta en Operix. Usa otro correo para el superadministrador.', 409));
    }

    let account;
    try {
      account = await UserAccount.create({
        email, fullName, phone, role: 'superadmin',
        // Nobody knows this password: the person creates their own with the link
        passwordHash: crypto.randomBytes(32).toString('base64url'),
      });
    } catch (error) {
      if (error?.code === 11000) return next(new AppError('Ese correo ya tiene una cuenta en Operix. Usa otro correo para el superadministrador.', 409));
      throw error;
    }
    try {
      await User.create({ accountId: account._id, tenantId: req.user.tenantId, role: 'superadmin' });
    } catch (error) {
      await UserAccount.deleteOne({ _id: account._id });
      throw error;
    }

    const result = await sendSuperadminInvitation({ account, actor: req.user });
    await audit(req, 'INVITE', account._id, { fullName, email, phone: maskPhone(phone), ...sentSummary(result), reasons: { whatsapp: result.whatsapp.reason, email: result.email.reason } });

    const fresh = await UserAccount.findById(account._id).select('+passwordSetup').lean();
    const memberships = await User.find({ accountId: account._id, role: 'superadmin' }).populate('tenantId', 'name').lean();
    const anySent = result.whatsapp.sent || result.email.sent;
    res.status(201).json({
      success: true,
      data: { superadmin: row(fresh, memberships), result },
      message: anySent ? 'Superadministrador creado e invitación enviada' : 'Superadministrador creado, pero la invitación no salió',
    });
  } catch (error) { next(error); }
};

/** POST /:accountId/resend: a new link (the previous one stops working) while the invitation is not accepted. */
export const resendInvitation = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.accountId)) return next(new AppError('Superadministrador no encontrado', 404));
    const isSuperadmin = await User.exists({ accountId: req.params.accountId, role: 'superadmin', status: 'active' });
    const account = isSuperadmin ? await UserAccount.findById(req.params.accountId).select('+passwordSetup') : null;
    if (!account) return next(new AppError('Superadministrador no encontrado', 404));
    if (account.status !== 'active') return next(new AppError('Esa cuenta está desactivada.', 400));
    if (invitationState(account) === 'accepted') return next(new AppError('Esa persona ya creó su contraseña: entra con su correo.', 400));

    const result = await sendSuperadminInvitation({ account, actor: req.user });
    await audit(req, 'RESEND', account._id, { fullName: account.fullName, email: account.email, ...sentSummary(result), reasons: { whatsapp: result.whatsapp.reason, email: result.email.reason } });

    const fresh = await UserAccount.findById(account._id).select('+passwordSetup').lean();
    const memberships = await User.find({ accountId: account._id, role: 'superadmin' }).populate('tenantId', 'name').lean();
    const anySent = result.whatsapp.sent || result.email.sent;
    res.json({ success: true, data: { superadmin: row(fresh, memberships), result }, message: anySent ? 'Invitación enviada' : 'La invitación no salió' });
  } catch (error) { next(error); }
};
