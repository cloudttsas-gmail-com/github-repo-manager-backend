import Company from '../models/Company.js';
import { SATURDAY_PAYMENT_MODES, DEFAULT_SATURDAY_PAYMENT } from './paymentPlanRules.js';

/**
 * Whether Saturday is a payment day for the buyers of each project (Configuración › Plan de pagos,
 * `paymentPlanPolicy.saturdayPayment`):
 * - payDay (default): Saturday is a business day (article 829 of the Código de Comercio);
 * - payByFriday: the buyer is asked to pay by Friday; arrears still count as with payDay;
 * - payOnMonday: a quota due on Saturday can be paid on the next business day without arrears.
 *
 * The overdue rule runs in pure functions all over the API (statement, portal, Cartera, reports),
 * so the mode of each project is kept in memory: loaded when the server starts, refreshed every
 * minute and updated at once when the policy is saved. An unknown project counts Saturday.
 */

export { SATURDAY_PAYMENT_MODES, DEFAULT_SATURDAY_PAYMENT };
const REFRESH_MS = 60 * 1000;

let modes = new Map();

const idOf = (companyId) => {
  const id = companyId?._id ?? companyId;
  return id ? String(id) : '';
};

/** The project's mode; payDay when it has none or is unknown. */
export const saturdayPaymentOf = (companyId) => modes.get(idOf(companyId)) || DEFAULT_SATURDAY_PAYMENT;

/** Keeps the mode of a project (after saving its policy); payDay or nothing forgets it. */
export const rememberSaturdayPayment = (companyId, mode) => {
  const id = idOf(companyId);
  if (!id) return;
  if (SATURDAY_PAYMENT_MODES.includes(mode) && mode !== DEFAULT_SATURDAY_PAYMENT) modes.set(id, mode);
  else modes.delete(id);
};

/** Calendar of the arrears (overdue state, days late, late interest). */
export const graceRules = (companyId) => ({ saturdayOff: saturdayPaymentOf(companyId) === 'payOnMonday' });

/** Calendar of the day the buyer is asked to pay by (the reminder). */
export const payByRules = (companyId) => ({ saturdayOff: saturdayPaymentOf(companyId) !== DEFAULT_SATURDAY_PAYMENT });

/** Reads the modes of every project that does not count Saturday. */
export const loadBusinessCalendars = async () => {
  const companies = await Company.find({ 'paymentPlanPolicy.saturdayPayment': { $in: SATURDAY_PAYMENT_MODES.filter((m) => m !== DEFAULT_SATURDAY_PAYMENT) } })
    .select('paymentPlanPolicy.saturdayPayment').lean();
  modes = new Map(companies.map((c) => [String(c._id), c.paymentPlanPolicy.saturdayPayment]));
  return modes.size;
};

let timer = null;

/** Loads the modes now and every minute (another instance may have saved a policy). */
export const startBusinessCalendarRefresh = async () => {
  try {
    await loadBusinessCalendars();
  } catch (error) {
    console.error('[CALENDAR] project calendars could not be loaded:', error.message);
  }
  if (timer) return;
  timer = setInterval(() => {
    loadBusinessCalendars().catch((error) => console.error('[CALENDAR] refresh failed:', error.message));
  }, REFRESH_MS);
  timer.unref?.();
};
