import AppError from '../../utils/AppError.js';
import { documentTypeOf } from '../../utils/identityDocument.js';

/**
 * Electronic signature providers. None is connected yet (phase 2 of the contracts plan): the
 * contract already keeps signatureStatus, signers, provider, envelopeId and events, so connecting
 * one only means writing an adapter with this shape and registering it in PROVIDERS.
 *
 * An adapter:
 *   name                                   'docusign', 'zapsign', …
 *   createEnvelope({ contract, file, fileName, signers }) → { envelopeId, signers: [{ role, providerSignerId }] }
 *   getStatus(envelopeId)                   → { status: 'enviado_a_firma' | 'firmado_electronico' | 'rechazado', signers, completedAt }
 *   downloadSigned(envelopeId)              → Buffer (the signed PDF, stored in R2 like a scanned one)
 *   parseWebhook(req)                       → { envelopeId, event, status, signers } or null when it is not theirs
 */

const PROVIDERS = {};

export const registerSignatureProvider = (adapter) => {
  const missing = ['name', 'createEnvelope', 'getStatus', 'downloadSigned', 'parseWebhook'].filter((key) => !adapter?.[key]);
  if (missing.length) throw new Error(`Signature provider without ${missing.join(', ')}`);
  PROVIDERS[adapter.name] = adapter;
  return adapter;
};

export const availableSignatureProviders = () => Object.keys(PROVIDERS);

/** The provider configured for e-signature, or a 501 explaining it is not available yet. */
export const signatureProvider = (name = process.env.ESIGN_PROVIDER) => {
  const adapter = name ? PROVIDERS[name] : null;
  if (!adapter) throw new AppError('La firma electrónica todavía no está disponible. Imprime el contrato, fírmalo y sube el documento escaneado.', 501);
  return adapter;
};

/** Signers of a contract: each buyer and the agency's legal representative. */
export const signersOf = ({ buyers = [], tenant = {} }) => [
  ...buyers.filter((b) => b?.name).map((b) => ({ role: 'comprador', name: b.name, documentType: documentTypeOf(b), documentNumber: b.idNumber || '', email: b.email || '', phone: b.phone || '', status: 'pendiente' })),
  ...(tenant.legalRepresentative?.name
    ? [{ role: 'representante_legal', name: tenant.legalRepresentative.name, documentNumber: tenant.legalRepresentative.idNumber || '', email: tenant.email || '', phone: tenant.phone || '', status: 'pendiente' }]
    : []),
];
