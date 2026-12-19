import Company from '../../models/Company.js';
import AppError from '../../utils/AppError.js';

/**
 * One counter per complex that serializes what the monthly run depends on. Every change of a concept
 * adds 1 to `complexBilling.revision` inside its transaction; drafting a run and claiming it for the
 * issue write the same Company document inside theirs (`lockBillingRevision`). Two transactions that
 * write one document never cross (the second one is a write conflict and retries), so a draft knows
 * exactly which revision of the concepts it was built from, and the issue claims it only if no concept
 * changed since. No clocks involved.
 */

const companyFilter = (scope) => ({ _id: scope.companyId, tenantId: scope.tenantId });

/** A concept changed: inside the change's transaction. */
export const bumpBillingRevision = async (scope, session) => {
  await Company.updateOne(companyFilter(scope), { $inc: { 'complexBilling.revision': 1 } }, { session });
};

/**
 * Writes the complex's Company document inside a draft's or a claim's transaction (so a concurrent
 * concept change waits for it, or makes it retry) and answers the current revision.
 */
export const lockBillingRevision = async (scope, session) => {
  const company = await Company.findOneAndUpdate(
    companyFilter(scope),
    { $inc: { 'complexBilling.locks': 1 } },
    { new: true, session, projection: { 'complexBilling.revision': 1 } },
  ).lean();
  if (!company) throw new AppError('No encontramos el conjunto', 404);
  return company.complexBilling?.revision ?? 0;
};
