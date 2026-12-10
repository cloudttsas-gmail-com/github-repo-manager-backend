import mongoose from 'mongoose';
import PlatformWhatsappNumber from '../models/PlatformWhatsappNumber.js';
import PlatformSetting from '../models/PlatformSetting.js';
import PlatformMessage from '../models/PlatformMessage.js';
import { whatsappService } from './whatsapp.service.js';
import { decryptSecret } from '../utils/secretBox.js';
import AppError from '../utils/AppError.js';
import { DEFAULT_TEMPLATES, EDITABLE_STATUSES, uploadSampleDocument } from './whatsappTemplates.service.js';

/**
 * Operix's own WhatsApp number (Administración › Plataforma › WhatsApp de Operix).
 * Several numbers may be connected; one is the sender of Operix's templates and messages.
 * Without a sender chosen in the panel, the WHATSAPP_* variables of the server are used.
 * The projects never send with it in production: they use their own number.
 */

export const SETTING_KEY = 'whatsapp';
const CACHE_MS = 60 * 1000;
const LANGUAGE = 'es';

/** The account of the WHATSAPP_* variables, or null when they are not set. */
export const envWhatsAppAccount = () => {
  const { WHATSAPP_ACCESS_TOKEN: accessToken, WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_WABA_ID: wabaId } = process.env;
  if (!accessToken || !phoneNumberId) return null;
  return { accessToken, phoneNumberId, wabaId, own: false, source: 'env', numberId: null };
};

/**
 * Projects that send with Operix's number are chosen in the panel only outside production:
 * WHATSAPP_SERVER_PROJECTS_ENABLED=true (api-dev). api and api-dev both run with NODE_ENV=production,
 * so NODE_ENV cannot tell them apart.
 */
export const serverProjectsEnabled = () => process.env.NODE_ENV === 'test' || process.env.WHATSAPP_SERVER_PROJECTS_ENABLED === 'true';

export const envSlugs = () => (process.env.WHATSAPP_SERVER_ACCOUNT_SLUGS || '').split(',').map((s) => s.trim()).filter(Boolean);

/** The decrypted account of a connected platform number. */
export const accountOfNumber = (number) => ({
  accessToken: decryptSecret(number.accessTokenEncrypted),
  phoneNumberId: number.phoneNumberId,
  wabaId: number.wabaId,
  own: false,
  source: 'panel',
  numberId: number._id,
});

export const loadSetting = async () => PlatformSetting.findOneAndUpdate(
  { key: SETTING_KEY },
  { $setOnInsert: { key: SETTING_KEY } },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

// ------------------------------------------------------------------ cached state

let snapshot = null;
let loading = null;

const buildSnapshot = async () => {
  const setting = await PlatformSetting.findOne({ key: SETTING_KEY }).lean();
  let account = null;
  let error = null;
  if (setting?.senderNumberId) {
    const number = await PlatformWhatsappNumber.findById(setting.senderNumberId);
    if (number) {
      try {
        account = accountOfNumber(number);
      } catch (decryptError) {
        // A wrong or missing key never leaves Operix without a number: the variables take over
        error = decryptError.message;
        console.error('[PLATFORM WHATSAPP] sender token not readable, using the server variables:', decryptError.message);
      }
    }
  }
  return {
    account: account || envWhatsAppAccount(),
    senderNumberId: account ? setting.senderNumberId : null,
    serverProjectIds: setting?.serverProjectIds ? setting.serverProjectIds.map(String) : null,
    error,
    loadedAt: Date.now(),
  };
};

/** Reads the sender and the project list again (after a change, or when the cache expired). */
export const refreshServerWhatsApp = async () => {
  if (!loading) {
    loading = buildSnapshot()
      .then((next) => { snapshot = next; return next; })
      .finally(() => { loading = null; });
  }
  return loading;
};

/** Forgets the cached sender: the next read goes to the database. */
export const invalidateServerWhatsApp = () => { snapshot = null; };

const isStale = () => !snapshot || Date.now() - snapshot.loadedAt > CACHE_MS;

/**
 * The account Operix sends with: the sender number of the panel or, without one, the WHATSAPP_*
 * variables (null when neither exists). Cached for 60 seconds; every change in the panel refreshes it.
 */
export const getServerWhatsAppAccount = async () => {
  if (isStale()) await refreshServerWhatsApp();
  return snapshot.account;
};

/** The cached state for synchronous callers; refreshes it in the background when it expired. */
const currentSnapshot = () => {
  if (isStale() && mongoose.connection.readyState === 1) {
    refreshServerWhatsApp().catch((error) => console.error('[PLATFORM WHATSAPP] refresh failed:', error.message));
  }
  return snapshot || { account: envWhatsAppAccount(), senderNumberId: null, serverProjectIds: null };
};

/**
 * The server account for a project that has no number of its own, or null. Outside production the
 * projects of the panel list send with Operix's sender number; until that list is saved, the slugs
 * of WHATSAPP_SERVER_ACCOUNT_SLUGS (as before the panel existed).
 */
export const serverAccountForCompany = (company) => {
  if (!company) return null;
  const state = currentSnapshot();
  if (!state.account) return null;
  const listed = serverProjectsEnabled() && state.serverProjectIds
    ? state.serverProjectIds.includes(String(company._id))
    : Boolean(company.slug && envSlugs().includes(company.slug));
  return listed ? state.account : null;
};

/** True for a phone_number_id of an Operix number (panel or variables): its webhook events have no project. */
export const isPlatformPhoneNumberId = async (phoneNumberId) => {
  if (!phoneNumberId) return false;
  if (String(process.env.WHATSAPP_PHONE_NUMBER_ID || '') === String(phoneNumberId)) return true;
  return Boolean(await PlatformWhatsappNumber.exists({ phoneNumberId: String(phoneNumberId) }));
};

// ------------------------------------------------------------------ templates

/**
 * Templates Operix uses with its own number, as DEFAULT_TEMPLATES for the projects. Each WABA has
 * its own: they must exist and be approved in the WABA of the sender number. For now only the
 * test; the notices and charges to the inmobiliarias join later.
 */
export const PLATFORM_TEMPLATES = {
  operix_prueba_plataforma: {
    category: 'UTILITY',
    trigger: { to: 'Equipo de Operix', when: 'Solo con «Enviar prueba» en WhatsApp de Operix, para comprobar que un número envía.' },
    components: () => [
      { type: 'BODY', text: 'Hola {{1}}, este es un mensaje de prueba del número de WhatsApp de Operix. Si lo recibiste, el número quedó listo para enviar.', example: { body_text: [['Sebastián']] } },
      { type: 'FOOTER', text: 'Operix' },
    ],
    sendComponents: (values = {}) => [{ type: 'body', parameters: [{ type: 'text', text: String(values.name || 'equipo Operix') }] }],
  },
};

const REVIEW_STATES = { APPROVED: 'approved', PENDING: 'pending', IN_APPEAL: 'pending', REJECTED: 'rejected', PAUSED: 'paused', DISABLED: 'rejected' };

/**
 * PLATFORM_TEMPLATES (or the names given) against what Meta has in the WABA of an account: approved, in review
 * (pending), rejected (with Meta's reason), paused or missing. Never throws: a failing call gives { error }.
 */
export const reviewTemplates = async (account, names = Object.keys(PLATFORM_TEMPLATES)) => {
  let existing;
  try {
    existing = await whatsappService.getTemplates(account);
  } catch (error) {
    return { wabaId: account?.wabaId, error: error.message, templates: [], counts: null, total: names.length };
  }
  const byName = new Map(existing.filter((t) => t.language === LANGUAGE).map((t) => [t.name, t]));
  const templates = names.map((name) => {
    const found = byName.get(name);
    if (!found) return { name, state: 'missing', status: null };
    return { name, state: REVIEW_STATES[found.status] || 'pending', status: found.status, reason: found.rejected_reason && found.rejected_reason !== 'NONE' ? found.rejected_reason : undefined };
  });
  const counts = templates.reduce((acc, t) => ({ ...acc, [t.state]: (acc[t.state] || 0) + 1 }), { approved: 0, pending: 0, rejected: 0, paused: 0, missing: 0 });
  // All the approved templates of the WABA, to choose one for the test
  const approvedTemplates = existing
    .filter((t) => t.status === 'APPROVED')
    .map((t) => ({ name: t.name, language: t.language, category: t.category, variables: countBodyVariables(t) }));
  return { wabaId: account?.wabaId, templates, counts, total: names.length, approvedTemplates };
};

/** Positional or named variables of a template body. */
const countBodyVariables = (template) => {
  const text = (template.components || []).find((c) => c.type === 'BODY')?.text || '';
  return new Set(text.match(/\{\{[^}]+\}\}/g) || []).size;
};

/** Creates in the WABA of the account the PLATFORM_TEMPLATES it does not have. One row per template. */
export const ensurePlatformTemplates = async (account) => {
  const existing = await whatsappService.getTemplates(account);
  const byName = new Map(existing.filter((t) => t.language === LANGUAGE).map((t) => [t.name, t]));
  const results = [];
  for (const [name, definition] of Object.entries(PLATFORM_TEMPLATES)) {
    const current = byName.get(name);
    if (current) {
      results.push({ name, result: 'existing', status: current.status });
      continue;
    }
    try {
      const created = await whatsappService.createTemplate(account, { name, language: LANGUAGE, category: definition.category, components: definition.components() });
      results.push({ name, result: 'created', status: created.status || 'PENDING' });
    } catch (error) {
      results.push({ name, result: 'error', error: error.message });
    }
  }
  return results;
};

// ------------------------------------------------------------------ sending

const maskPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length > 4 ? `${'•'.repeat(Math.max(digits.length - 4, 0))}${digits.slice(-4)}` : digits;
};

/**
 * Sends a template with Operix's number. The template is always looked up in the WABA of that
 * number: when it is missing or not approved nothing goes out, no other WABA is tried, and the
 * reason stays in PlatformMessage. Same result shape as sendWhatsApp: { success, error } and never throws.
 * `account` defaults to the sender (getServerWhatsAppAccount); the panel test passes the chosen number.
 */
export const sendPlatformTemplate = async ({ to, templateName, values = {}, components, account: given, context } = {}) => {
  const account = given || await getServerWhatsAppAccount();
  const record = (status, extra = {}) => PlatformMessage.create({
    to: maskPhone(to), templateName, numberId: account?.numberId || undefined, phoneNumberId: account?.phoneNumberId,
    wabaId: account?.wabaId, source: account?.source, status, context, ...extra,
  }).catch((error) => console.error('[PLATFORM WHATSAPP] message not recorded:', error.message));

  if (!account) {
    const reason = 'Operix no tiene un número de WhatsApp: no hay número de envío ni variables del servidor.';
    await record('skipped', { reason });
    return { success: false, error: reason };
  }
  let template;
  try {
    const named = (await whatsappService.getTemplates(account)).filter((t) => t.name === templateName);
    template = named.find((t) => t.language === LANGUAGE) || named[0];
  } catch (error) {
    await record('failed', { reason: error.message });
    return { success: false, error: error.message };
  }
  if (!template || template.status !== 'APPROVED') {
    const reason = template
      ? `La plantilla ${templateName} está ${template.status} en la cuenta de WhatsApp (WABA ${account.wabaId}) del número de envío.`
      : `La plantilla ${templateName} no existe en la cuenta de WhatsApp (WABA ${account.wabaId}) del número de envío.`;
    await record('skipped', { reason });
    return { success: false, error: reason };
  }
  try {
    const sendComponents = components || PLATFORM_TEMPLATES[templateName]?.sendComponents(values) || [];
    const data = await whatsappService.sendTemplateMessage(account, to, templateName, template.language, sendComponents);
    const waMessageId = data?.messages?.[0]?.id;
    await record('sent', { waMessageId });
    return { success: true, provider: 'meta', data };
  } catch (error) {
    await record('failed', { reason: error.message });
    return { success: false, error: error.message };
  }
};

export { maskPhone };

// ---------------------------------------------------------------- editing a template of the WABA

const EDIT_BODY_MAX = 1024;
const EDIT_LINE_MAX = 60;
const VARIABLES = /\{\{\s*([^{}]*?)\s*\}\}/g;
const variablesOf = (text = '') => [...String(text).matchAll(VARIABLES)].map((m) => m[1]).sort();
const editFail = (message) => { throw new AppError(message, 400); };

/**
 * Why a template of the WABA cannot be edited from the panel, or null when it can: Meta only edits
 * approved, rejected or paused templates; code templates have Meta's fixed text; an image or video
 * header would need the file again.
 */
export const templateEditBlock = (template) => {
  if (!EDITABLE_STATUSES.includes(template.status)) return 'Meta la está revisando o la desactivó: todavía no se puede editar.';
  if (template.category === 'AUTHENTICATION') return 'Las plantillas de código tienen un texto fijo de Meta y no se editan.';
  const parts = template.components || [];
  if (parts.some((c) => !['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(c.type))) return 'Tiene partes que Operix no edita: edítala en el administrador de WhatsApp de Meta.';
  if (parts.some((c) => c.type === 'HEADER' && ['IMAGE', 'VIDEO', 'LOCATION'].includes(c.format))) return 'Su encabezado es una imagen o un video: edítala en el administrador de WhatsApp de Meta.';
  return null;
};

// The samples Meta needs for the body's variables: the ones it returned, or else those of the code
const bodyExample = (template) => {
  const current = (template.components || []).find((c) => c.type === 'BODY');
  if (current?.example) return current.example;
  const definition = DEFAULT_TEMPLATES[template.name] || PLATFORM_TEMPLATES[template.name];
  if (!definition) return undefined;
  return definition.components({ agency: 'Operix', handle: 'x' }).find((c) => c.type === 'BODY')?.example;
};

/**
 * Meta's edit payload for a template of an Operix WABA, from { header, body, footer } as the panel
 * sends them. The variables of the body stay the same ones (the send side fills them by position or
 * name), buttons and category do not change, and a document header gets a fresh sample PDF.
 */
export const buildWabaTemplateEdit = async (account, template, input = {}) => {
  const block = templateEditBlock(template);
  if (block) editFail(block);

  const components = JSON.parse(JSON.stringify(template.components || []));
  const bodyPart = components.find((c) => c.type === 'BODY');
  const text = String(input.body ?? '').trim();
  if (!text) editFail('Escribe el cuerpo del mensaje.');
  if (text.length > EDIT_BODY_MAX) editFail(`El cuerpo admite hasta ${EDIT_BODY_MAX} caracteres.`);
  if (/^\{\{/.test(text)) editFail('Meta no acepta un mensaje que empiece con un dato variable.');
  if (/\}\}$/.test(text.replace(/[.!?¡¿\s]+$/, ''))) editFail('Meta no acepta un mensaje que termine con un dato variable.');
  const expected = variablesOf(bodyPart?.text);
  if (variablesOf(text).join() !== expected.join()) {
    editFail(expected.length
      ? `El mensaje debe conservar los datos ${[...new Set(expected)].map((n) => `{{${n}}}`).join(', ')}, una vez cada uno: Operix los llena al enviar.`
      : 'Esta plantilla no lleva datos variables: quita los {{ }} del mensaje.');
  }
  if (bodyPart) {
    bodyPart.text = text;
    const example = bodyExample(template);
    if (expected.length && !example) editFail('Meta no devolvió los ejemplos de los datos de esta plantilla: edítala en el administrador de WhatsApp de Meta.');
    if (example) bodyPart.example = example;
  }

  const header = components.find((c) => c.type === 'HEADER');
  if (header?.format === 'TEXT' && input.header !== undefined) {
    const value = String(input.header).trim();
    if (!value) editFail('Escribe el encabezado o deja el que tiene.');
    if (value.length > EDIT_LINE_MAX) editFail(`El encabezado admite hasta ${EDIT_LINE_MAX} caracteres.`);
    if (variablesOf(value).join() !== variablesOf(header.text).join()) editFail('El encabezado debe conservar sus datos variables.');
    header.text = value;
  }
  if (header?.format === 'DOCUMENT') header.example = { header_handle: [await uploadSampleDocument(account.accessToken)] };

  const footerPart = components.find((c) => c.type === 'FOOTER');
  if (footerPart && input.footer !== undefined) {
    const value = String(input.footer).trim();
    if (!value) editFail('Escribe el pie o deja el que tiene.');
    if (value.length > EDIT_LINE_MAX) editFail(`El pie admite hasta ${EDIT_LINE_MAX} caracteres.`);
    if (/\{\{/.test(value)) editFail('Meta no acepta datos variables en el pie.');
    footerPart.text = value;
  }

  return { ...(template.parameter_format ? { parameter_format: template.parameter_format } : {}), components };
};
