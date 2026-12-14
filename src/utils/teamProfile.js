import crypto from 'crypto';
import { NO_ACCESS_EMAIL_DOMAIN } from './portalAccount.js';

/**
 * Team profiles without access: an advisor the import creates with only a name and a cédula
 * (planes/2026-12-11-importacion-marbella-terminaciones-asesores.md, part 2). The account still
 * needs an email and a password, so it gets an internal placeholder email and a random password
 * nobody knows, and `noAccess` keeps it from signing in until its profile is completed.
 */

/** Role of the advisors the import creates («Asesor comercial»). */
export const IMPORTED_ADVISOR_ROLE = 'vendedor';

/** State shown in Equipo for a profile without access. */
export const NO_ACCESS_LABEL = 'Perfil incompleto, sin acceso';

/** Internal email of a profile without access: unique, never shown and never reachable. */
export const noAccessEmail = () => `asesor-${crypto.randomBytes(9).toString('hex')}@${NO_ACCESS_EMAIL_DOMAIN}`;

/** A password nobody knows (the account cannot sign in with it). */
export const randomPassword = () => crypto.randomBytes(24).toString('base64url');

/**
 * A cédula as stored: without spaces, dots, commas or dashes, uppercased (cédulas de extranjería
 * may carry letters), at most 20 characters. '' when empty, null when it is not a document.
 */
export const normalizeDocumentNumber = (value) => {
  if (value === undefined || value === null) return '';
  const text = (typeof value === 'number' ? String(Math.trunc(value)) : String(value))
    .replace(/[\s.,-]/g, '')
    .toUpperCase();
  if (!text) return '';
  return /^[0-9A-Z]{3,20}$/.test(text) ? text : null;
};

export const DOCUMENT_ERROR = 'La cédula solo lleva números y letras (de 3 a 20)';
