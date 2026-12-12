/**
 * WhatsApp identifies a person by phone number or, since usernames, by a business-scoped user ID
 * (BSUID): an ISO country code, a dot and up to 128 letters or digits («CO.13491208655302741918»,
 * «US.ENT.11815799212886844830» for a parent BSUID). A user with a username may reach a business
 * with the BSUID alone: Meta then omits the phone number from the webhook.
 */
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;

export const isBsuid = (value) => BSUID.test(String(value || '').trim());

/** A phone number as WhatsApp wants it: digits only, and 57 in front of a Colombian mobile of 10 digits. */
export const phoneDigits = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 && digits.startsWith('3') ? `57${digits}` : digits;
};

/** How a chat keeps who it is with: the BSUID as it came, or the phone in digits. */
export const contactKey = (value) => (isBsuid(value) ? String(value).trim() : phoneDigits(value));

/** The addressee of a Cloud API send: `recipient` for a BSUID, `to` for a phone number. */
export const recipientFields = (value) => (isBsuid(value) ? { recipient: String(value).trim() } : { to: phoneDigits(value) });

/**
 * Who wrote an incoming message: the phone (when Meta shares it) and the BSUID. Meta puts the phone in
 * `from` and in the contact's `wa_id`, and the BSUID in `from_user_id` and the contact's `user_id`.
 */
export const inboundSender = (value = {}, message = {}) => {
  const fromPhone = phoneDigits(message.from);
  const userId = [message.from_user_id, isBsuid(message.from) ? message.from : null].find(isBsuid) || null;
  const contacts = value.contacts || [];
  const contact = contacts.find((c) => (fromPhone && phoneDigits(c.wa_id) === fromPhone) || (userId && c.user_id === userId))
    || (contacts.length === 1 ? contacts[0] : null);
  const phone = [fromPhone, phoneDigits(contact?.wa_id)].find((p) => p && p.length >= 10) || null;
  return {
    phone,
    userId: userId || (isBsuid(contact?.user_id) ? contact.user_id : null),
    profileName: contact?.profile?.name || contact?.profile?.username || undefined,
  };
};

/**
 * A `system` message saying a person's BSUID changed (`user_changed_number`, `user_changed_user_id`):
 * the old and the new BSUID, or null when it says something else.
 */
export const changedUserId = (message = {}) => {
  if (message.type !== 'system') return null;
  const system = message.system || {};
  if (!['user_changed_number', 'user_changed_user_id'].includes(system.type)) return null;
  const fromBody = String(system.body || '').match(/from\s+(\S+)\s+to\s+(\S+)/i) || [];
  const previous = [system.previous_user_id, fromBody[1]].find(isBsuid);
  const next = [system.user_id, message.from_user_id, fromBody[2]].find(isBsuid);
  return previous && next && previous !== next ? { previous, next } : null;
};
