import { PERMISSIONS, hasPermission } from '../config/permissions.js';

/**
 * What each session receives of a project and of its company. The documents also carry bank and
 * accounting data, the plan the company pays Operix and who changed the settings: a buyer gets only
 * what anyone can see, and the plan stays with whoever configures the company.
 */

const publicFields = ({ _id, name, status, propertyType }) => ({ _id, name, status, propertyType });

export const companyFor = (user, company) => {
  if (user.role === 'cliente') return publicFields(company);
  const data = company.toJSON();
  if (!hasPermission(user.role, PERMISSIONS.CONFIG_TENANT, user.businessType)) delete data.pricing;
  return data;
};

export const tenantFor = (user, tenant) => {
  if (!tenant) return undefined;
  return user.role === 'cliente' ? { _id: tenant._id, name: tenant.name } : tenant.toJSON();
};
