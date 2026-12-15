import { businessTypeOf } from '../config/businessTypes.js';

const WRONG_BUSINESS_TYPE_MESSAGE = 'Esta función no está disponible para este tipo de negocio.';

/**
 * Lets the request through only when the business type in play is one of `types`.
 * Must run AFTER tenantMiddleware where the route uses it: that is what sets the type of the
 * tenant being looked at, which for a superadmin is not their own. Without a type it is real estate.
 */
export const requireBusinessType = (...types) => (req, res, next) => {
  if (types.includes(businessTypeOf(req.user))) return next();
  return res.status(403).json({ success: false, code: 'WRONG_BUSINESS_TYPE', message: WRONG_BUSINESS_TYPE_MESSAGE });
};
