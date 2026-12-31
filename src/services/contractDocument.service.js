import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import Contract, { SIGNATURE_STATUSES } from '../models/Contract.js';
import Quota from '../models/Quota.js';
import Company from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import ContractTemplateVersion from '../models/ContractTemplateVersion.js';
import AppError from '../utils/AppError.js';
import { authorIdOf } from '../utils/actor.js';
import { logAudit } from '../utils/auditLogger.js';
import { loadPdfImage } from '../utils/pdfImage.js';
import { SELLER_ROLES } from './collectionActions.service.js';
import { interestPolicyOf, resolveInterestPolicy } from './interestPolicy.service.js';
import { fileDisposition, statementTitle } from './statementSummary.service.js';
import { buildAmortization } from './contractDocs/amortization.js';
import { composeContract, composeAmortization, composeOtrosi, checkTemplateFields, mergeClauses, settingsOf, clauseLabel } from './contractDocs/compose.js';
import { FIELDS_BY_KEY, fieldCatalog } from './contractDocs/fields.js';
import { renderDocx } from './contractDocs/renderDocx.js';
import { renderPdf } from './contractDocs/renderPdf.js';
import { renderAmortizationXlsx } from './contractDocs/renderXlsx.js';
import { signersOf } from './contractDocs/esign.js';
import { currentVersionFor } from './contractTemplate.service.js';
import { documentProblem, readDocument } from '../utils/identityDocument.js';

/**
 * The contract's documents: the contract generated from the project template (Word and PDF), the
 * amortization table alone (Word, PDF, Excel, also without a template), the otrosí of a registered
 * amendment, the values and clauses given for one contract, and the signing state.
 */

export const LOCKED_SIGNATURE = ['enviado_a_firma', 'firmado_manual', 'firmado_electronico'];
export const isSigned = (contract) => ['firmado', 'con_otrosi'].includes(contract.legalStatus)
  || ['firmado_manual', 'firmado_electronico'].includes(contract.signature?.status);
export const isLocked = (contract) => isSigned(contract) || LOCKED_SIGNATURE.includes(contract.signature?.status);

export const FORMATS = {
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pdf: { mime: 'application/pdf' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
};

const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);
const actor = (req) => ({ by: authorIdOf(req?.user), byName: req?.user?.fullName || '' });

/** The contract in the caller's project; sellers only reach the contracts of their own sales. */
export const findContractFor = async ({ contractId, tenantId, companyId, user }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId }).populate('client').populate('lot');
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  if (SELLER_ROLES.includes(user?.role) && String(contract.sellerId) !== String(user.userId)) {
    throw new AppError('Contrato no encontrado', 404);
  }
  return contract;
};

const sellerNameOf = async (contract) => {
  if (!contract.sellerId) return null;
  const seller = await User.findById(contract.sellerId).populate('accountId', 'fullName').lean();
  return seller?.accountId?.fullName || null;
};

const buyersOf = (contract) => {
  const client = plain(contract.client) || {};
  const main = { name: client.name, documentType: client.documentType, idNumber: client.idNumber, expeditionPlace: client.expeditionPlace, address: client.address, phone: client.phone, email: client.email };
  return [main, ...(contract.contractDocument?.coBuyers || []).map(plain)];
};

/**
 * Everything the fields read for one contract. `settings` are the template's (amortization variant).
 */
export const buildContext = async ({ contract, settings, req, now = new Date() }) => {
  const [tenant, company, quotas, sellerName] = await Promise.all([
    Tenant.findById(contract.tenantId).lean(),
    Company.findOne({ _id: contract.companyId, tenantId: contract.tenantId }).lean(),
    Quota.find({ contract: contract._id, tenantId: contract.tenantId, companyId: contract.companyId }).lean(),
    sellerNameOf(contract),
  ]);
  const interest = contract.interestPolicy
    ? resolveInterestPolicy({}, contract.interestPolicy)
    : await interestPolicyOf(contract.tenantId, contract.companyId);
  const s = settingsOf({ settings });
  return {
    contract: plain(contract),
    buyers: buyersOf(contract),
    lot: plain(contract.lot),
    company: company || {},
    tenant: tenant || {},
    bankAccounts: (company?.bankAccounts || []).filter((a) => a.isActive !== false),
    quotas,
    interest,
    amortization: buildAmortization({ contract: plain(contract), quotas, variant: s.amortization.variant, yearTotals: s.amortization.yearTotals }),
    sellerName,
    generatedByName: req?.user?.fullName || '',
    overrides: { ...(contract.contractDocument?.fields || {}) },
    now,
  };
};

/** Synthetic sale to preview a template with the project's own data (no real buyer). */
export const sampleContext = async ({ tenantId, companyId, settings, req, now = new Date() }) => {
  const [tenant, company] = await Promise.all([
    Tenant.findById(tenantId).lean(),
    Company.findOne({ _id: companyId, tenantId }).lean(),
  ]);
  const at = (months, day) => {
    const d = new Date(now);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, day, 17));
  };
  const quotas = [
    { _id: 's0', type: 'inicial', number: 0, value: 1000000, dueDate: now, status: 'pagado', amountPaid: 1000000, paymentDate: now, paymentMethod: 'Transferencia' },
    { _id: 's1', type: 'inicial', number: 1, value: 23000000, dueDate: at(1, 10), status: 'pendiente', amountPaid: 0 },
    ...Array.from({ length: 24 }, (_, i) => ({ _id: `m${i + 1}`, type: 'normal', number: i + 1, value: i === 23 ? 2333341 : 2333333, dueDate: at(i + 2, 5), status: 'pendiente', amountPaid: 0 })),
  ];
  const contract = { totalValue: 80000000, paymentDay: 5, contractDate: now };
  const s = settingsOf({ settings });
  return {
    contract,
    buyers: [{ name: 'Comprador de ejemplo', idNumber: '1.000.000.000', expeditionPlace: 'Ciudad de ejemplo', address: 'Dirección de ejemplo', phone: '300 000 0000', email: 'comprador@ejemplo.com' }],
    lot: { lotNumber: '12', manzana: 'B', stage: '1', area: 160, propertyType: company?.propertyType || 'lotes' },
    company: company || {},
    tenant: tenant || {},
    bankAccounts: (company?.bankAccounts || []).filter((a) => a.isActive !== false),
    quotas,
    interest: resolveInterestPolicy(tenant?.interestPolicy, company?.interestPolicy),
    amortization: buildAmortization({ contract, quotas, variant: s.amortization.variant, yearTotals: s.amortization.yearTotals }),
    sellerName: 'Asesor de ejemplo',
    generatedByName: req?.user?.fullName || '',
    overrides: {},
    now,
  };
};

const pinnedVersion = async (contract) => {
  const id = contract.contractDocument?.templateVersionId;
  if (!id) return null;
  return ContractTemplateVersion.findOne({ _id: id, tenantId: contract.tenantId, companyId: contract.companyId }).lean();
};

/** The template version this contract's document uses: the pinned one, else the project default. */
const versionFor = async (contract) => {
  const pinned = await pinnedVersion(contract);
  if (pinned) return { version: pinned, latest: await currentVersionFor({ tenantId: contract.tenantId, companyId: contract.companyId, templateId: pinned.templateId }) };
  const current = await currentVersionFor({ tenantId: contract.tenantId, companyId: contract.companyId });
  return current ? { version: current.version, latest: current } : null;
};

const contractOptions = (contract) => ({
  edits: (contract.contractDocument?.clauseEdits || []).map(plain),
  extra: (contract.contractDocument?.extraClauses || []).map(plain),
});

const fileTitle = (kind, contract, company) => statementTitle(plain(contract.lot), company).replace(/^Estado de cuenta/, kind);

const render = async (model, format, { title, company, settings }) => {
  const showLogo = settings?.showLogo !== false;
  const logo = showLogo ? await loadPdfImage(company?.projectLogo || company?.logo) : null;
  if (format === 'docx') return renderDocx(model, { logo, title });
  if (format === 'pdf') return renderPdf(model, { logo, title });
  throw new AppError('Formato no disponible: elige Word o PDF.', 400);
};

const signatureState = (contract) => {
  const s = plain(contract.signature) || {};
  return {
    status: s.status || (isSigned(contract) ? 'firmado_manual' : 'borrador'),
    signers: s.signers || [],
    provider: s.provider || null,
    envelopeId: s.envelopeId || null,
    events: (s.events || []).slice(-20),
  };
};

/** What the contract page shows: template, values (with their source), clauses, signing state. */
export const getContractDocument = async ({ contractId, tenantId, companyId, user, req, withPreview = false }) => {
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  const found = await versionFor(contract);
  const settings = found?.version?.content?.settings;
  const ctx = await buildContext({ contract, settings, req });
  const doc = plain(contract.contractDocument) || {};
  const base = {
    contractId: contract._id,
    locked: isLocked(contract),
    signed: isSigned(contract),
    signature: signatureState(contract),
    coBuyers: doc.coBuyers || [],
    fieldOverrides: doc.fields || {},
    extraClauses: doc.extraClauses || [],
    clauseEdits: doc.clauseEdits || [],
    generatedAt: doc.generatedAt || null,
    generatedByName: doc.generatedByName || null,
    amortization: { ...ctx.amortization, rows: undefined, initial: undefined },
  };
  if (!found) return { ...base, template: null };
  const model = composeContract(found.version.content, ctx, contractOptions(contract));
  const clauses = mergeClauses(found.version.content.clauses, contractOptions(contract));
  return {
    ...base,
    template: {
      templateId: found.version.templateId,
      name: found.version.name,
      version: found.version.version,
      versionId: found.version._id,
      pinned: Boolean(doc.templateVersionId),
      latestVersion: found.latest?.version?.version || found.version.version,
      outdated: Boolean(found.latest && String(found.latest.version._id) !== String(found.version._id)),
    },
    fields: fieldCatalog().filter((f) => f.kind === 'text').map((f) => ({ ...f, value: model.values[f.key]?.value || null, source: model.values[f.key]?.source })),
    missingFields: model.missingFields,
    clauses: clauses.map((c, i) => ({ ...c, label: clauseLabel(i + 1, c.title) })),
    preview: withPreview ? model.blocks : undefined,
  };
};

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').slice(0, max) : '');

/**
 * Values and clauses for this contract only (before signing). Pins the template version the first
 * time; `useLatestVersion` moves it to the template's current version.
 */
export const updateContractDocument = async ({ contractId, tenantId, companyId, user, body = {}, req }) => {
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  if (isLocked(contract)) throw new AppError('El contrato ya está firmado o enviado a firma: los cambios se hacen con un otrosí.', 409);
  const doc = plain(contract.contractDocument) || {};

  if (body.templateId || body.useLatestVersion || !doc.templateVersionId) {
    const templateId = body.templateId || doc.templateId;
    const found = await currentVersionFor({ tenantId, companyId, templateId });
    if (!found) throw new AppError(body.templateId ? 'Esa plantilla no existe o no está publicada.' : 'El proyecto no tiene plantilla de contrato publicada. Créala en Configuración › Contratos.', 409);
    doc.templateId = found.template._id;
    doc.templateVersionId = found.version._id;
    doc.templateVersion = found.version.version;
    doc.templateName = found.template.name;
  }

  if (body.fields !== undefined) {
    if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) throw new AppError('Los datos del contrato no tienen el formato esperado.', 400);
    const fields = {};
    for (const [key, value] of Object.entries(body.fields)) {
      const def = FIELDS_BY_KEY.get(key);
      if (!def || def.kind !== 'text') throw new AppError(`No se reconoce el dato «${key}».`, 400);
      const textValue = clean(String(value ?? ''), 500).trim();
      if (textValue) fields[key] = textValue;
    }
    doc.fields = Object.keys(fields).length ? fields : undefined;
  }

  if (body.coBuyers !== undefined) {
    if (!Array.isArray(body.coBuyers) || body.coBuyers.length > 5) throw new AppError('Agrega hasta 5 compradores más.', 400);
    doc.coBuyers = body.coBuyers.map((b, i) => {
      const name = clean(b?.name, 150).trim();
      if (!name) throw new AppError(`Escribe el nombre del comprador ${i + 2}.`, 400);
      const problem = documentProblem(b.idNumber, b.documentType || null);
      if (problem) throw new AppError(`Comprador ${i + 2}: ${problem}`, 400);
      const { documentType, idNumber } = readDocument(clean(b.idNumber, 40), b.documentType);
      return { name, documentType: documentType || undefined, idNumber, expeditionPlace: clean(b.expeditionPlace, 120).trim(), address: clean(b.address, 200).trim(), phone: clean(b.phone, 40).trim(), email: clean(b.email, 150).trim() };
    });
  }

  const version = await ContractTemplateVersion.findById(doc.templateVersionId).lean();
  const templateIds = new Set((version?.content?.clauses || []).map((c) => c.id));

  if (body.extraClauses !== undefined) {
    if (!Array.isArray(body.extraClauses) || body.extraClauses.length > 20) throw new AppError('Agrega hasta 20 cláusulas especiales.', 400);
    doc.extraClauses = body.extraClauses.map((c, i) => {
      const clause = {
        id: typeof c?.id === 'string' && /^[\w-]{1,40}$/.test(c.id) ? c.id : `x-${randomUUID().slice(0, 8)}`,
        title: clean(c?.title, 200).trim(),
        body: clean(c?.body, 30000),
        paragraphs: (Array.isArray(c?.paragraphs) ? c.paragraphs : []).map((p) => clean(p, 20000)).filter((p) => p.trim()).slice(0, 20),
        afterClauseId: templateIds.has(c?.afterClauseId) ? c.afterClauseId : undefined,
      };
      if (!clause.body.trim()) throw new AppError(`Escribe el texto de la cláusula especial ${i + 1}.`, 400);
      return clause;
    });
  }

  if (body.clauseEdits !== undefined) {
    if (!Array.isArray(body.clauseEdits)) throw new AppError('Los cambios de cláusulas no tienen el formato esperado.', 400);
    doc.clauseEdits = body.clauseEdits.filter((e) => templateIds.has(e?.clauseId)).map((e) => ({
      clauseId: e.clauseId,
      removed: Boolean(e.removed),
      ...(e.title !== undefined ? { title: clean(e.title, 200).trim() } : {}),
      ...(e.body !== undefined ? { body: clean(e.body, 30000) } : {}),
      ...(Array.isArray(e.paragraphs) ? { paragraphs: e.paragraphs.map((p) => clean(p, 20000)).filter((p) => p.trim()).slice(0, 20) } : {}),
    }));
  }

  const { unknownFields, misplacedFields } = checkTemplateFields({ clauses: [...(doc.extraClauses || []), ...(doc.clauseEdits || []).map((e) => ({ body: e.body, paragraphs: e.paragraphs }))] });
  if (unknownFields.length) throw new AppError(`Estos campos no existen: ${unknownFields.map((f) => `{{${f}}}`).join(', ')}.`, 400);
  if (misplacedFields.length) throw new AppError(`${misplacedFields.map((f) => `{{${f}}}`).join(', ')} es una tabla o lista: ponla sola en su propio párrafo.`, 400);

  doc.updatedAt = new Date();
  doc.updatedBy = authorIdOf(req?.user);
  doc.updatedByName = req?.user?.fullName || '';
  contract.contractDocument = doc;
  await contract.save();
  await logAudit(req, {
    action: 'UPDATE_CONTRACT_DOCUMENT',
    module: 'CONTRACTS',
    targetId: contract._id,
    details: { templateVersion: doc.templateVersion, fields: Object.keys(doc.fields || {}), coBuyers: (doc.coBuyers || []).length, extraClauses: (doc.extraClauses || []).length, clauseEdits: (doc.clauseEdits || []).length },
  });
  return getContractDocument({ contractId, tenantId, companyId, user, req });
};

/** Word or PDF of the contract. The first download pins the template version and starts the signing record. */
export const generateContractFile = async ({ contractId, tenantId, companyId, user, format, req }) => {
  if (!['docx', 'pdf'].includes(format)) throw new AppError('Elige Word (docx) o PDF.', 400);
  let contract = await findContractFor({ contractId, tenantId, companyId, user });
  if (!contract.contractDocument?.templateVersionId && !isLocked(contract)) {
    await updateContractDocument({ contractId, tenantId, companyId, user, body: {}, req });
    contract = await findContractFor({ contractId, tenantId, companyId, user });
  }
  const found = await versionFor(contract);
  if (!found) throw new AppError('El proyecto no tiene plantilla de contrato publicada. Créala en Configuración › Contratos.', 409);
  const ctx = await buildContext({ contract, settings: found.version.content.settings, req });
  const model = composeContract(found.version.content, ctx, contractOptions(contract));
  const title = fileTitle('Contrato', contract, ctx.company);
  const buffer = await render(model, format, { title, company: ctx.company, settings: settingsOf(found.version.content) });

  const signature = plain(contract.signature) || {};
  const update = {
    'contractDocument.generatedAt': new Date(),
    'contractDocument.generatedBy': authorIdOf(req?.user),
    'contractDocument.generatedByName': req?.user?.fullName || '',
  };
  if (!signature.status) {
    update.signature = { status: isSigned(contract) ? 'firmado_manual' : 'borrador', signers: signersOf({ buyers: ctx.buyers, tenant: ctx.tenant }), events: [{ type: 'generado', at: new Date(), ...actor(req), detail: { format, templateVersion: found.version.version } }] };
  }
  await Contract.updateOne({ _id: contract._id, tenantId, companyId }, { $set: update, $inc: { 'contractDocument.generatedCount': 1 } });
  await logAudit(req, { action: 'GENERATE_CONTRACT_DOCUMENT', module: 'CONTRACTS', targetId: contract._id, details: { format, templateVersion: found.version.version, missingFields: model.missingFields.map((f) => f.key) } });
  return { buffer, mime: FORMATS[format].mime, disposition: fileDisposition('attachment', title, format), missingFields: model.missingFields };
};

/** The amortization table alone: JSON, Word, PDF or Excel. Works without a template. */
export const amortizationFile = async ({ contractId, tenantId, companyId, user, format = 'json', query = {}, req }) => {
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  const found = await versionFor(contract);
  const own = settingsOf(found?.version?.content);
  const amortization = {
    variant: ['simple', 'interest'].includes(query.variant) ? query.variant : own.amortization.variant,
    yearTotals: ['year_end', 'running', 'none'].includes(query.yearTotals) ? query.yearTotals : own.amortization.yearTotals,
  };
  const ctx = await buildContext({ contract, settings: { ...own, amortization }, req });
  if (format === 'json') return { json: ctx.amortization };
  const model = composeAmortization(ctx, { settings: { ...own, amortization } });
  const title = fileTitle('Tabla de amortización', contract, ctx.company);
  if (format === 'xlsx') {
    return { buffer: renderAmortizationXlsx(ctx.amortization, { values: model.values }), mime: FORMATS.xlsx.mime, disposition: fileDisposition('attachment', title, 'xlsx') };
  }
  const buffer = await render(model, format, { title, company: ctx.company, settings: own });
  return { buffer, mime: FORMATS[format].mime, disposition: fileDisposition('attachment', title, format) };
};

const otrosiEntry = (contract, entryId) => {
  const otrosis = (contract.planHistory || []).filter((h) => h.kind === 'otrosi');
  const index = otrosis.findIndex((h) => String(h._id) === String(entryId));
  if (index < 0) throw new AppError('Otrosí no encontrado', 404);
  return { entry: plain(otrosis[index]), number: index + 1, raw: otrosis[index] };
};

/** Word or PDF of a registered otrosí (planHistory kind 'otrosi'). */
export const otrosiFile = async ({ contractId, entryId, tenantId, companyId, user, format, req }) => {
  if (!['docx', 'pdf'].includes(format)) throw new AppError('Elige Word (docx) o PDF.', 400);
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  const { entry, number } = otrosiEntry(contract, entryId);
  const found = await versionFor(contract);
  const ctx = await buildContext({ contract, settings: found?.version?.content?.settings, req });
  const model = composeOtrosi(ctx, entry, { number, content: found?.version?.content });
  const title = fileTitle(`Otrosí ${number}`, contract, ctx.company);
  const buffer = await render(model, format, { title, company: ctx.company, settings: settingsOf(found?.version?.content) });
  await logAudit(req, { action: 'GENERATE_OTROSI_DOCUMENT', module: 'CONTRACTS', targetId: contract._id, details: { entryId, number, format } });
  return { buffer, mime: FORMATS[format].mime, disposition: fileDisposition('attachment', title, format) };
};

/** The signed copy of an otrosí generated in Operix (PDF to R2, on its history entry). */
export const uploadSignedOtrosi = async ({ contractId, entryId, tenantId, companyId, user, file, req }) => {
  if (!file) throw new AppError('Adjunta el otrosí firmado en PDF.', 400);
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  const { raw, number } = otrosiEntry(contract, entryId);
  const { uploadToR2 } = await import('../utils/storage.js');
  raw.documentUrl = await uploadToR2(file, 'contracts');
  raw.contractSigned = true;
  if (['firmado', 'con_otrosi'].includes(contract.legalStatus)) contract.legalStatus = 'con_otrosi';
  await contract.save();
  await logAudit(req, { action: 'UPLOAD_SIGNED_OTROSI', module: 'CONTRACTS', targetId: contract._id, details: { entryId, number, documentUrl: raw.documentUrl } });
  return contract;
};

const MANUAL_STATUSES = ['borrador', 'listo_para_firmar'];

/** «Listo para firmar» or back to «Borrador»; signing itself is the upload of the signed copy. */
export const setSignatureStatus = async ({ contractId, tenantId, companyId, user, status, req }) => {
  if (!MANUAL_STATUSES.includes(status)) throw new AppError('El estado de firma solo cambia aquí entre borrador y listo para firmar. Para firmado, sube el contrato firmado.', 400);
  const contract = await findContractFor({ contractId, tenantId, companyId, user });
  if (isLocked(contract)) throw new AppError('El contrato ya está firmado o enviado a firma.', 409);
  const ctx = await buildContext({ contract, req });
  const signature = plain(contract.signature) || {};
  const from = signature.status || 'borrador';
  contract.signature = {
    ...signature,
    status,
    signers: signersOf({ buyers: ctx.buyers, tenant: ctx.tenant }),
    events: [...(signature.events || []), { type: 'estado', at: new Date(), ...actor(req), detail: { from, to: status } }],
  };
  await contract.save();
  await logAudit(req, { action: 'SET_CONTRACT_SIGNATURE_STATUS', module: 'CONTRACTS', targetId: contract._id, details: { from, to: status } });
  return signatureState(contract);
};

/**
 * Called when the signed copy is uploaded (legal state «firmado») or the state goes back to «sin
 * firmar». An e-signed contract keeps its state.
 */
export const applyLegalStatusToSignature = (contract, { status, documentUrl, req }) => {
  const signature = plain(contract.signature) || {};
  if (signature.status === 'firmado_electronico') return;
  const now = new Date();
  if (status === 'firmado') {
    contract.signature = {
      ...signature,
      status: 'firmado_manual',
      completedAt: now,
      signedDocumentUrl: documentUrl || signature.signedDocumentUrl,
      signers: (signature.signers || []).map((s) => ({ ...s, status: 'firmado', signedAt: contract.signedAt || now })),
      events: [...(signature.events || []), { type: 'firmado_manual', at: now, ...actor(req), detail: { documentUrl } }],
    };
  } else if (signature.status) {
    contract.signature = {
      ...signature,
      status: 'borrador',
      completedAt: undefined,
      signers: (signature.signers || []).map((s) => ({ ...s, status: 'pendiente', signedAt: undefined })),
      events: [...(signature.events || []), { type: 'sin_firmar', at: now, ...actor(req) }],
    };
  }
};

export { SIGNATURE_STATUSES };
