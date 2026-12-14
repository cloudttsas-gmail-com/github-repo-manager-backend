import Contract from '../models/Contract.js';
import { contractLateInterest } from './lateInterest.service.js';

/**
 * How much of a payment goes to the late interest of its contract: a payment covers the interest
 * owed on its date first and the quotas with the rest (decided by Sebastián on 11 Dec 2026, as
 * Marbella does). Nothing goes to interest when the contract's policy has no late interest.
 * `excludeAttemptId` leaves out the payment being approved or edited.
 * Returns { lateInterest, rest, owed }.
 */
export const splitLateInterest = async ({ contractId, tenantId, companyId, amount, date = new Date(), excludeAttemptId }) => {
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) return { lateInterest: 0, rest: amount, owed: 0 };
  const late = await contractLateInterest(contract, { now: date, excludeAttemptId });
  const owed = late.enabled ? late.total : 0;
  const lateInterest = Math.min(owed, amount);
  return { lateInterest, rest: amount - lateInterest, owed };
};
