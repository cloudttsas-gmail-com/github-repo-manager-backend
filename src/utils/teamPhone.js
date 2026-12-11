import { whatsappNumber } from './phone.js';

/**
 * A team member's mobile as stored: E.164 (+573001234567, or another country's number with its
 * code), '' when it is cleared, or null when it cannot receive WhatsApp (the caller answers with
 * PHONE_ERROR). Members saved before keep 10 digits (3XXXXXXXXX); the senders read both.
 */
export const PHONE_ERROR = 'Escribe un celular válido (en Colombia, 10 dígitos que empiezan por 3; en otro país, con su indicativo), o déjalo vacío';

export const teamPhone = (value) => {
  if (!String(value ?? '').replace(/\D/g, '')) return '';
  return whatsappNumber(value);
};
