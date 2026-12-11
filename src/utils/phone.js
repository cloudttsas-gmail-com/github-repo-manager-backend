/**
 * Phone numbers with their country calling code (indicativo).
 *
 * The app sends numbers in E.164 ('+' and digits, e.g. +573001234567) and new records store them
 * that way. Older records may hold a Colombian number without its code (3001234567, 601 555 1234):
 * every reader here takes those as +57, so they keep working.
 */

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

/** Written with its code: «+…» or «00…». */
const hasInternationalPrefix = (raw) => raw.startsWith('+') || raw.startsWith('00');

/**
 * Any phone in E.164: '' when empty, null when it cannot be read.
 * With «+» (or 00): 8 to 15 digits. Without it: only a Colombian mobile or landline (10 digits,
 * 3XX… or 60X…), alone or after 57, which gets +57.
 */
export const phoneE164 = (value) => {
  const raw = String(value ?? '').trim();
  const digits = digitsOf(raw);
  if (!digits) return '';
  if (hasInternationalPrefix(raw)) {
    const full = raw.startsWith('00') ? digits.slice(2) : digits;
    return full.length >= 8 && full.length <= 15 ? `+${full}` : null;
  }
  if (/^(3\d{9}|60\d{8})$/.test(digits)) return `+57${digits}`;
  if (/^57(3\d{9}|60\d{8})$/.test(digits)) return `+${digits}`;
  return null;
};

/**
 * A number that can receive WhatsApp, in E.164, or null: a Colombian mobile (+57 3XX XXX XXXX;
 * Colombian landlines are not WhatsApp) or another country's number with its code.
 * `bareInternational` also takes another country's number typed without «+» (11 to 15 digits not
 * starting with 57), as the forms of the team and the superadmin always did. Buyers' numbers do
 * not: an old free-text phone without «+» is only read as Colombian.
 */
export const whatsappNumber = (value, { bareInternational = true } = {}) => {
  const raw = String(value ?? '').trim();
  const digits = digitsOf(raw);
  if (!digits) return null;
  if (!hasInternationalPrefix(raw) && bareInternational && !digits.startsWith('57') && digits.length >= 11 && digits.length <= 15) {
    return `+${digits}`;
  }
  const number = phoneE164(raw);
  if (!number) return null;
  if (number.startsWith('+57')) return /^\+573\d{9}$/.test(number) ? number : null;
  return number;
};

/** Whether two stored or typed numbers are the same phone (3001234567 and +573001234567 are). */
export const samePhone = (a, b) => {
  const left = phoneE164(a);
  const right = phoneE164(b);
  if (left && right) return left === right;
  return digitsOf(a) === digitsOf(b);
};

export const WHATSAPP_PHONE_ERROR = 'Escribe un celular válido: en Colombia, 10 dígitos que empiezan por 3; en otro país, con su indicativo (+).';
