import User from '../models/User.js';

// The tenant fields a session needs; the same for the login, the sessions and the business list
export const MEMBERSHIP_TENANT_FIELDS = 'name status businessType activeModules subscriptionStart subscriptionEnd';

/**
 * The team memberships of an account: active, not a buyer, in a tenant that exists and is not
 * suspended. Sorted by tenant name. A buyer opens only with the code sent to their phone.
 */
export const teamMembershipsOf = async (accountId) => {
  const memberships = await User.find({ accountId, status: 'active', role: { $ne: 'cliente' } })
    .populate('tenantId', MEMBERSHIP_TENANT_FIELDS);
  return memberships
    .filter((m) => m.tenantId && m.tenantId.status !== 'suspended')
    .sort((a, b) => a.tenantId.name.localeCompare(b.tenantId.name, 'es'));
};
