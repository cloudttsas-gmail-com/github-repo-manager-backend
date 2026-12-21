import mongoose from 'mongoose';
import Company from '../models/Company.js';
import User from '../models/User.js';
import UserCompany from '../models/UserCompany.js';
import AppError from '../utils/AppError.js';
import { businessTypeOf } from '../config/businessTypes.js';
import { OWN_RECORDS_ROLES, teamRolesOf } from '../config/permissions.js';

/**
 * «Ver como»: a superadmin works in one project with the permissions of one of its team roles. The app
 * names the role, the project and (for a role that only sees its own records) the person in these
 * headers on every request, and every request checks them again: nothing is stored, so leaving it is
 * just not sending them.
 */
export const VIEW_AS_HEADERS = { role: 'x-view-as-role', company: 'x-view-as-company', user: 'x-view-as-user' };

/** Tells the app that the view itself was refused (not the action), so it goes back to superadmin */
export const VIEW_AS_REJECTED = 'VIEW_AS_REJECTED';
const rejected = (message) => new AppError(message, 403, { code: VIEW_AS_REJECTED });

/** Whether the request asks for a view: any of its headers counts, so a half-sent one is refused, never ignored */
export const asksViewAs = (req) => Object.values(VIEW_AS_HEADERS).some((name) => req.headers[name] !== undefined);

// Whose records a seller sees when no person is chosen: an id nobody has, so the lists come empty
const NOBODY = '000000000000000000000000';

const personFilter = ({ role, tenantId }) => ({ role, tenantId, status: 'active' });

/**
 * The part of req.user that changes in a view, or an error. `isSuperadmin` must come from the database,
 * not only from the token.
 */
export const resolveViewAs = async (req, { isSuperadmin, userId: realUserId }) => {
  if (!isSuperadmin) throw rejected('Solo el superadministrador puede usar «Ver como»');
  const [role, companyId, personId] = ['role', 'company', 'user'].map((key) => req.headers[VIEW_AS_HEADERS[key]]);
  if (!role || !mongoose.isValidObjectId(companyId)) throw rejected('Elige un proyecto y un rol para «Ver como»');

  const company = await Company.findOne({ _id: companyId, status: 'active' }).select('tenantId').populate('tenantId', 'businessType');
  if (!company?.tenantId) throw rejected('Ese proyecto ya no está disponible para «Ver como»');
  const businessType = businessTypeOf(company.tenantId);
  if (!teamRolesOf(businessType).includes(role)) throw rejected('Ese rol no existe en este tipo de negocio');

  const tenantId = String(company.tenantId._id);
  if (personId !== undefined) {
    const valid = OWN_RECORDS_ROLES.includes(role) && mongoose.isValidObjectId(personId)
      && await User.exists({ _id: personId, ...personFilter({ role, tenantId }) })
      && await UserCompany.exists({ userId: personId, companyId: company._id, tenantId });
    if (!valid) throw rejected('Esa persona ya no tiene ese rol en este proyecto');
  }

  return {
    role,
    tenantId,
    businessType,
    userId: personId ? String(personId) : (OWN_RECORDS_ROLES.includes(role) ? NOBODY : realUserId),
    companies: [{ id: String(company._id), role }],
    viewAs: { role, companyId: String(company._id), ...(personId ? { userId: String(personId) } : {}), realRole: 'superadmin', realUserId },
  };
};

/**
 * What the app needs to open a view of a project: its business (as in the session of its own team) and
 * the people whose role only sees its own records, by role, for the picker.
 */
export const viewAsProject = async (companyId) => {
  const company = mongoose.isValidObjectId(companyId) ? await Company.findOne({ _id: companyId, status: 'active' }).select('tenantId').populate('tenantId', 'name businessType activeModules').lean() : null;
  if (!company?.tenantId) throw new AppError('No encontramos ese proyecto', 404);
  const { _id: tenantId, name, activeModules } = company.tenantId;
  const assigned = await UserCompany.distinct('userId', { companyId: company._id, tenantId });
  const members = await User.find({ _id: { $in: assigned }, ...personFilter({ role: { $in: OWN_RECORDS_ROLES }, tenantId }) })
    .select('role accountId invitedEmail').populate('accountId', 'fullName').lean();
  const people = members
    .filter((m) => m.accountId)
    // Someone who has not accepted the invitation yet appears with the invited email, as in Equipo
    .map((m) => ({ id: m._id, accountId: m.accountId._id, role: m.role, name: m.invitedEmail || m.accountId.fullName || '' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  return { tenant: { name, businessType: businessTypeOf(company.tenantId), activeModules: activeModules || ['cobranzas'] }, people };
};
