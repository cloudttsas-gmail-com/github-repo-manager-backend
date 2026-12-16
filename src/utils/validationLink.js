import crypto from 'crypto';
import Client from '../models/Client.js';

/** The link a buyer receives to confirm their contact data: secret, for one use and for a few days */
export const VALIDATION_LINK_DAYS = 7;

/** Gives the client a new link, replacing the one before, and answers its address */
export const createValidationLink = async (client, companySlug) => {
  client.validationToken = crypto.randomBytes(32).toString('hex');
  client.validationTokenExpiresAt = new Date(Date.now() + VALIDATION_LINK_DAYS * 24 * 60 * 60 * 1000);
  await client.save();
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3002';
  return `${frontendUrl}/p/${companySlug}/validate-client?token=${client.validationToken}`;
};

/** The client of a link that still opens, or null. A link without an end date is from before they had one. */
export const clientOfValidationLink = (token, companyId) => (
  typeof token === 'string' && token
    ? Client.findOne({ validationToken: token, companyId, validationTokenExpiresAt: { $gt: new Date() } })
      .select('+validationToken +validationTokenExpiresAt')
    : null
);

/** Whether the address createValidationLink gave still opens */
export const isValidationLinkOpen = async (url, companyId) => {
  const token = URL.canParse(String(url)) ? new URL(url).searchParams.get('token') : null;
  return Boolean(await clientOfValidationLink(token, companyId));
};

/** The link was used: it opens no more */
export const closeValidationLink = (client) => {
  client.validationToken = undefined;
  client.validationTokenExpiresAt = undefined;
};
