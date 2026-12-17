import PlatformWhatsappNumber from '../models/PlatformWhatsappNumber.js';
import PlatformSetting from '../models/PlatformSetting.js';
import PlatformMessage from '../models/PlatformMessage.js';
import Company from '../models/Company.js';
import { whatsappService } from './whatsapp.service.js';
import { decryptSecret } from '../utils/secretBox.js';
import AppError from '../utils/AppError.js';
import { DEFAULT_TEMPLATES, EDITABLE_STATUSES, uploadSampleDocument } from './whatsappTemplates.service.js';
import { errorForLog } from '../utils/logPrivacy.js';

/**
 * Operix's own WhatsApp number (Administración › Plataforma › WhatsApp de Operix).
 * Several numbers may be connected; one is the sender of Operix's templates and messages.
 * Without a sender chosen in the panel, the WHATSAPP_* variables of the server are used.
 * The projects never send with it, in any environment: each one sends only with its own number.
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
        console.error('[PLATFORM WHATSAPP] sender token not readable, using the server variables:', errorForLog(decryptError));
      }
    }
  }
  return {
    account: account || envWhatsAppAccount(),
    senderNumberId: account ? setting.senderNumberId : null,
    error,
    loadedAt: Date.now(),
  };
};

/** Reads the sender again (after a change, or when the cache expired). */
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

/** The decrypted account of the Operix number with that phone_number_id (panel or variables), or null. */
export const accountForPlatformPhone = async (phoneNumberId) => {
  if (!phoneNumberId) return null;
  const number = await PlatformWhatsappNumber.findOne({ phoneNumberId: String(phoneNumberId) });
  if (number) return accountOfNumber(number);
  const env = envWhatsAppAccount();
  return env && String(env.phoneNumberId) === String(phoneNumberId) ? env : null;
};

/** True for a phone_number_id of an Operix number (panel or variables): its webhook events have no project. */
export const isPlatformPhoneNumberId = async (phoneNumberId) => {
  if (!phoneNumberId) return false;
  if (String(process.env.WHATSAPP_PHONE_NUMBER_ID || '') === String(phoneNumberId)) return true;
  return Boolean(await PlatformWhatsappNumber.exists({ phoneNumberId: String(phoneNumberId) }));
};

/**
 * One number, one project: Meta's events find the project by the number, so a repeated one would
 * send the messages of a project to another. Throws 409 when another project or Operix has it.
 */
export const assertNumberIsFree = async (phoneNumberId, companyId) => {
  const taken = await Company.exists({ _id: { $ne: companyId }, 'integrations.whatsappPhoneId': String(phoneNumberId) });
  if (taken || await isPlatformPhoneNumberId(phoneNumberId)) {
    throw new AppError('Ese número ya está conectado en Operix (en otro proyecto o como número de Operix).', 409);
  }
};

// ------------------------------------------------------------------ templates

/**
 * Templates Operix uses with its own number. Each WABA has its own: they must exist and be approved
 * in the WABA of the sender number. The notices of the projects (DEFAULT_TEMPLATES) never live here.
 */
const appUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3002').replace(/\/$/, '');
// Meta rejects parameters with line breaks, tabs or more than four spaces in a row
const paramText = (value, fallback) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim() || fallback;

/**
 * One of Operix's templates to the inmobiliarias: positional body variables (`fields`, in order, each
 * with its sample for Meta), the «Operix» footer and an optional URL button. A button with `key` has
 * a variable suffix after the app's address (filled from that value, `sample` when missing); without
 * it the URL is fixed (`path`).
 */
const platformTemplate = ({ category = 'UTILITY', trigger, body, fields, button }) => ({
  category,
  trigger,
  body,
  fields,
  button: button ? { text: button.text, key: button.key, path: button.path, sample: button.sample } : undefined,
  components: () => [
    { type: 'BODY', text: body, example: { body_text: [fields.map((f) => f.sample)] } },
    { type: 'FOOTER', text: 'Operix' },
    ...(button ? [{
      type: 'BUTTONS',
      buttons: [button.key
        ? { type: 'URL', text: button.text, url: `${appUrl()}/{{1}}`, example: [`${appUrl()}/${button.sample}`] }
        : { type: 'URL', text: button.text, url: `${appUrl()}/${button.path}` }],
    }] : []),
  ],
  params: (values = {}) => fields.map((f) => paramText(values[f.key], f.fallback ?? f.sample)),
  sendComponents(values = {}) {
    return [
      { type: 'body', parameters: this.params(values).map((text) => ({ type: 'text', text })) },
      ...(button?.key ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: paramText(values[button.key], button.sample) }] }] : []),
    ];
  },
});

const NAME = { key: 'name', label: 'Nombre del administrador', sample: 'Carlos', fallback: 'equipo' };
const AGENCY = { key: 'agency', label: 'Inmobiliaria', sample: 'Inmobiliaria Horizonte', fallback: 'tu inmobiliaria' };
const COMPLEX = { key: 'agency', label: 'Conjunto', sample: 'Conjunto Altos del Parque', fallback: 'tu conjunto' };
const ENTER = { text: 'Entrar a Operix' };

/**
 * Templates Operix uses with its own number. Each WABA has its own: they must exist and be approved
 * in the WABA of the sender number. The notices of the projects (DEFAULT_TEMPLATES) never live here.
 * The plataforma_* go to the admin of an inmobiliaria (tenantMessages.service.js); texts of
 * planes/2026-12-10-plantillas-operix-inmobiliarias.md, to be adjusted by Mario.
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
  // Meta rejected a version with the login email as marketing (Dec 2026): the email channel carries it.
  plataforma_bienvenida: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria (su propio WhatsApp)', when: 'Al crear la inmobiliaria desde el superadmin y con «Reenviar bienvenida». El correo para entrar va por el canal de correo; el botón lleva a crear la contraseña si la cuenta aún no entra.' },
    body: 'Hola {{1}}, {{2}} ya tiene su cuenta en Operix. Entra para conectar el WhatsApp de tus proyectos y cargar tus inmuebles. Si necesitas ayuda, responde este mensaje.',
    fields: [NAME, AGENCY],
    button: { ...ENTER, key: 'link', sample: 'admin/login' },
  }),
  // The same two messages for a residential complex (planes/2026-12-16-plantillas-operix-conjuntos.md). Only
  // facts of the account and help: Meta took warmer welcomes, with thanks or promises, for marketing.
  plataforma_bienvenida_conjunto: platformTemplate({
    trigger: { to: 'Responsable de la cuenta del conjunto (su propio WhatsApp)', when: 'Al crear el conjunto desde el superadmin y con «Reenviar bienvenida». El botón lleva a crear la contraseña si la cuenta aún no entra.' },
    body: 'Hola {{1}}, ya quedó lista la cuenta de {{2}} en Operix.\n\nToca el botón para entrar y revisar los datos del conjunto. Si algo no te queda claro, escríbenos por este chat y con gusto te ayudamos.',
    fields: [NAME, COMPLEX],
    button: { ...ENTER, key: 'link', sample: 'admin/login' },
  }),
  plataforma_por_vencer_conjunto: platformTemplate({
    trigger: { to: 'Responsable de la cuenta del conjunto', when: 'Una vez, los días configurados antes del fin de la suscripción (7 por defecto).' },
    body: 'Hola {{1}}, esperamos que estés muy bien. Te recordamos que el plan de {{2}} en Operix vence el {{3}}.\n\nSi ya lo renovaste, no te preocupes. Si necesitas ayuda con la renovación, responde este mensaje y con gusto te acompañamos.',
    fields: [NAME, COMPLEX, { key: 'date', label: 'Fecha', sample: '15 de diciembre de 2026' }],
  }),
  // Access of a team member whose profile an Operix account completed (an advisor loaded without
  // access). No email in the body (Meta took the welcome with it for marketing): the email channel carries it.
  plataforma_acceso_equipo: platformTemplate({
    trigger: { to: 'Persona del equipo (su propio WhatsApp)', when: 'Cuando una cuenta de Operix completa el perfil de un asesor que no tenía acceso (correo y WhatsApp) y con «Reenviar acceso». El botón lleva a crear la contraseña.' },
    body: 'Hola {{1}}, ya tienes acceso a Operix para el proyecto {{2}} de {{3}}. Toca el botón para crear tu contraseña. Si necesitas ayuda, responde este mensaje.',
    fields: [
      { key: 'name', label: 'Nombre de la persona', sample: 'Andrés', fallback: 'equipo' },
      { key: 'project', label: 'Proyecto', sample: 'Marbella', fallback: 'tu proyecto' },
      AGENCY,
    ],
    button: { text: 'Crear mi contraseña', key: 'link', sample: 'admin/create-password/ejemplo' },
  }),
  // Invitation of a new Operix superadmin (Administración › Plataforma › Superadministradores). No
  // email in the body (the email channel carries it); the button opens the one-time password link.
  plataforma_invitacion_superadmin: platformTemplate({
    trigger: { to: 'Nuevo superadministrador de Operix (su propio WhatsApp)', when: 'Cuando un superadministrador lo invita desde Superadministradores y con «Reenviar invitación». El botón lleva a crear la contraseña.' },
    body: 'Hola {{1}}, {{2}} te dio acceso como superadministrador de Operix. Toca el botón para crear tu contraseña y entrar al panel. El enlace sirve una sola vez y vence en 7 días.',
    fields: [
      { key: 'name', label: 'Nombre de la persona', sample: 'Laura', fallback: 'equipo' },
      { key: 'inviter', label: 'Quién invita', sample: 'Sebastián', fallback: 'El equipo de Operix' },
    ],
    button: { text: 'Crear mi contraseña', key: 'link', sample: 'admin/create-password/ejemplo' },
  }),
  plataforma_suscripcion_por_vencer: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria', when: 'Una vez, los días configurados antes del fin de la suscripción (7 por defecto).' },
    body: 'Hola {{1}}, el plan de {{2}} en Operix vence el {{3}}. Responde este mensaje para renovarlo y seguir enviando avisos a tus compradores.',
    fields: [NAME, AGENCY, { key: 'date', label: 'Fecha', sample: '15 de diciembre de 2026' }],
  }),
  plataforma_suscripcion_vencida: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria', when: 'Una vez, el día después del fin de la suscripción.' },
    body: 'Hola {{1}}, el plan de {{2}} en Operix venció el {{3}}. Responde este mensaje para renovarlo.',
    fields: [NAME, AGENCY, { key: 'date', label: 'Fecha', sample: '15 de diciembre de 2026' }],
  }),
  plataforma_cuenta_suspendida: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria', when: 'Al pasar la inmobiliaria a suspendida.' },
    body: 'Hola {{1}}, la cuenta de {{2}} en Operix está suspendida y tu equipo no puede entrar. Responde este mensaje para reactivarla.',
    fields: [NAME, AGENCY],
  }),
  plataforma_cuenta_reactivada: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria', when: 'Al pasar la inmobiliaria de suspendida a activa.' },
    body: 'Hola {{1}}, la cuenta de {{2}} en Operix está activa otra vez.',
    fields: [NAME, AGENCY],
    button: { ...ENTER, path: 'admin/login' },
  }),
  plataforma_seguimiento: platformTemplate({
    trigger: { to: 'Administrador de la inmobiliaria', when: 'Manual, desde Mensajes a inmobiliarias o Conversaciones de Operix. Meta puede pasarla a MARKETING.' },
    body: 'Hola {{1}}, te escribimos de Operix sobre {{2}}. ¿Tienes un momento?',
    fields: [NAME, { key: 'topic', label: 'Tema', sample: 'la conexión de tu WhatsApp', manual: true, max: 200 }],
  }),
  plataforma_novedades: platformTemplate({
    category: 'MARKETING',
    trigger: { to: 'Administrador de la inmobiliaria que acepta novedades', when: 'Manual, desde Mensajes a inmobiliarias, a una o varias inmobiliarias.' },
    body: 'Hola {{1}}, hay novedades en Operix: {{2}}. Si no quieres recibir estos mensajes, responde NO.',
    fields: [NAME, { key: 'news', label: 'Novedad', sample: 'ya puedes enviar estados de cuenta por WhatsApp', manual: true, max: 500 }],
    button: { text: 'Ver novedades', key: 'link', sample: 'ayuda' },
  }),
};

/** The full URL of a template's button with its values (the email shows it as a link), or null. */
export const templateButton = (templateName, values = {}) => {
  const button = PLATFORM_TEMPLATES[templateName]?.button;
  if (!button) return null;
  const suffix = button.key ? paramText(values[button.key], button.sample) : button.path;
  return { text: button.text, url: `${appUrl()}/${suffix}` };
};

/** The body of an Operix template with its values, as the admin reads it (preview). */
export const fillTemplateBody = (templateName, values = {}) => {
  const definition = PLATFORM_TEMPLATES[templateName];
  if (!definition?.params) return '';
  const params = definition.params(values);
  return definition.body.replace(/\{\{(\d+)\}\}/g, (match, n) => params[Number(n) - 1] ?? match);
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
 * `meta` (tenantId, kind, trigger, sentBy) is kept with the message. With `dedupeKey` the message is
 * claimed first: a key already claimed answers { success: false, duplicate: true } and sends nothing;
 * a send that never reached Meta (skipped) or that Meta failed on its side (5xx, rate limit, network)
 * frees the key so a later round can try again; a claim left «sending» for STALE_CLAIM_MS is free too.
 */
// A claim still «sending» after this long belongs to a send that died halfway (the API restarted)
export const STALE_CLAIM_MS = 6 * 60 * 60 * 1000;
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 130429]);

/** Meta failing on its side, a rate limit or a network error: worth trying again later. */
export const isRetryableSendError = (error) => {
  const status = Number(error?.status);
  if (!status) return true;
  return status >= 500 || status === 429 || META_RATE_LIMIT_CODES.has(Number(error?.metaCode));
};

/** Frees a dedupeKey whose claim was left «sending» longer than STALE_CLAIM_MS. True when it did. */
export const freeStaleClaim = async (dedupeKey) => {
  const result = await PlatformMessage.updateOne(
    { dedupeKey, status: 'sending', createdAt: { $lt: new Date(Date.now() - STALE_CLAIM_MS) } },
    { $set: { status: 'failed', reason: 'El envío quedó a medias; se intentó de nuevo.' }, $unset: { dedupeKey: 1 } },
  );
  return result.modifiedCount > 0;
};

export const sendPlatformTemplate = async ({ to, templateName, values = {}, components, account: given, context, meta = {}, dedupeKey } = {}) => {
  const account = given || await getServerWhatsAppAccount();
  const base = {
    channel: 'whatsapp', to: maskPhone(to), templateName, numberId: account?.numberId || undefined, phoneNumberId: account?.phoneNumberId,
    wabaId: account?.wabaId, source: account?.source, context, ...meta,
  };
  let claim = null;
  if (dedupeKey) {
    const claimKey = () => PlatformMessage.create({ ...base, status: 'sending', dedupeKey });
    try {
      claim = await claimKey();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      if (!(await freeStaleClaim(dedupeKey))) return { success: false, duplicate: true, error: 'Ese mensaje ya se envió.' };
      try {
        claim = await claimKey();
      } catch (again) {
        if (again?.code === 11000) return { success: false, duplicate: true, error: 'Ese mensaje ya se envió.' };
        throw again;
      }
    }
  }
  const record = (status, extra = {}, { free = status === 'skipped' } = {}) => {
    const write = claim
      ? PlatformMessage.updateOne({ _id: claim._id }, { $set: { status, ...extra }, ...(free ? { $unset: { dedupeKey: 1 } } : {}) })
      : PlatformMessage.create({ ...base, status, ...extra });
    return write.catch((error) => console.error('[PLATFORM WHATSAPP] message not recorded:', errorForLog(error)));
  };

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
    await record('skipped', { reason: error.message });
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
    await record('sent', { waMessageId, metaStatus: 'accepted' });
    return { success: true, provider: 'meta', data, waMessageId };
  } catch (error) {
    const retryable = isRetryableSendError(error);
    await record('failed', { reason: error.message }, { free: retryable });
    return { success: false, error: error.message, retryable };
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
