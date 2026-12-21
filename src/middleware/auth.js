import { logAudit } from '../utils/auditLogger.js';
import AppError from '../utils/AppError.js';
import { isTokenReplaced, verifyAccessToken } from '../utils/jwt.js';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';

import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { asksViewAs, resolveViewAs } from '../services/viewAs.service.js';

/**
 * Protect middleware — verifies JWT and injects req.user.
 * req.user = { accountId, userId, tenantId, role, companies, businessType }
 * In «Ver como» (services/viewAs.service.js) role, tenantId, companies and businessType are those of the
 * view, and req.user.viewAs keeps the real ones; the account is always the real person's.
 */
export const protect = async (req, res, next) => {
  try {
    let token;

    // The Authorization header first: it is the session of the tab that sends it. The cookie is
    // shared by every tab of the browser (another team, or the buyer portal) and is only a fallback
    const headerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : '';
    token = headerToken || req.cookies.accessToken;

    if (!token) {
      return next(new AppError('Not authorized, please log in', 401));
    }

    // Verify token — payload has { accountId, userId, tenantId, role, companies }
    const decoded = verifyAccessToken(token);

    // Verify the account still exists and is active
    const account = await UserAccount.findById(decoded.accountId);
    if (!account) {
      return next(new AppError('User account no longer exists', 401));
    }
    if (account.status !== 'active') {
      return next(new AppError('User account is deactivated', 401));
    }
    if (isTokenReplaced(decoded, account)) {
      return next(new AppError('Tu sesión venció. Inicia sesión de nuevo.', 401));
    }

    // A deactivated access to the inmobiliaria ends the open session too, not when the token expires
    // The same query brings the business type of the tenant, which decides the permissions
    const membership = await User.findOne({ _id: decoded.userId, tenantId: decoded.tenantId, status: 'active' })
      .select('tenantId role').populate('tenantId', 'businessType');
    if (!membership) {
      return next(new AppError('Tu acceso a esta empresa está desactivado', 401));
    }

    // Attach decoded token data to request
    req.user = {
      accountId: decoded.accountId,
      userId: decoded.userId,
      tenantId: decoded.tenantId,
      role: decoded.role,
      companies: decoded.companies || [],
      businessType: businessTypeOf(membership.tenantId),
      clientId: decoded.clientId,
      verifiedPhone: decoded.verifiedPhone,
      fullName: account.fullName,
      email: account.email,
    };

    if (asksViewAs(req)) {
      const isSuperadmin = decoded.role === 'superadmin' && membership.role === 'superadmin';
      Object.assign(req.user, await resolveViewAs(req, { isSuperadmin, userId: decoded.userId }));
      recordChangesInView(req, res);
    }

    next();
  } catch (error) {
    if (error.isOperational) return next(error);
    return next(new AppError('Not authorized, invalid token', 401));
  }
};

/**
 * Every change made in «Ver como» leaves a trace: the ones whose action writes no audit entry of its
 * own get this one, with the route only (the body may carry a password or a buyer's data).
 */
function recordChangesInView(req, res) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  res.on('finish', () => {
    if (res.statusCode >= 400 || req.audited) return;
    logAudit(req, { action: 'VIEW_AS_CHANGE', module: 'PLATFORM', details: { method: req.method, path: req.originalUrl.split('?')[0] } });
  });
}

/**
 * Restrict to specific roles within the tenant. «Ver como» only takes permissions away, so there the
 * real role must be on the list too.
 * @deprecated Use checkPermission instead for more granular control.
 */
export const restrictTo = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError('You do not have permission to perform this action', 403)
      );
    }
    if (req.user.viewAs && !roles.includes(req.user.viewAs.realRole)) {
      return next(new AppError('El superadministrador no puede hacer esto, tampoco en «Ver como»', 403));
    }
    next();
  };
};

/**
 * Only the company's team. A buyer's portal account belongs to the same tenant and its role carries
 * a few permissions for the portal, so checkPermission alone does not keep buyers out.
 */
export const teamOnly = (req, res, next) => (
  req.user.role === 'cliente'
    ? next(new AppError('No tienes permiso para realizar esta acción', 403))
    : next()
);

/**
 * Check that the user has at least one of the given permissions.
 */
export const checkAnyPermission = (permissions) => {
  return (req, res, next) => {
    if (!permissions.some((permission) => hasPermission(req.user.role, permission, req.user.businessType))) {
      return next(new AppError('No tienes permiso para realizar esta acción', 403));
    }
    next();
  };
};

/**
 * Check if the user has a specific permission.
 */
export const checkPermission = (permission) => {
  return (req, res, next) => {
    const hasPerm = hasPermission(req.user.role, permission, req.user.businessType);
    if (!hasPerm) {
      return next(
        new AppError(`No tienes permiso para realizar esta acción (${permission})`, 403)
      );
    }
    next();
  };
};
