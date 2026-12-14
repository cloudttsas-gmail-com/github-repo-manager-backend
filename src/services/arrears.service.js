import Quota, { SETTLED_QUOTA_STATUSES } from '../models/Quota.js';
import { overdueCutoff, daysLate } from '../utils/businessDays.js';
import { graceRules } from './businessCalendar.service.js';


/**
 * Days-in-arrears ranges used by Inicio, Cartera and the financial report. A contract falls
 * in the range of its oldest overdue quota (overdue from the day after its due date, in Bogotá,
 * moved to the next business day when it falls on a Sunday or holiday).
 */
export const ARREARS_RANGES = {
  MORA_1_30: [1, 30],
  MORA_31_60: [31, 60],
  MORA_61_90: [61, 90],
  MORA_90_PLUS: [91, Infinity],
};

/**
 * The ranges of the previous app (still on app-dev while Meta reviews it). Only to answer that app;
 * the current screens use ARREARS_RANGES.
 */
export const LEGACY_ARREARS_RANGES = {
  MORA_1_15: [1, 15],
  MORA_16_30: [16, 30],
  MORA_31_60: [31, 60],
  MORA_60_PLUS: [61, Infinity],
};

/** The range key for a number of days in arrears, or null when it is not overdue. */
export const arrearsRangeOf = (days) => {
  if (!(days >= 1)) return null;
  return Object.keys(ARREARS_RANGES).find((key) => {
    const [min, max] = ARREARS_RANGES[key];
    return days >= min && days <= max;
  });
};

/**
 * Overdue figures by contract: how many contracts and how much money fall in each range.
 * `quotaMatch` narrows the quotas (by contract ids, or by tenant and project); `companyId` says
 * whose calendar applies (whether Saturday is a payment day).
 */
export const overdueByContract = async (quotaMatch, now = new Date(), { companyId } = {}) => {
  const rules = graceRules(companyId);
  const cutoff = overdueCutoff(now, rules);
  const rows = await Quota.aggregate([
    { $match: { ...quotaMatch, status: { $nin: SETTLED_QUOTA_STATUSES }, dueDate: { $lt: cutoff } } },
    { $addFields: { pending: { $subtract: [{ $ifNull: ['$value', 0] }, { $ifNull: ['$amountPaid', 0] }] } } },
    { $match: { pending: { $gt: 0 } } },
    { $group: { _id: '$contract', oldestDue: { $min: '$dueDate' }, amount: { $sum: '$pending' }, quotas: { $sum: 1 } } },
  ]);
  const ranges = Object.fromEntries(Object.keys(ARREARS_RANGES).map((key) => [key, { contracts: 0, amount: 0 }]));
  const legacyRanges = Object.fromEntries(Object.keys(LEGACY_ARREARS_RANGES).map((key) => [key, 0]));
  let amount = 0;
  const byContract = [];
  for (const row of rows) {
    amount += row.amount;
    const days = Math.max(1, daysLate(row.oldestDue, now, rules));
    byContract.push({ contract: row._id, amount: row.amount, quotas: row.quotas, oldestDue: row.oldestDue, days });
    const range = ranges[arrearsRangeOf(days)];
    range.contracts += 1;
    range.amount += row.amount;
    const legacy = Object.keys(LEGACY_ARREARS_RANGES).find((key) => days >= LEGACY_ARREARS_RANGES[key][0] && days <= LEGACY_ARREARS_RANGES[key][1]);
    legacyRanges[legacy] += 1;
  }
  // byContract: each overdue contract with its money, overdue quotas and days late (largest first)
  byContract.sort((a, b) => b.amount - a.amount);
  return { contracts: rows.length, amount, ranges, legacyRanges, byContract };
};
