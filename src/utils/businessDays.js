/**
 * Business days in Colombia: Sundays and public holidays are not business days (Saturdays are,
 * article 829 of the Código de Comercio). A quota that falls due on a non-business day can be paid
 * on the next business day without arrears (parágrafo 3 of the contracts), so overdue checks compare
 * due dates with `overdueCutoff`.
 *
 * Every function takes `{ saturdayOff }`: a project may choose that Saturday is no payment day for
 * its buyers (businessCalendar.service.js says which calendar each use takes).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_ZONE = 'America/Bogota';

const key = (y, m, d) => `${y}-${m}-${d}`;
const utcDate = (y, m, d) => new Date(Date.UTC(y, m, d));
const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);
// Ley Emiliani: the holiday moves to the next Monday
const nextMonday = (date) => addDays(date, (8 - date.getUTCDay()) % 7);

/** Easter Sunday (anonymous Gregorian algorithm). */
const easter = (y) => {
  const a = y % 19; const b = Math.floor(y / 100); const c = y % 100;
  const d = Math.floor(b / 4); const e = b % 4; const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3); const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4); const k = c % 4; const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utcDate(y, month, day);
};

const holidayCache = new Map();

/** Colombian public holidays of a year, as keys y-m-d (Ley 51 de 1983). */
export const colombianHolidays = (y) => {
  if (holidayCache.has(y)) return holidayCache.get(y);
  const fixed = [[0, 1], [4, 1], [6, 20], [7, 7], [11, 8], [11, 25]].map(([m, d]) => utcDate(y, m, d));
  const moved = [[0, 6], [2, 19], [5, 29], [7, 15], [9, 12], [10, 1], [10, 11]].map(([m, d]) => nextMonday(utcDate(y, m, d)));
  const e = easter(y);
  const religious = [addDays(e, -3), addDays(e, -2), addDays(e, 43), addDays(e, 64), addDays(e, 71)];
  const set = new Set([...fixed, ...moved, ...religious].map((date) => key(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())));
  holidayCache.set(y, set);
  return set;
};

// One formatter for every call: creating it is what takes the time, and these run once per quota
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE });

/** YYYY-MM-DD of an instant in Bogotá; a YYYY-MM-DD string is returned as it is. */
const toDay = (value) => {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  // A year under 1000 comes out as «206-03-15»: padded, so a wrong imported date never breaks the day math
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Invalid Date';
  return dayFormat.format(date).replace(/^\d{1,3}(?=-)/, (y) => y.padStart(4, '0'));
};
const dayToUtc = (ymd) => new Date(`${ymd}T00:00:00Z`);
const shiftDay = (ymd, days) => addDays(dayToUtc(ymd), days).toISOString().slice(0, 10);

/** Whether a Bogotá day (YYYY-MM-DD) is a business day; with `saturdayOff`, Saturdays are not. */
export const isBusinessDay = (ymd, { saturdayOff = false } = {}) => {
  const date = dayToUtc(ymd);
  if (date.getUTCDay() === 0 || (saturdayOff && date.getUTCDay() === 6)) return false;
  return !colombianHolidays(date.getUTCFullYear()).has(key(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

/** Last day (YYYY-MM-DD) to pay a quota without arrears: its due day, moved to the next business day. */
export const graceEndDay = (dueDate, rules = {}) => {
  let day = toDay(dueDate);
  while (!isBusinessDay(day, rules)) day = shiftDay(day, 1);
  return day;
};

/**
 * Day (YYYY-MM-DD) Operix asks the buyer to pay by: the due day, or, when it is a Sunday or a holiday,
 * the last business day before it (Saturdays count unless `saturdayOff`), as finance companies do.
 * The grace of `graceEndDay` stays as a cushion; the reminder never mentions it.
 */
export const payByDay = (dueDate, rules = {}) => {
  let day = toDay(dueDate);
  if (isBusinessDay(day, rules)) return day;
  do day = shiftDay(day, -1); while (!isBusinessDay(day, rules));
  return day;
};

/** Why a Bogotá day (YYYY-MM-DD) is not a business day: 'domingo', 'sábado', 'festivo' or null. */
export const nonBusinessReason = (ymd, rules = {}) => {
  const day = toDay(ymd);
  if (isBusinessDay(day, rules)) return null;
  const weekday = dayToUtc(day).getUTCDay();
  if (weekday === 0) return 'domingo';
  // A Saturday that is a business day by law is off only because the project said so
  if (weekday === 6 && isBusinessDay(day)) return 'sábado';
  return 'festivo';
};

/**
 * Due dates before this instant are overdue: midnight in Bogotá of the day after the last business
 * day before today. On an ordinary day it is today's midnight, as before; after a Sunday or holiday
 * it goes back, so quotas due on those days are still in time.
 */
export const overdueCutoff = (now = new Date(), rules = {}) => {
  let day = shiftDay(toDay(now), -1);
  while (!isBusinessDay(day, rules)) day = shiftDay(day, -1);
  return new Date(`${shiftDay(day, 1)}T00:00:00-05:00`);
};

/** Days in arrears of a quota today: days after its grace end day, or 0. */
export const daysLate = (dueDate, now = new Date(), rules = {}) => {
  if (!dueDate) return 0;
  const days = Math.round((dayToUtc(toDay(now)) - dayToUtc(graceEndDay(dueDate, rules))) / DAY_MS);
  return Math.max(0, days);
};

/**
 * The non-business days between two Bogotá days (YYYY-MM-DD, both included) with how many days
 * each one's grace runs past it (`graceEndDay` minus the day). Lets a database query count days in
 * arrears as `daysLate` does: a due day found here moves forward by its shift, any other stays.
 */
export const graceShiftTable = (fromYmd, toYmd, rules = {}) => {
  const days = [];
  const shifts = [];
  for (let day = fromYmd; day <= toYmd; day = shiftDay(day, 1)) {
    if (isBusinessDay(day, rules)) continue;
    days.push(day);
    shifts.push(Math.round((dayToUtc(graceEndDay(day, rules)) - dayToUtc(day)) / DAY_MS));
  }
  return { days, shifts };
};
