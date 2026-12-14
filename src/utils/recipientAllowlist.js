// Outside production, WHATSAPP_ALLOWED_RECIPIENTS limits who WhatsApp messages can reach.
// Comma-separated phone numbers; matching compares the last 10 digits. Unset or blank = no limit.
export const RECIPIENT_NOT_ALLOWED = 'recipient_not_allowed';

const lastTenDigits = (value) => String(value ?? '').replace(/\D/g, '').slice(-10);

export const isRecipientAllowed = (to, env = process.env) => {
  const raw = (env.WHATSAPP_ALLOWED_RECIPIENTS || '').trim();
  if (!raw) return true;
  const target = lastTenDigits(to);
  if (!target) return false;
  return raw
    .split(',')
    .map((entry) => lastTenDigits(entry.trim()))
    .filter(Boolean)
    .includes(target);
};

export const assertRecipientAllowed = (to, env = process.env) => {
  if (isRecipientAllowed(to, env)) return;
  const error = new Error('Número no permitido en el ambiente de pruebas');
  error.code = RECIPIENT_NOT_ALLOWED;
  throw error;
};
