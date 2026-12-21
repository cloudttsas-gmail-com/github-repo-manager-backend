import AuditLog from '../models/AuditLog.js';
import { clientIpOf, realRoleOf } from './actor.js';
import { stackForLog } from './logPrivacy.js';

/**
 * Utility to log critical operations in the system
 * @param {Object} req - Express request object
 * @param {Object} options - Log options
 * @param {String} options.action - Action name (e.g. 'SALE_LOT')
 * @param {String} options.module - Module name (e.g. 'LOTS')
 * @param {String} options.targetId - ID of the affected resource
 * @param {Object} options.details - Additional details
 * @param {Object} [options.session] - Mongo session, to write the entry inside a transaction
 */
export const logAudit = async (req, { action, module, targetId, details, session }) => {
  try {
    if (!req.user) return;
    req.audited = true;

    const doc = {
      userId: req.user.accountId || req.user._id,
      userFullName: req.user.fullName || 'Unknown',
      userEmail: req.user.email,
      role: realRoleOf(req.user),
      ...(req.user.viewAs ? { viewAs: { role: req.user.viewAs.role, userId: req.user.viewAs.userId } } : {}),
      action,
      module,
      tenantId: req.user.tenantId,
      companyId: req.user.companyId,
      targetId,
      details,
      ip: clientIpOf(req),
      userAgent: req.get('User-Agent'),
    };
    if (session) await AuditLog.create([doc], { session });
    else await AuditLog.create(doc);
  } catch (error) {
    console.error('Audit Log Error:', stackForLog(error));
  }
};
