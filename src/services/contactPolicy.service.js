import mongoose from 'mongoose';
import CampaignRecipient from '../models/CampaignRecipient.js';
import CollectionAction from '../models/CollectionAction.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import StatementDelivery from '../models/StatementDelivery.js';
import { colombianHolidays } from '../utils/businessDays.js';

/**
 * When and how often a project may contact its buyers: the limits of Ley 2300 de 2023 (to be
 * confirmed by legal). Weekdays 7:00-19:00, Saturdays 8:00-15:00, never Sundays or holidays, and
 * one collection message a week per channel. A project can narrow the hours, never widen them.
 */
export const LEGAL_CONTACT_POLICY = {
  weekdayStart: 7,
  weekdayEnd: 19,
  saturdayStart: 8,
  saturdayEnd: 15,
  weeklyLimit: 1,
};

const HOUR_MS = 60 * 60 * 1000;
// Bogotá has no daylight saving time
const BOGOTA_OFFSET_MS = -5 * HOUR_MS;

const hour = (value, fallback) => (Number.isInteger(value) && value >= 0 && value <= 24 ? value : fallback);

/** The project's hours inside the legal ones; anything saved outside them is cut to the limit. */
export const resolveContactPolicy = (policy = {}) => {
  const p = policy || {};
  const law = LEGAL_CONTACT_POLICY;
  const resolved = {
    weekdayStart: Math.max(hour(p.weekdayStart, law.weekdayStart), law.weekdayStart),
    weekdayEnd: Math.min(hour(p.weekdayEnd, law.weekdayEnd), law.weekdayEnd),
    saturdayStart: Math.max(hour(p.saturdayStart, law.saturdayStart), law.saturdayStart),
    saturdayEnd: Math.min(hour(p.saturdayEnd, law.saturdayEnd), law.saturdayEnd),
    weeklyLimit: law.weeklyLimit,
  };
  if (resolved.weekdayEnd <= resolved.weekdayStart) Object.assign(resolved, { weekdayStart: law.weekdayStart, weekdayEnd: law.weekdayEnd });
  if (resolved.saturdayEnd < resolved.saturdayStart) Object.assign(resolved, { saturdayStart: law.saturdayStart, saturdayEnd: law.saturdayEnd });
  return resolved;
};

/** Checks a policy sent by the panel; throws a message for the first wrong field. */
export const validateContactPolicy = (input = {}, current = {}) => {
  const law = LEGAL_CONTACT_POLICY;
  const out = {};
  for (const [field, min, max, days] of [
    ['weekdayStart', law.weekdayStart, law.weekdayEnd, 'de lunes a viernes'],
    ['weekdayEnd', law.weekdayStart, law.weekdayEnd, 'de lunes a viernes'],
    ['saturdayStart', law.saturdayStart, law.saturdayEnd, 'los sábados'],
    ['saturdayEnd', law.saturdayStart, law.saturdayEnd, 'los sábados'],
  ]) {
    if (input[field] === undefined) continue;
    const value = Number(input[field]);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`La Ley 2300 de 2023 solo permite escribir entre las ${min}:00 y las ${max}:00 ${days}.`);
    out[field] = value;
  }
  if (['allowSundays', 'allowHolidays'].some((field) => input[field] === true || input[field] === 'true')) {
    throw new Error('La Ley 2300 de 2023 no permite escribir los domingos ni los festivos.');
  }
  if (input.weeklyLimit !== undefined && Number(input.weeklyLimit) !== law.weeklyLimit) {
    throw new Error('La Ley 2300 de 2023 permite un solo mensaje de cobranza por semana.');
  }
  const merged = { ...resolveContactPolicy(current), ...out };
  if (merged.weekdayEnd <= merged.weekdayStart) throw new Error('El horario de lunes a viernes debe terminar después de empezar.');
  if (merged.saturdayEnd < merged.saturdayStart) throw new Error('El horario del sábado debe terminar después de empezar.');
  return out;
};

// ---------------------------------------------------------------- calendar (Bogotá)

/** { y, m (0-11), d, weekday (0 = Sunday), hour, minute } of an instant in Bogotá. */
const bogotaParts = (date) => {
  const local = new Date(date.getTime() + BOGOTA_OFFSET_MS);
  return {
    y: local.getUTCFullYear(), m: local.getUTCMonth(), d: local.getUTCDate(),
    weekday: local.getUTCDay(), hour: local.getUTCHours(), minute: local.getUTCMinutes(),
  };
};

/** The instant of a Bogotá wall-clock time. */
const bogotaInstant = (y, m, d, h = 0) => new Date(Date.UTC(y, m, d, h) - BOGOTA_OFFSET_MS);

const key = (y, m, d) => `${y}-${m}-${d}`;

// The holiday calendar lives in utils/businessDays.js (also used for due dates)
export { colombianHolidays };

const isHolidayParts = ({ y, m, d }) => colombianHolidays(y).has(key(y, m, d));

/** Allowed [start, end) hours of a Bogotá day, or null when no contact is allowed that day. */
const hoursOfDay = (parts, policy) => {
  if (isHolidayParts(parts) || parts.weekday === 0) return null;
  if (parts.weekday === 6) return policy.saturdayEnd > policy.saturdayStart ? [policy.saturdayStart, policy.saturdayEnd] : null;
  return [policy.weekdayStart, policy.weekdayEnd];
};

/** Whether `now` falls inside the hours the policy allows. */
export const isWithinContactHours = (now, policy) => {
  const parts = bogotaParts(now);
  const hours = hoursOfDay(parts, policy);
  return !!hours && parts.hour >= hours[0] && parts.hour < hours[1];
};

/** `now` if contact is allowed then, otherwise the start of the next allowed window. */
export const nextContactWindow = (now, policy) => {
  if (isWithinContactHours(now, policy)) return now;
  const today = bogotaParts(now);
  for (let ahead = 0; ahead < 21; ahead += 1) {
    const day = bogotaParts(bogotaInstant(today.y, today.m, today.d + ahead, 12));
    const hours = hoursOfDay(day, policy);
    if (!hours) continue;
    const start = bogotaInstant(day.y, day.m, day.d, hours[0]);
    if (start > now) return start;
  }
  return null;
};

/** Monday 00:00 (Bogotá) of the week `now` falls in. */
export const startOfBogotaWeek = (now = new Date()) => {
  const parts = bogotaParts(now);
  const back = (parts.weekday + 6) % 7;
  return bogotaInstant(parts.y, parts.m, parts.d - back);
};

/**
 * WhatsApp collection contacts of each client this week: messages of sends that went out, quota
 * reminders Operix sent on its own, collection actions recorded by WhatsApp and account statements the
 * team sent by WhatsApp (source 'panel', from the panel or the manual batch send; the ones the buyer asked
 * for on the portal or the public link are not a contact, art. 8).
 * Returns a Map clientId → count.
 */
export const weeklyWhatsAppContacts = async ({ tenantId, companyId, clientIds, excludeCampaignId, excludeNoticeId }, now = new Date()) => {
  const since = startOfBogotaWeek(now);
  const ids = clientIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  const scope = { tenantId: new mongoose.Types.ObjectId(String(tenantId)), companyId: new mongoose.Types.ObjectId(String(companyId)), clientId: { $in: ids } };
  const [sent, actions, reminders, statements] = await Promise.all([
    CampaignRecipient.aggregate([
      { $match: { ...scope, sentAt: { $gte: since }, ...(excludeCampaignId ? { campaignId: { $ne: new mongoose.Types.ObjectId(String(excludeCampaignId)) } } : {}) } },
      { $group: { _id: '$clientId', count: { $sum: 1 } } },
    ]),
    CollectionAction.aggregate([
      { $match: { ...scope, channel: 'whatsapp', createdAt: { $gte: since } } },
      { $group: { _id: '$clientId', count: { $sum: 1 } } },
    ]),
    ScheduledNotice.aggregate([
      { $match: { ...scope, collection: true, sentAt: { $gte: since }, ...(excludeNoticeId ? { _id: { $ne: new mongoose.Types.ObjectId(String(excludeNoticeId)) } } : {}) } },
      { $group: { _id: '$clientId', count: { $sum: 1 } } },
    ]),
    StatementDelivery.aggregate([
      { $match: { ...scope, channel: 'whatsapp', source: 'panel', status: 'sent', createdAt: { $gte: since } } },
      { $group: { _id: '$clientId', count: { $sum: 1 } } },
    ]),
  ]);
  const counts = new Map();
  [...sent, ...actions, ...reminders, ...statements].forEach((row) => counts.set(String(row._id), (counts.get(String(row._id)) || 0) + row.count));
  return counts;
};
