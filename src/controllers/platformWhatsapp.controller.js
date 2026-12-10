import mongoose from 'mongoose';
import PlatformWhatsappNumber from '../models/PlatformWhatsappNumber.js';
import PlatformSetting from '../models/PlatformSetting.js';
import Company from '../models/Company.js';
import Tenant from '../models/Tenant.js';
import AuditLog from '../models/AuditLog.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { encryptSecret, hasPlatformSecretsKey } from '../utils/secretBox.js';
import { escapeRegex } from '../utils/regex.js';
import { connectMetaNumber, verifyManualNumber, releaseMetaNumber, fetchNumberStatus } from '../services/metaNumbers.service.js';
import {
  SETTING_KEY, PLATFORM_TEMPLATES, accountOfNumber, envWhatsAppAccount, ensurePlatformTemplates, loadSetting,
  maskPhone, refreshServerWhatsApp, reviewTemplates as reviewWaba, sendPlatformTemplate, serverProjectsEnabled, envSlugs,
  buildWabaTemplateEdit, templateEditBlock,
} from '../services/platformWhatsapp.service.js';
import { DEFAULT_TEMPLATES, TEMPLATE_TRIGGERS, ensureDefaultTemplates } from '../services/whatsappTemplates.service.js';
import { actorOf } from '../services/templateHistory.service.js';
import { whatsappService } from '../services/whatsapp.service.js';

/**
 * Administración › Plataforma › WhatsApp de Operix (superadmin only, see platformWhatsapp.routes.js).
 * Operix's own numbers: connect, choose the sender, disconnect, release from Meta, test, projects
 * that send with the sender (outside production) and the history.
 */

const MODULE = 'PLATFORM_WHATSAPP';
const TEST_LIMIT = 10;
const TEST_WINDOW_MS = 60 * 60 * 1000;

const audit = (req, action, targetId, details) => logAudit(req, { action: `PLATFORM_WHATSAPP_${action}`, module: MODULE, targetId: targetId ? String(targetId) : undefined, details });
const digits = (value) => String(value || '').replace(/\D/g, '');
const validId = (id) => mongoose.isValidObjectId(id);

/**
 * Outside production the demo projects send their notices (codigo, bienvenida, cuotas, recibos…) with
 * Operix's number, so its WABA needs the project templates too: they join the review and the
 * «crear las que faltan» button. In production the Operix number only has its own templates.
 */
const templateNames = () => [...Object.keys(PLATFORM_TEMPLATES), ...(serverProjectsEnabled() ? Object.keys(DEFAULT_TEMPLATES) : [])];
const reviewTemplates = (account) => reviewWaba(account, templateNames());

/** First project that sends with Operix's number: its inmobiliaria signs the footer of the notices. */
const serverProject = async () => {
  if (!serverProjectsEnabled()) return null;
  const { serverProjectIds } = await loadSetting();
  if (serverProjectIds?.length) return Company.findOne({ _id: { $in: serverProjectIds } });
  const slugs = envSlugs();
  return slugs.length ? Company.findOne({ slug: { $in: slugs } }) : null;
};

/** After every change the cached sender of the whole API is read again. */
const changed = () => refreshServerWhatsApp().catch((error) => console.error('[PLATFORM WHATSAPP] refresh failed:', error.message));

const findNumber = async (id) => (validId(id) ? PlatformWhatsappNumber.findById(id) : null);

/** The account of the WHATSAPP_* variables, without its token. */
const envSummary = () => {
  const env = envWhatsAppAccount();
  return env ? { phoneNumberId: env.phoneNumberId, wabaId: env.wabaId || null } : null;
};

/** One template review per WABA: two numbers of the same WABA share their templates. */
const reviewsByWaba = async (numbers) => {
  const reviews = {};
  for (const number of numbers) {
    if (reviews[number.wabaId]) continue;
    try {
      reviews[number.wabaId] = await reviewTemplates(accountOfNumber(number));
    } catch (error) {
      reviews[number.wabaId] = { wabaId: number.wabaId, error: error.message, templates: [], counts: null, total: templateNames().length };
    }
  }
  return reviews;
};

const projectsOf = async (ids) => {
  if (!ids?.length) return [];
  const companies = await Company.find({ _id: { $in: ids } }).select('name slug tenantId').lean();
  const tenants = await Tenant.find({ _id: { $in: companies.map((c) => c.tenantId) } }).select('name').lean();
  const tenantName = new Map(tenants.map((t) => [String(t._id), t.name]));
  return companies.map((c) => ({ _id: c._id, name: c.name, slug: c.slug, tenantName: tenantName.get(String(c.tenantId)) || '' }));
};

/** GET /: numbers (without secrets), sender, where sending comes from, projects and template reviews. */
export const getOverview = async (req, res, next) => {
  try {
    const setting = await loadSetting();
    const numbers = await PlatformWhatsappNumber.find().sort({ connectedAt: 1 });
    const sender = numbers.find((n) => String(n._id) === String(setting.senderNumberId)) || null;
    const reviews = await reviewsByWaba(numbers);
    const env = envSummary();
    let envReview = null;
    if (!sender && env?.wabaId) envReview = await reviewTemplates(envWhatsAppAccount());
    res.json({
      success: true,
      data: {
        numbers: numbers.map((n) => ({ ...n.toJSON(), isSender: Boolean(sender && String(sender._id) === String(n._id)) })),
        senderNumberId: sender?._id || null,
        source: sender ? 'panel' : (env ? 'env' : 'none'),
        env,
        envReview,
        templateReviews: reviews,
        platformTemplates: Object.keys(PLATFORM_TEMPLATES),
        serverProjects: {
          enabled: serverProjectsEnabled(),
          saved: Array.isArray(setting.serverProjectIds),
          envSlugs: (process.env.WHATSAPP_SERVER_ACCOUNT_SLUGS || '').split(',').map((s) => s.trim()).filter(Boolean),
          projects: await projectsOf(setting.serverProjectIds),
        },
        secretsKeyConfigured: hasPlatformSecretsKey(),
      },
    });
  } catch (error) { next(error); }
};

/**
 * Keeps a number Meta already accepted: encrypted token and PIN, its status on Meta, and the first
 * number becomes the sender. Answers 201, or 409 when the number is already there.
 */
const saveNumber = async (req, res, connected, source) => {
  const status = await fetchNumberStatus(connected);
  let number;
  try {
    number = await PlatformWhatsappNumber.create({
      wabaId: connected.wabaId,
      wabaName: status.wabaName,
      phoneNumberId: connected.phoneNumberId,
      displayPhone: status.displayPhone || connected.displayPhoneNumber,
      verifiedName: status.verifiedName || connected.verifiedName,
      nameStatus: status.nameStatus,
      mode: connected.mode,
      source,
      status: status.status,
      qualityRating: status.qualityRating,
      messagingLimit: status.messagingLimit,
      accessTokenEncrypted: encryptSecret(connected.accessToken),
      pinEncrypted: connected.pin ? encryptSecret(connected.pin) : undefined,
      connectedBy: { accountId: req.user.accountId, name: req.user.fullName, email: req.user.email },
      lastCheckedAt: status.error ? undefined : new Date(),
      lastCheckError: status.error,
    });
  } catch (error) {
    if (error?.code === 11000) throw new AppError('Ese número ya está conectado a Operix.', 409);
    throw error;
  }

  // The first number becomes the sender; later ones wait until someone chooses them
  await loadSetting();
  let isSender = false;
  if (await PlatformWhatsappNumber.countDocuments() === 1) {
    const promoted = await PlatformSetting.updateOne({ key: SETTING_KEY, senderNumberId: null }, { $set: { senderNumberId: number._id } });
    isSender = promoted.modifiedCount === 1;
  }
  await changed();

  await audit(req, source === 'manual' ? 'REGISTER_MANUAL' : 'CONNECT', number._id, { phone: number.displayPhone, wabaId: number.wabaId, mode: number.mode, isSender });
  res.status(201).json({ success: true, data: { number: { ...number.toJSON(), isSender } } });
};

/**
 * POST /numbers/manual { phoneNumberId, wabaId, accessToken, mode?, pin? }: keeps a number typed
 * by hand, for an account the Embedded Signup cannot pick (Operix SAS owns Operix's Meta app).
 * Meta checks the token, the WABA and the number first; nothing is kept when a check fails.
 */
export const registerManualNumber = async (req, res, next) => {
  try {
    const phoneNumberId = digits(req.body?.phoneNumberId);
    const wabaId = digits(req.body?.wabaId);
    const accessToken = String(req.body?.accessToken || '').trim();
    const mode = req.body?.mode === 'coexistence' ? 'coexistence' : 'cloud';
    const pin = req.body?.pin ? String(req.body.pin) : undefined;
    if (!phoneNumberId || !wabaId || !accessToken) {
      return next(new AppError('Escribe el identificador del número, el de la cuenta de WhatsApp (WABA) y el token.', 400));
    }
    if (pin && (mode !== 'cloud' || !/^\d{6}$/.test(pin))) {
      return next(new AppError('El PIN es de 6 dígitos y solo sirve para registrar un número de la Cloud API.', 400));
    }
    if (!hasPlatformSecretsKey()) return next(new AppError('Falta la variable PLATFORM_SECRETS_KEY en el servidor: sin ella Operix no guarda el token del número.', 503));
    if (await PlatformWhatsappNumber.exists({ phoneNumberId })) return next(new AppError('Ese número ya está conectado a Operix.', 409));

    const verified = await verifyManualNumber({ accessToken, wabaId, phoneNumberId, mode, pin });
    await saveNumber(req, res, verified, 'manual');
  } catch (error) { next(error); }
};

/** POST /numbers { code, wabaId, phoneNumberId, mode, pin? }: connects a number to Operix's app. */
export const connectNumber = async (req, res, next) => {
  try {
    const { code, wabaId, phoneNumberId } = req.body || {};
    const mode = req.body?.mode === 'cloud' ? 'cloud' : 'coexistence';
    if (!code) return next(new AppError('Falta el código del registro de Meta.', 400));
    if (mode === 'cloud' && !/^\d{6}$/.test(String(req.body?.pin || ''))) {
      return next(new AppError('Para un número nuevo (cloud) escribe un PIN de 6 dígitos.', 400));
    }
    // Without the key the token could not be saved: fail before touching Meta
    if (!hasPlatformSecretsKey()) return next(new AppError('Falta la variable PLATFORM_SECRETS_KEY en el servidor: sin ella Operix no guarda el token del número.', 503));
    if (phoneNumberId && await PlatformWhatsappNumber.exists({ phoneNumberId: String(phoneNumberId) })) {
      return next(new AppError('Ese número ya está conectado a Operix.', 409));
    }

    const connected = await connectMetaNumber({ code, wabaId, phoneNumberId, mode, pin: mode === 'cloud' ? String(req.body.pin) : undefined });
    if (await PlatformWhatsappNumber.exists({ phoneNumberId: connected.phoneNumberId })) {
      return next(new AppError('Ese número ya está conectado a Operix.', 409));
    }
    await saveNumber(req, res, connected, 'signup');
  } catch (error) { next(error); }
};

/** POST /numbers/:id/refresh: reads the number's status on Meta again. */
export const refreshNumber = async (req, res, next) => {
  try {
    const number = await findNumber(req.params.id);
    if (!number) return next(new AppError('Número no encontrado', 404));
    const status = await fetchNumberStatus(accountOfNumber(number));
    if (status.error) {
      number.lastCheckError = status.error;
    } else {
      Object.assign(number, Object.fromEntries(Object.entries(status).filter(([, v]) => v !== undefined)));
      number.lastCheckError = undefined;
      number.lastCheckedAt = new Date();
    }
    await number.save();
    res.json({ success: true, data: { number: number.toJSON() } });
  } catch (error) { next(error); }
};

/** PUT /sender { numberId | null }: chooses the sender; null goes back to the server variables. */
export const setSender = async (req, res, next) => {
  try {
    const { numberId } = req.body || {};
    let number = null;
    if (numberId !== null && numberId !== undefined && numberId !== '') {
      number = await findNumber(numberId);
      if (!number) return next(new AppError('Número no encontrado', 404));
    }
    const before = await loadSetting();
    await PlatformSetting.updateOne({ key: SETTING_KEY }, { $set: { senderNumberId: number?._id || null } });
    await changed();
    const review = number ? await reviewTemplates(accountOfNumber(number)) : (envWhatsAppAccount()?.wabaId ? await reviewTemplates(envWhatsAppAccount()) : null);
    await audit(req, 'SENDER', number?._id, {
      from: before.senderNumberId ? String(before.senderNumberId) : 'env',
      to: number ? String(number._id) : 'env',
      phone: number?.displayPhone,
      missingTemplates: review?.templates?.filter((t) => t.state !== 'approved').map((t) => `${t.name}:${t.state}`),
    });
    res.json({ success: true, data: { senderNumberId: number?._id || null, source: number ? 'panel' : 'env', review } });
  } catch (error) { next(error); }
};

const assertNotSender = async (number) => {
  const setting = await loadSetting();
  if (String(setting.senderNumberId) === String(number._id)) {
    throw new AppError('Es el número de envío: elige otro número de envío (o vuelve a las variables del servidor) antes de quitarlo.', 409);
  }
};

/** DELETE /numbers/:id: disconnects in Operix only; on Meta the number stays registered and subscribed. */
export const disconnectNumber = async (req, res, next) => {
  try {
    const number = await findNumber(req.params.id);
    if (!number) return next(new AppError('Número no encontrado', 404));
    await assertNotSender(number);
    await PlatformWhatsappNumber.deleteOne({ _id: number._id });
    await changed();
    await audit(req, 'DISCONNECT', number._id, { phone: number.displayPhone, wabaId: number.wabaId, mode: number.mode });
    res.json({ success: true, message: 'Número desconectado de Operix. En Meta sigue registrado y suscrito a la app.' });
  } catch (error) { next(error); }
};

const COEXISTENCE_STEPS = 'Para terminar, desde el celular con la app WhatsApp Business: Configuración › Cuenta › Plataforma empresarial › Desconectar cuenta.';

/**
 * POST /numbers/:id/release { confirm }: releases the number from Operix on Meta and then in Operix.
 * When Meta fails nothing is deleted (502 with Meta's message), so it is never released on one side only.
 */
export const releaseNumber = async (req, res, next) => {
  try {
    const number = await findNumber(req.params.id);
    if (!number) return next(new AppError('Número no encontrado', 404));
    await assertNotSender(number);
    const expected = digits(number.displayPhone);
    const confirm = digits(req.body?.confirm);
    if (!confirm || !expected || !expected.endsWith(confirm) || confirm.length < Math.min(10, expected.length)) {
      return next(new AppError('Escribe el número completo para confirmar que lo quieres liberar.', 400));
    }

    // The app stays subscribed while another Operix number (or a project) uses the same WABA
    const others = await PlatformWhatsappNumber.countDocuments({ wabaId: number.wabaId, _id: { $ne: number._id } });
    const projects = await Company.countDocuments({ 'integrations.whatsappWabaId': number.wabaId, 'integrations.whatsappConnectedAt': { $ne: null } });
    const unsubscribe = others === 0 && projects === 0;

    const { steps } = await releaseMetaNumber({ ...accountOfNumber(number), mode: number.mode, unsubscribe });

    await PlatformWhatsappNumber.deleteOne({ _id: number._id });
    await changed();
    await audit(req, 'RELEASE', number._id, { phone: number.displayPhone, wabaId: number.wabaId, mode: number.mode, steps, keptSubscription: !unsubscribe });
    res.json({
      success: true,
      data: { steps, keptSubscription: !unsubscribe, nextSteps: number.mode === 'coexistence' ? COEXISTENCE_STEPS : null },
      message: 'Número liberado de Operix.',
    });
  } catch (error) { next(error); }
};

const wabaAccount = async (wabaId) => {
  const number = await PlatformWhatsappNumber.findOne({ wabaId: String(wabaId) }).sort({ connectedAt: 1 });
  if (number) return accountOfNumber(number);
  const env = envWhatsAppAccount();
  if (env?.wabaId && String(env.wabaId) === String(wabaId)) return env;
  return null;
};

/**
 * GET /wabas/:wabaId/templates/all: every template of that WABA as Meta has it (status, category,
 * rejection reason and components), with which ones Operix creates and uses.
 */
export const listWabaTemplates = async (req, res, next) => {
  try {
    const account = await wabaAccount(req.params.wabaId);
    if (!account) return next(new AppError('Ningún número de Operix está en esa cuenta de WhatsApp.', 404));
    const ours = new Set(templateNames());
    const templates = await whatsappService.getTemplates(account);
    res.json({
      success: true,
      data: templates
        .map((t) => ({
          id: t.id, name: t.name, language: t.language, status: t.status, category: t.category,
          reason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : undefined,
          components: t.components || [], operix: ours.has(t.name),
          use: PLATFORM_TEMPLATES[t.name] ? 'platform' : DEFAULT_TEMPLATES[t.name] ? 'notice' : null,
          trigger: PLATFORM_TEMPLATES[t.name]?.trigger || TEMPLATE_TRIGGERS[t.name] || null,
          editBlock: templateEditBlock(t),
        }))
        .sort((a, b) => Number(b.operix) - Number(a.operix) || a.name.localeCompare(b.name)),
    });
  } catch (error) { next(error); }
};

/**
 * PUT /wabas/:wabaId/templates/:templateId { header, body, footer }: edits a template of that WABA
 * and sends it back to Meta's review. Meta limits edits of an approved template (once a day, 10 in
 * 30 days) and answers 429 past them.
 */
export const editWabaTemplate = async (req, res, next) => {
  try {
    const account = await wabaAccount(req.params.wabaId);
    if (!account) return next(new AppError('Ningún número de Operix está en esa cuenta de WhatsApp.', 404));
    const templates = await whatsappService.getTemplates(account);
    const current = templates.find((t) => String(t.id) === String(req.params.templateId));
    if (!current) return next(new AppError('Esa plantilla ya no está en la cuenta de WhatsApp.', 404));
    const payload = await buildWabaTemplateEdit(account, current, req.body || {});
    await whatsappService.editTemplate(account, current.id, payload);
    const textOf = (components, type) => (components || []).find((c) => c.type === type)?.text;
    await audit(req, 'TEMPLATE_EDIT', current.id, {
      wabaId: req.params.wabaId, name: current.name, fromStatus: current.status,
      before: { header: textOf(current.components, 'HEADER'), body: textOf(current.components, 'BODY'), footer: textOf(current.components, 'FOOTER') },
      after: { header: textOf(payload.components, 'HEADER'), body: textOf(payload.components, 'BODY'), footer: textOf(payload.components, 'FOOTER') },
    });
    res.json({ success: true, message: 'Plantilla enviada a revisión de Meta', data: { id: current.id, name: current.name, status: 'PENDING' } });
  } catch (error) { next(error); }
};

/** GET /wabas/:wabaId/templates: the review of Operix's templates in that WABA. */
export const getWabaTemplates = async (req, res, next) => {
  try {
    const account = await wabaAccount(req.params.wabaId);
    if (!account) return next(new AppError('Ningún número de Operix está en esa cuenta de WhatsApp.', 404));
    res.json({ success: true, data: await reviewTemplates(account) });
  } catch (error) { next(error); }
};

/** POST /wabas/:wabaId/templates/defaults: creates in that WABA the Operix templates it lacks. */
export const createWabaTemplates = async (req, res, next) => {
  try {
    const account = await wabaAccount(req.params.wabaId);
    if (!account) return next(new AppError('Ningún número de Operix está en esa cuenta de WhatsApp.', 404));
    const results = await ensurePlatformTemplates(account);
    const project = await serverProject();
    if (project) {
      const notices = await ensureDefaultTemplates(project, { account, actor: actorOf(req.user) }).catch((error) => [{ name: 'operix_*', result: 'error', error: error.message }]);
      results.push(...notices);
    }
    await audit(req, 'TEMPLATES_DEFAULTS', req.params.wabaId, { results: results.map((r) => `${r.name}:${r.result}`) });
    res.json({ success: true, data: { results, review: await reviewTemplates(account) } });
  } catch (error) { next(error); }
};

/** POST /test { numberId, to, templateName }: sends an approved template from a chosen number. 10 per hour. */
export const sendTest = async (req, res, next) => {
  try {
    if (process.env.ENABLE_NOTIFICATIONS !== 'true') {
      return next(new AppError('Los envíos de WhatsApp están apagados en este ambiente.', 503));
    }
    const { numberId, templateName } = req.body || {};
    const to = digits(req.body?.to);
    if (to.length < 10 || to.length > 15) return next(new AppError('Escribe un celular con indicativo (o uno colombiano de 10 dígitos).', 400));
    if (!templateName) return next(new AppError('Elige una plantilla aprobada.', 400));
    const recent = await AuditLog.countDocuments({ userId: req.user.accountId, action: 'PLATFORM_WHATSAPP_TEST', createdAt: { $gte: new Date(Date.now() - TEST_WINDOW_MS) } });
    if (recent >= TEST_LIMIT) return res.status(429).json({ success: false, message: 'Ya enviaste 10 pruebas en la última hora. Intenta más tarde.' });

    let account;
    if (numberId) {
      const number = await findNumber(numberId);
      if (!number) return next(new AppError('Número no encontrado', 404));
      account = accountOfNumber(number);
    } else {
      account = envWhatsAppAccount();
      if (!account) return next(new AppError('Elige un número conectado.', 400));
    }
    const isPlatform = Boolean(PLATFORM_TEMPLATES[templateName]);
    if (!isPlatform) {
      // A template with data needs values Operix does not have here: only the ones without variables
      const review = await reviewTemplates(account);
      const chosen = review.approvedTemplates?.find((t) => t.name === templateName);
      if (chosen?.variables) return next(new AppError('Esa plantilla lleva datos: para la prueba usa una de Operix o una sin datos.', 400));
    }
    const result = await sendPlatformTemplate({ to, templateName, account, values: { name: req.user.fullName?.split(' ')[0] }, components: isPlatform ? undefined : [], context: 'panel_test' });
    await audit(req, 'TEST', numberId || 'env', { sentTo: maskPhone(to), templateName, phoneNumberId: account.phoneNumberId, result: result.success ? 'sent' : 'not_sent', reason: result.error });
    if (!result.success) return res.status(400).json({ success: false, message: `La prueba no salió: ${result.error}` });
    res.json({ success: true, data: { sentTo: maskPhone(to), templateName } });
  } catch (error) { next(error); }
};

/** GET /projects?search=: projects to choose for the list (any tenant). */
export const searchProjects = async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim().slice(0, 60);
    const filter = search ? { $or: [{ name: { $regex: escapeRegex(search), $options: 'i' } }, { slug: { $regex: escapeRegex(search), $options: 'i' } }] } : {};
    const companies = await Company.find(filter).select('_id').sort({ name: 1 }).limit(30).lean();
    res.json({ success: true, data: await projectsOf(companies.map((c) => c._id)) });
  } catch (error) { next(error); }
};

/** PUT /server-projects { companyIds }: projects that send with the sender number (outside production only). */
export const setServerProjects = async (req, res, next) => {
  try {
    if (!serverProjectsEnabled()) {
      return next(new AppError('En producción los proyectos envían solo con su propio número: esta lista no aplica aquí.', 403));
    }
    const ids = [...new Set((Array.isArray(req.body?.companyIds) ? req.body.companyIds : []).map(String))];
    if (ids.some((id) => !validId(id))) return next(new AppError('Hay un proyecto que no es válido.', 400));
    const found = await Company.countDocuments({ _id: { $in: ids } });
    if (found !== ids.length) return next(new AppError('Hay un proyecto que no existe.', 400));
    const before = await loadSetting();
    await PlatformSetting.updateOne({ key: SETTING_KEY }, { $set: { serverProjectIds: ids } });
    await changed();
    await audit(req, 'SERVER_PROJECTS', null, { from: (before.serverProjectIds || []).map(String), to: ids });
    res.json({ success: true, data: { projects: await projectsOf(ids) } });
  } catch (error) { next(error); }
};

/** GET /history: every change of this section, newest first. */
export const getHistory = async (req, res, next) => {
  try {
    const rows = await AuditLog.find({ module: MODULE }).sort({ createdAt: -1 }).limit(100)
      .select('action userFullName userEmail role details targetId createdAt').lean();
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
};
