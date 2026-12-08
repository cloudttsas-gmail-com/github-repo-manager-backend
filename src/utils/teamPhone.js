/**
 * A team member's mobile as stored: a Colombian mobile of 10 digits (3XXXXXXXXX), '' when it is
 * cleared, or null when it is not a mobile (the caller answers with PHONE_ERROR).
 */
export const PHONE_ERROR = 'Escribe un celular colombiano de 10 dígitos que empiece por 3, o déjalo vacío';

export const teamPhone = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return '';
  const local = /^57\d{10}$/.test(digits) ? digits.slice(2) : digits;
  return /^3\d{9}$/.test(local) ? local : null;
};
