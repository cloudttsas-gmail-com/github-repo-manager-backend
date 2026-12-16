/**
 * What may be written in the server logs about an error or an address. The logs never carry the
 * phone, email, document, name or codes of a person: an entry names records by their id. Some
 * errors quote the value that failed (a duplicate email, the number a provider refused) and some
 * addresses carry the document or a one-time link, so both are cleaned first.
 */

const EMAIL = /[^\s@<>"'(),:;{}[\]]+@[^\s@<>"'(),:;{}[\]]+\.[^\s@<>"'(),:;{}[\]]+/g;
// A phone or a document: 7 digits or more, with or without separators (never part of a record id)
const NUMBER = /(?<!\w)\+?\d(?:[\s().-]*\d){6,}(?!\w)/g;

const withoutPersonalData = (text) => String(text ?? '').replace(EMAIL, '[email]').replace(NUMBER, '[number]');

/** An error in one line, without the values it quotes. */
export const errorForLog = (error) => withoutPersonalData(error?.message ? `${error.name || 'Error'}: ${error.message}` : error);

/** An error with where it failed, without the values it quotes. Never print one whole: its fields quote them too. */
export const stackForLog = (error) => withoutPersonalData(error?.stack || error?.message || error);

// Routes whose next part is a document or a one-time link: /client/:idNumber, /password-setup/:token…
const PRIVATE_PART = /\/(client|client-validation|password-setup)\/([^/]+)/g;
const RECORD_ID = /^[0-9a-f]{24}$/i;

/** A request path without documents or one-time links; record ids stay, to find the case. */
export const pathForLog = (path) => String(path ?? '').replace(
  PRIVATE_PART,
  (whole, route, value) => (RECORD_ID.test(value) ? whole : `/${route}/[private]`),
);
