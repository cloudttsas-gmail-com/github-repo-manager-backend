import PDFDocument from 'pdfkit';
import { RECIPIENT_NOT_ALLOWED } from '../utils/recipientAllowlist.js';
import { GRAPH_API_URL } from '../config/meta.js';
import { whatsappService } from './whatsapp.service.js';
import AppError from '../utils/AppError.js';
import { readSecret } from '../utils/secretBox.js';
import { agencyName, inProject } from '../utils/agency.js';
import { recordVersion } from './templateHistory.service.js';
import Lot from '../models/Lot.js';
import Quota from '../models/Quota.js';
import Contract from '../models/Contract.js';
import { resolvePaymentPlanPolicy, toCalendarDate, dayInMonth, compareCalendar } from './paymentPlanRules.js';
import { isNoticeEnabled, switchKeyOf } from './noticeSwitches.service.js';
import { clientExclusionsOf, isClientExcluded } from './clientNoticeExclusions.service.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import { isImportReviewPaused } from './importReview.service.js';
import { isNoticeHeld } from './importReviewChecks.service.js';
import { recordNoticeInChat } from './noticeChat.service.js';
import { errorForLog } from '../utils/logPrivacy.js';

/**
 * WhatsApp notices of each company to its buyers.
 * Every company sends from its own number and its own WhatsApp Business account (WABA),
 * with templates that live in that account. Without a connected number nothing goes out by
 * WhatsApp (the email of each notice still does). Texts approved by Sebastián on 11 Nov 2026
 * (planes/2026-11-11-plantillas-meta-textos.md); tone (tú), inmobiliaria/project data and
 * statement title reviewed with Mario on 24-26 Nov 2026 (planes/2026-11-24-feedback-mario.md).
 */

const LANGUAGE = 'es';
const FOOTER_MAX = 60;

/**
 * The account a company sends from: only its own connection. Without one it has none (null), in
 * every environment: a project never sends with Operix's number.
 */
export const companyWhatsAppAccount = (company) => {
  const integrations = company?.integrations || {};
  if (integrations.whatsappConnectedAt && integrations.whatsappAccessToken && integrations.whatsappPhoneId) {
    return {
      // Decrypted only when something is sent: most callers just ask whether there is a number
      get accessToken() { return readSecret(integrations.whatsappAccessToken); },
      phoneNumberId: integrations.whatsappPhoneId,
      wabaId: integrations.whatsappWabaId,
      own: true,
    };
  }
  return null;
};

const frontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3002').replace(/\/$/, '');
const apiUrl = () => (process.env.API_URL || '').replace(/\/$/, '');
const publicApiBase = () => `${apiUrl()}/api/public/`;
const publicPageBase = () => `${frontendUrl()}/p/`;

const body = (text, example) => ({ type: 'BODY', text, example: { body_text: [example] } });
const footer = (agency) => ({ type: 'FOOTER', text: String(agency || 'Operix').slice(0, FOOTER_MAX) });
const documentHeader = (handle) => ({ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: [handle] } });
const urlButton = (text, base, exampleSuffix) => ({ type: 'URL', text, url: `${base}{{1}}`, example: [`${base}${exampleSuffix}`] });

/** +57… for the call button; Colombian mobiles (10 digits) and landlines (60X + 7 digits) get the country code. */
export const internationalPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^57\d{10}$/.test(digits)) return `+${digits}`;
  if (/^3\d{9}$/.test(digits) || /^60\d{8}$/.test(digits)) return `+57${digits}`;
  return null;
};

const EXAMPLE = {
  client: 'Laura Gómez',
  agency: 'Inmobiliaria Horizonte',
  project: 'Marbella',
  property: 'el lote 12 de la manzana B',
  // What the notices say: the property and the project it is in
  propertyInProject: 'el lote 12 de la manzana B en el proyecto Marbella',
  money: '$1.250.000',
  date: '15/03/2027',
};

/**
 * Templates Operix creates in each company's account. `documentHeader` ones carry a PDF.
 * Variables are positional; the send side (NOTICES) fills them in the same order.
 */
export const DEFAULT_TEMPLATES = {
  operix_codigo: {
    category: 'AUTHENTICATION',
    components: () => [
      { type: 'BODY', add_security_recommendation: true },
      { type: 'FOOTER', code_expiration_minutes: 15 },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copiar código' }] },
    ],
  },
  operix_bienvenida: {
    category: 'UTILITY',
    // Meta took three welcomes for marketing (INCORRECT_CATEGORY): one with header and thanks, Mario's
    // «te damos la bienvenida al comienzo de tus sueños» (24 Nov) and one listing what this chat will send
    // (rejected 9 Dec). It is now a plain purchase confirmation: no promises of future messages.
    components: ({ agency }) => [
      body(
        'Hola {{1}}, {{2}} confirma el registro de tu compra de {{3}}.\n\nPara ver tus cuotas, pagos y saldo, toca el botón e ingresa tu número de documento.',
        [EXAMPLE.client, EXAMPLE.agency, EXAMPLE.propertyInProject],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Consultar mi estado de cuenta', publicPageBase(), 'inmobiliaria-horizonte/statement')] },
    ],
  },
  operix_validar_datos: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, en {{2}} queremos que te lleguen a tiempo los recibos y avisos sobre {{3}}. ¿Nos ayudas a confirmar tus datos de contacto?\n\nSolo toma un minuto.',
        [EXAMPLE.client, EXAMPLE.agency, EXAMPLE.propertyInProject],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Confirmar mis datos', publicPageBase(), 'inmobiliaria-horizonte/validate-client?token=ejemplo')] },
    ],
  },
  operix_plan_pagos: {
    category: 'UTILITY',
    documentHeader: true,
    components: ({ agency, handle }) => [
      documentHeader(handle),
      body(
        'Hola {{1}}, te compartimos el plan de pagos para {{2}} con {{3}}: {{4}} cuotas, la primera el {{5}}.\n\nGuarda este documento para tener a mano las fechas y los valores. Si algo no te queda claro, escríbenos por este chat.',
        [EXAMPLE.client, EXAMPLE.propertyInProject, EXAMPLE.agency, '24', EXAMPLE.date],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Ver mi estado de cuenta', publicApiBase(), 'statement/ejemplo')] },
    ],
  },
  operix_plan_actualizado: {
    category: 'UTILITY',
    documentHeader: true,
    components: ({ agency, handle }) => [
      documentHeader(handle),
      body(
        'Hola {{1}}, en {{2}} actualizamos el plan de pagos para {{3}}. Motivo: {{4}}.\n\nDesde la cuota {{5}} aplican las fechas y los valores del documento adjunto. Si tienes preguntas, con gusto te ayudamos por este chat.',
        [EXAMPLE.client, EXAMPLE.agency, EXAMPLE.propertyInProject, 'cambio del día de pago', '3'],
      ),
      footer(agency),
    ],
  },
  operix_cuota_por_vencer: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, esperamos que estés muy bien. Te recordamos que la cuota {{2}} para {{3}}, por {{4}}, vence el {{5}}.\n\nSi ya pagaste, no te preocupes: recibirás tu recibo cuando {{6}} confirme el pago.',
        [EXAMPLE.client, '5', EXAMPLE.propertyInProject, EXAMPLE.money, EXAMPLE.date, EXAMPLE.agency],
      ),
      footer(agency),
      {
        type: 'BUTTONS',
        buttons: [
          urlButton('Pagar o reportar un pago', publicPageBase(), 'inmobiliaria-horizonte/payments'),
          { type: 'QUICK_REPLY', text: 'Ya pagué' },
        ],
      },
    ],
  },
  // Same reminder when the quota falls due on a Sunday or a holiday: asks to pay by the last business
  // day before, as finance companies do (planes/2026-12-11-aviso-pago-anticipado.md)
  operix_cuota_por_vencer_festivo: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, esperamos que estés muy bien. Te recordamos que la cuota {{2}} para {{3}}, por {{4}}, vence el {{5}}, que es {{6}}. Como ese día no es hábil, te recomendamos pagar a más tardar el {{7}} para que tu pago quede a tiempo.\n\nSi ya pagaste, no te preocupes: recibirás tu recibo cuando {{8}} confirme el pago.',
        [EXAMPLE.client, '5', EXAMPLE.propertyInProject, EXAMPLE.money, '21/03/2027', 'domingo', 'sábado 20/03/2027', EXAMPLE.agency],
      ),
      footer(agency),
      {
        type: 'BUTTONS',
        buttons: [
          urlButton('Pagar o reportar un pago', publicPageBase(), 'inmobiliaria-horizonte/payments'),
          { type: 'QUICK_REPLY', text: 'Ya pagué' },
        ],
      },
    ],
  },
  operix_cuota_vencida: {
    category: 'UTILITY',
    components: ({ agency, companyPhone }) => [
      body(
        'Hola {{1}}, queremos ayudarte a ponerte al día. La cuota {{2}} para {{3}} venció el {{4}} y tiene un saldo pendiente de {{5}}.\n\nSi ya pagaste, cuéntanos para registrarlo. Si necesitas un acuerdo, en {{6}} con gusto te escuchamos por este mismo chat.',
        [EXAMPLE.client, '5', EXAMPLE.propertyInProject, EXAMPLE.date, EXAMPLE.money, EXAMPLE.agency],
      ),
      footer(agency),
      {
        type: 'BUTTONS',
        buttons: [
          urlButton('Pagar o reportar un pago', publicPageBase(), 'inmobiliaria-horizonte/payments'),
          // The call button needs a fixed number: only when the project has one
          ...(internationalPhone(companyPhone) ? [{ type: 'PHONE_NUMBER', text: 'Llamar a cartera', phone_number: internationalPhone(companyPhone) }] : []),
        ],
      },
    ],
  },
  operix_pago_recibido: {
    category: 'UTILITY',
    documentHeader: true,
    components: ({ agency, handle }) => [
      documentHeader(handle),
      body(
        'Hola {{1}}, ¡gracias por tu pago! En {{2}} confirmamos {{3}} del {{4}} para {{5}}.\n\nAdjuntamos el recibo n.º {{6}} para que lo guardes.',
        [EXAMPLE.client, EXAMPLE.agency, EXAMPLE.money, EXAMPLE.date, EXAMPLE.propertyInProject, '1024'],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Ver mi estado de cuenta', publicApiBase(), 'statement/ejemplo')] },
    ],
  },
  operix_pago_rechazado: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, en {{2}} revisamos el pago de {{3}} que reportaste el {{4}} y todavía no pudimos aprobarlo. Motivo: {{5}}.\n\nPuedes reportarlo de nuevo con el comprobante correcto. Si necesitas ayuda, escríbenos por este chat.',
        [EXAMPLE.client, EXAMPLE.agency, EXAMPLE.money, EXAMPLE.date, 'el comprobante no es legible'],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Reportar el pago de nuevo', publicPageBase(), 'inmobiliaria-horizonte/payments')] },
    ],
  },
  // To the team (sellers and accountants), not to buyers: Meta only takes free text inside the 24-hour window
  operix_aviso_comision: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, hay una novedad en las comisiones con {{2}}: {{3}}.\n\nRevisa el detalle en Operix, en Comercial › Comisiones.',
        [EXAMPLE.client, EXAMPLE.agency, 'la cuenta de cobro n.º 12 por $1.250.000 fue aprobada'],
      ),
      footer(agency),
    ],
  },
  // To the person picked as authorizer of a change of the initial quota's deadline (team, not buyers)
  operix_cambio_plazo: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, {{2}} ({{3}}) cambió el plazo de la cuota inicial de {{4}} para {{5}} y te registró como quien autoriza el cambio.\n\nPlazo anterior: {{6}}. Plazo nuevo: {{7}}. Observación: {{8}}.\n\nSi no estás de acuerdo, revísalo en Operix.',
        ['Ana Ruiz', 'Luis Mora', 'Auxiliar de cartera', EXAMPLE.client, EXAMPLE.propertyInProject, EXAMPLE.date, '30/03/2027', 'el comprador pidió 15 días más por un retraso del banco'],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Ver el contrato', `${frontendUrl()}/admin/clients/`, 'ejemplo/contracts/ejemplo')] },
    ],
  },
  // To a team member whose profile the inmobiliaria completed (an advisor loaded without access):
  // the button opens the one-time link to create the password. No email in the body (marketing for Meta)
  operix_acceso_equipo: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, ya tienes acceso a Operix para el proyecto {{2}} de {{3}}.\n\nToca el botón para crear tu contraseña. El enlace sirve una sola vez y vence en 7 días.',
        ['Andrés Pérez', EXAMPLE.project, EXAMPLE.agency],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Crear mi contraseña', `${frontendUrl()}/admin/create-password/`, 'ejemplo')] },
    ],
  },
  // To the team picked in Configuración › Alarma de requerimiento, never to the buyer
  operix_alerta_requerimiento: {
    category: 'UTILITY',
    components: ({ agency }) => [
      body(
        'Hola {{1}}, el contrato de {{2}} ({{3}}) tiene {{4}} y pasa a requerimiento.\n\nRevísalo en Operix.',
        ['Ana Ruiz', EXAMPLE.client, EXAMPLE.propertyInProject, '3 cuotas vencidas'],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Ver el contrato', `${frontendUrl()}/admin/clients/`, 'ejemplo/contracts/ejemplo')] },
    ],
  },
  operix_estado_cuenta: {
    category: 'UTILITY',
    documentHeader: true,
    components: ({ agency, handle }) => [
      documentHeader(handle),
      body(
        'Hola {{1}}, te compartimos tu estado de cuenta para {{2}} con {{3}} al {{4}}: has pagado {{5}} y tu saldo es {{6}}.\n\nTu próxima cuota vence el {{7}}. En el documento adjunto encuentras el detalle de cada cuota y de cada pago.',
        [EXAMPLE.client, EXAMPLE.propertyInProject, EXAMPLE.agency, EXAMPLE.date, '$9.000.000', '$21.000.000', EXAMPLE.date],
      ),
      footer(agency),
      { type: 'BUTTONS', buttons: [urlButton('Ver detalle', publicApiBase(), 'statement/ejemplo')] },
    ],
  },
};

/** A one-page sample PDF: Meta asks for an example document to review templates with a document header. */
/**
 * Who gets each notice and what sends it, as the panel explains it under each template.
 * Keep it in step with the send side (sendCompanyNotice callers and automaticNotices.service.js).
 */
export const TEMPLATE_TRIGGERS = {
  operix_codigo: {
    to: 'Comprador',
    when: 'Cuando pide un código por WhatsApp para entrar al portal, reportar un pago o ver su estado de cuenta en la página pública. Sale al instante; el código vence en 15 minutos y se permiten 3 cada 10 minutos.',
  },
  operix_bienvenida: {
    to: 'Comprador',
    when: 'Al registrar a un comprador con celular: al crearlo en Clientes o al vender un inmueble a alguien nuevo. Sale al instante, sin contraseña.',
  },
  operix_validar_datos: {
    to: 'Comprador',
    when: 'Cuando el equipo toca «Reenviar bienvenida» en la ficha del cliente: le pide confirmar sus datos de contacto con un enlace.',
  },
  operix_plan_pagos: {
    to: 'Comprador',
    when: 'Al vender un inmueble con plan de pagos y con «Reenviar plan». Lleva el PDF del plan y espera al horario de contacto del proyecto (Ley 2300).',
  },
  operix_plan_actualizado: {
    to: 'Comprador',
    when: 'Cuando cambia un plan ya enviado: se completó la cuota inicial (ventas con las reglas nuevas), o se registró una ampliación, un otrosí o un cambio legal. Lleva el motivo y el PDF, y espera al horario de contacto.',
  },
  operix_cuota_por_vencer: {
    to: 'Comprador',
    when: 'Solo si el proyecto activó los recordatorios automáticos: unos días antes del vencimiento (1, 2, 3, 5 o 7; 3 por defecto). Uno por contrato, dentro del horario de contacto y del límite de un mensaje por semana.',
  },
  operix_cuota_por_vencer_festivo: {
    to: 'Comprador',
    when: 'En lugar del recordatorio «por vencer» cuando la cuota vence en domingo o festivo: le pide al comprador pagar a más tardar el último día hábil anterior. El sábado cuenta, salvo que el proyecto diga en Configuración › Plan de pagos que no es día de pago: entonces también se avisa la cuota que vence en sábado y se pide pagar el viernes. Los días de anticipación se cuentan desde ese día. Mientras Meta no la apruebe, sale el recordatorio de siempre.',
  },
  operix_cuota_vencida: {
    to: 'Comprador',
    when: 'Solo si el proyecto activó los recordatorios automáticos: a los 1, 8, 15 y 30 días de mora de la cuota más vieja (un paso atrasado más de 7 días se salta). Dentro del horario de contacto y del límite semanal.',
  },
  operix_pago_recibido: {
    to: 'Comprador',
    when: 'Al aprobar un pago que reportó, al registrar un pago manual o con «Reenviar recibo». Lleva el recibo en PDF (uno solo si el pago cubre varias cuotas) y sale al instante.',
  },
  operix_pago_rechazado: {
    to: 'Comprador',
    when: 'Cuando el equipo rechaza un pago que el comprador reportó, con el motivo. Espera al horario de contacto.',
  },
  operix_aviso_comision: {
    to: 'Equipo: asesor y contabilidad',
    when: 'Novedades de comisiones. Al asesor: comisión disponible, cuenta de cobro radicada, aprobada o pagada. A contabilidad: un asesor radicó una cuenta de cobro. Sale al instante.',
  },
  operix_cambio_plazo: {
    to: 'Equipo: quien autoriza',
    when: 'Cuando alguien cambia el plazo de la cuota inicial de un contrato y elige a esta persona como quien autoriza el cambio.',
  },
  operix_acceso_equipo: {
    to: 'Equipo: asesor sin acceso',
    when: 'Cuando la inmobiliaria completa el perfil de un asesor que no tenía acceso (le agrega correo y WhatsApp) y con «Reenviar acceso» en Equipo. Lleva el enlace para crear la contraseña (vence en 7 días). El correo sale aparte.',
  },
  operix_alerta_requerimiento: {
    to: 'Equipo: los roles o personas elegidos en la alarma',
    when: 'Cuando un contrato cumple la regla de la alarma de requerimiento del proyecto (3 cuotas vencidas por defecto) y pasa a «Para requerimiento». Una sola vez por contrato hasta que se ponga al día. Nunca al comprador.',
  },
  operix_estado_cuenta: {
    to: 'Comprador',
    when: 'Cuando el equipo envía el estado de cuenta por WhatsApp desde Clientes (solo en horario de contacto). Lleva el PDF.',
  },
};

const samplePdf = () => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
  doc.fontSize(18).text('Documento de ejemplo', { align: 'center' });
  doc.moveDown().fontSize(12).text('Ejemplo de recibo, plan de pagos o estado de cuenta que la inmobiliaria envía a su comprador.');
  doc.end();
});

/**
 * Uploads a file with Meta's Resumable Upload API and returns its handle, the sample a
 * template with a media header is reviewed with.
 */
const uploadToMeta = async (accessToken, file, fileType, fileName) => {
  const appId = process.env.META_APP_ID;
  if (!appId) throw new Error('META_APP_ID es requerido para crear plantillas con imagen, video o documento');
  const sessionRes = await fetch(`${GRAPH_API_URL}/${appId}/uploads?${new URLSearchParams({
    file_name: fileName, file_length: String(file.length), file_type: fileType, access_token: accessToken,
  }).toString()}`, { method: 'POST' });
  const session = await sessionRes.json();
  if (!sessionRes.ok || !session.id) throw new Error(session.error?.message || 'Meta no abrió la carga del archivo de ejemplo');
  const uploadRes = await fetch(`${GRAPH_API_URL}/${session.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${accessToken}`, file_offset: '0' },
    body: file,
  });
  const uploaded = await uploadRes.json();
  if (!uploadRes.ok || !uploaded.h) throw new Error(uploaded.error?.message || 'Meta no recibió el archivo de ejemplo');
  return uploaded.h;
};

export const uploadSampleDocument = async (accessToken) => uploadToMeta(accessToken, await samplePdf(), 'application/pdf', 'ejemplo.pdf');

/**
 * Creates in the company's account the default templates it does not have yet.
 * Returns one row per template: created, existing (with its Meta status) or the error.
 */
export const ensureDefaultTemplates = async (company, { actor, account: given } = {}) => {
  // The superadmin panel passes Operix's own account: the project notices of the demo go out with it
  const account = given || companyWhatsAppAccount(company);
  if (!account) throw new Error('El proyecto no tiene un número de WhatsApp conectado');

  const existing = await whatsappService.getTemplates(account);
  const byName = new Map(existing.filter((t) => t.language === LANGUAGE).map((t) => [t.name, t]));
  const missing = Object.keys(DEFAULT_TEMPLATES).filter((name) => !byName.has(name));

  let handle = null;
  const rejected = Object.keys(DEFAULT_TEMPLATES).filter((name) => byName.get(name)?.status === 'REJECTED');
  if ([...missing, ...rejected].some((name) => DEFAULT_TEMPLATES[name].documentHeader)) {
    handle = await uploadSampleDocument(account.accessToken);
  }

  const context = { agency: await agencyName(company), companyPhone: company.phone, handle };
  const results = [];
  for (const name of Object.keys(DEFAULT_TEMPLATES)) {
    const definition = DEFAULT_TEMPLATES[name];
    const current = byName.get(name);
    if (current?.status === 'REJECTED' && current.id) {
      // A rejected default gets the current text and goes back to review
      try {
        await whatsappService.editTemplate(account, current.id, { category: definition.category, components: definition.components(context) });
        await recordVersion(company, { ...current, category: definition.category, components: definition.components(context) }, { action: 'edited', actor }).catch(() => null);
        results.push({ name, result: 'resubmitted', status: 'PENDING' });
      } catch (error) {
        results.push({ name, result: 'error', status: 'REJECTED', error: error.message });
      }
      continue;
    }
    if (current) {
      results.push({ name, result: 'existing', status: current.status });
      continue;
    }
    try {
      const created = await whatsappService.createTemplate(account, {
        name, language: LANGUAGE, category: definition.category, components: definition.components(context),
      });
      await recordVersion(company, { id: created.id, name, language: LANGUAGE, category: definition.category, components: definition.components(context) }, { action: 'created', actor }).catch(() => null);
      results.push({ name, result: 'created', status: created.status || 'PENDING' });
    } catch (error) {
      results.push({ name, result: 'error', error: error.message });
    }
  }
  return results;
};

// ---------------------------------------------------------------- sending

const text = (value) => ({ type: 'text', text: String(value ?? '').trim() || '-' });
const bodyParams = (values) => ({ type: 'body', parameters: values.map(text) });
const urlParam = (suffix, index = 0) => ({ type: 'button', sub_type: 'url', index: String(index), parameters: [text(suffix)] });
const documentParam = (link, filename) => ({ type: 'header', parameters: [{ type: 'document', document: { link, filename } }] });

/** Part of a signed public link after /api/public/, which is what the URL button adds. */
export const publicLinkSuffix = (url) => {
  const marker = '/api/public/';
  const at = String(url || '').indexOf(marker);
  return at >= 0 ? url.slice(at + marker.length) : '';
};

/** Part of a public page link after /p/. */
export const publicPageSuffix = (url) => {
  const marker = '/p/';
  const at = String(url || '').indexOf(marker);
  return at >= 0 ? url.slice(at + marker.length) : '';
};

/** Send parameters of each notice, in the order of its template. */
const NOTICES = {
  codigo: (v) => [bodyParams([v.code]), urlParam(v.code)],
  bienvenida: (v) => [bodyParams([v.clientName, v.agency, v.property]), urlParam(`${v.slug}/statement`)],
  validar_datos: (v) => [bodyParams([v.clientName, v.agency, v.property]), urlParam(publicPageSuffix(v.validationUrl))],
  pago_recibido: (v) => [
    documentParam(v.receiptUrl, `Recibo${v.receiptNumber ? ` ${v.receiptNumber}` : ''}.pdf`),
    bodyParams([v.clientName, v.agency, v.amount, v.date, v.property, v.receiptNumber]),
    urlParam(publicLinkSuffix(v.statementUrl)),
  ],
  plan_pagos: (v) => [
    documentParam(v.statementUrl, 'Plan de pagos.pdf'),
    bodyParams([v.clientName, v.property, v.agency, v.quotaCount, v.firstDate]),
    urlParam(publicLinkSuffix(v.statementUrl)),
  ],
  plan_actualizado: (v) => [
    documentParam(v.statementUrl, 'Plan de pagos.pdf'),
    bodyParams([v.clientName, v.agency, v.property, v.reason, v.fromQuota]),
  ],
  cuota_por_vencer: (v) => [
    bodyParams([v.clientName, v.quotaNumber, v.property, v.amount, v.date, v.agency]),
    urlParam(`${v.slug}/payments`),
  ],
  cuota_por_vencer_festivo: (v) => [
    bodyParams([v.clientName, v.quotaNumber, v.property, v.amount, v.date, v.dayKind, v.payBy, v.agency]),
    urlParam(`${v.slug}/payments`),
  ],
  // The call button carries a fixed number: nothing to fill
  cuota_vencida: (v) => [
    bodyParams([v.clientName, v.quotaNumber, v.property, v.date, v.amount, v.agency]),
    urlParam(`${v.slug}/payments`),
  ],
  pago_rechazado: (v) => [
    bodyParams([v.clientName, v.agency, v.amount, v.date, v.reason]),
    urlParam(`${v.slug}/payments`),
  ],
  aviso_comision: (v) => [bodyParams([v.name, v.agency, v.detail])],
  cambio_plazo: (v) => [
    bodyParams([v.name, v.recordedByName, v.recordedByRole, v.clientName, v.property, v.from, v.to, v.reason]),
    urlParam(`${v.clientId}/contracts/${v.contractId}`),
  ],
  acceso_equipo: (v) => [bodyParams([v.name, v.project, v.agency]), urlParam(v.token)],
  alerta_requerimiento: (v) => [bodyParams([v.name, v.clientName, v.property, v.overdue]), urlParam(v.path)],
  estado_cuenta: (v) => [
    documentParam(v.statementUrl, `${v.title || 'Estado de cuenta'}.pdf`),
    bodyParams([v.clientName, v.property, v.agency, v.date, v.paid, v.balance, v.nextDue]),
    urlParam(publicLinkSuffix(v.statementUrl)),
  ],
};

/**
 * Sends a notice to a buyer from the company's own number with its approved template.
 * Fills in the inmobiliaria that signs it and the project the property is in.
 * Same result shape as sendWhatsApp: { success, provider, error } and never throws.
 */
/** The template and the send parameters of a notice of a project, signed by its inmobiliaria. */
export const noticeMessage = async (company, notice, values = {}) => {
  const agency = await agencyName(company);
  const property = [values.property, values.property && inProject(company, agency)].filter(Boolean).join(' ');
  return { templateName: `operix_${notice}`, components: NOTICES[notice]({ ...values, agency, property }) };
};

/** The texts of the body parameters of a notice, in order: what fills {{1}}, {{2}}… */
export const noticeBodyParams = (components = []) => (components.find((c) => c.type === 'body')?.parameters || []).map((p) => p.text);

/**
 * Keeps a notice the project turned off, so the team can send it by hand later (Plantillas WA ›
 * Enviar manualmente). Never throws: a notice that cannot be kept is only logged.
 */
const holdNotice = async ({ company, to, notice, values, clientId }) => {
  try {
    await ScheduledNotice.create({
      tenantId: company.tenantId,
      companyId: company._id,
      ...(clientId ? { clientId } : {}),
      notice,
      key: `held:${notice}:${company._id}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      status: 'held',
      immediate: true,
      phone: to,
      values,
    });
  } catch (error) {
    console.error(`[WHATSAPP NOTICE] ${notice} could not be held:`, errorForLog(error));
  }
};

/**
 * Sends a notice to a buyer from the company's own number with its approved template.
 * Fills in the inmobiliaria that signs it and the project the property is in.
 * A notice the project turned off is not sent: it is held for a manual send (`force` sends it anyway,
 * which is what the manual send does).
 * `manual` marks a send a person started right away (statement from the panel, team access, resent welcome):
 * it is never stopped by the import review pause, but the project switches apply as they always did.
 * `contractId` (or `clientId`, when the notice is not about one contract) also stops it while the imported
 * data of that contract is wrong (importReviewChecks.service.js), as the pause does.
 * `clientId` applies the buyer's exclusions; `chatClientId` only says whose chat keeps the notice.
 * Same result shape as sendWhatsApp: { success, provider, error } and never throws.
 */
export const sendCompanyNotice = async ({
  company, to, notice, values, force = false, manual = false, clientId = null, chatClientId = clientId, contractId = null,
}) => {
  if (process.env.ENABLE_NOTIFICATIONS !== 'true') {
    console.log(`[WHATSAPP DISABLED] Would have sent the ${notice} notice of ${company?.name || 'a company'}`);
    return { success: true, provider: 'disabled' };
  }
  if (!force) {
    // Paused while imported data is reviewed: never held (nothing to send by hand later); the access code and what a person sends go out
    if (!manual && notice !== 'codigo' && await isImportReviewPaused(company)) {
      return {
        success: false,
        provider: 'paused',
        skipped: true,
        paused: true,
        error: 'Los mensajes automáticos de este proyecto están en pausa mientras se revisan los datos importados',
      };
    }
    if (!manual && notice !== 'codigo' && await isNoticeHeld(company?._id, { contractId, clientId })) {
      return {
        success: false,
        provider: 'paused',
        skipped: true,
        paused: true,
        error: 'Este contrato tiene datos importados por corregir: no recibe mensajes automáticos hasta corregirlos',
      };
    }
    const switchedOff = !isNoticeEnabled(company, switchKeyOf(notice));
    const client = clientId ? { noticeExclusions: await clientExclusionsOf(clientId) } : null;
    const excluded = isClientExcluded(client, notice, 'auto');
    if (switchedOff || excluded) {
      // Kept for a manual send unless the team also left this buyer out of the manual ones
      const held = !isClientExcluded(client, notice, 'manual') && Boolean(company?._id && to);
      console.log(`[WHATSAPP NOTICE] ${notice} not sent on its own (${excluded ? 'buyer excluded' : 'turned off'}): ${held ? 'held for a manual send' : 'dropped'}`);
      if (held) await holdNotice({ company, to, notice, values, clientId });
      return {
        success: false,
        provider: 'off',
        skipped: true,
        held,
        clientExcluded: excluded,
        error: excluded
          ? 'Este comprador está excluido del envío automático de este aviso de WhatsApp'
          : 'Este proyecto tiene apagado el envío automático de este aviso de WhatsApp',
      };
    }
  }
  const account = companyWhatsAppAccount(company);
  if (!account) {
    return { success: false, provider: 'none', error: 'El proyecto no tiene un número de WhatsApp conectado' };
  }
  let requested = false;
  try {
    const { templateName, components } = await noticeMessage(company, notice, values);
    requested = true;
    const data = await whatsappService.sendTemplateMessage(account, to, templateName, LANGUAGE, components);
    await recordNoticeInChat({
      company, to, notice, templateName, language: LANGUAGE, components, clientId: chatClientId, waMessageId: data?.messages?.[0]?.id,
    });
    return { success: true, provider: 'meta', data };
  } catch (error) {
    console.error(`[WHATSAPP NOTICE] ${notice} was not sent:`, errorForLog(error));
    // Only an answer of Meta (error.status) or a number refused before calling it says for sure that
    // nothing went out; a timeout or a dropped connection may come after Meta took the message
    const uncertain = requested && !error.status && error.code !== RECIPIENT_NOT_ALLOWED;
    return {
      success: false, provider: 'meta', error: error.message, ...(error.code ? { code: error.code } : {}), ...(uncertain ? { uncertain: true } : {}),
    };
  }
};

// ---------------------------------------------------------------- formatting

export const money = (value) => `$${Number(value || 0).toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;

export const shortDate = (date) => (date
  ? new Date(date).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' })
  : '-');

/** «sábado 19/12/2026» for a Bogotá day (YYYY-MM-DD). */
export const weekdayDate = (ymd) => {
  const date = new Date(`${ymd}T12:00:00-05:00`);
  const weekday = date.toLocaleDateString('es-CO', { timeZone: 'America/Bogota', weekday: 'long' });
  return `${weekday} ${shortDate(date)}`;
};

const PROPERTY_NOUNS = { lotes: 'el lote', casas: 'la casa', apartamentos: 'el apartamento', locales: 'el local' };

/** What follows «la cuota» in a notice: «5», «inicial 2» or «de separación» (initial and ordinary quotas share numbers). */
export const quotaNumberText = (quota) => {
  if (!quota) return '-';
  if (quota.type === 'inicial') return Number(quota.number) === 0 ? 'de separación' : `inicial ${quota.number}`;
  return String(quota.number ?? '-');
};

/** «el lote 12 de la manzana B», or «tu inmueble» when the lot is unknown. */
export const propertyName = (lot, propertyType) => {
  if (!lot?.lotNumber) return 'tu inmueble';
  const noun = PROPERTY_NOUNS[lot.propertyType || propertyType] || 'el inmueble';
  return `${noun} ${lot.lotNumber}${lot.manzana ? ` de la manzana ${lot.manzana}` : ''}`;
};

// ---------------------------------------------------------------- company templates

/**
 * Data a company's own template can carry. The template keeps them as named variables
 * ({{nombre_comprador}}), so the name Meta stores already says which data fills it and
 * Operix keeps no separate mapping. Each one has the sample Meta asks for at review.
 */
export const TEMPLATE_FIELDS = [
  { key: 'nombre_comprador', label: 'Nombre del comprador', group: 'Comprador', example: () => EXAMPLE.client },
  { key: 'inmueble', label: 'Inmueble', group: 'Comprador', example: (company, p) => p.property || EXAMPLE.property },
  { key: 'valor_cuota', label: 'Valor de la cuota', group: 'Cuota', example: (company, p) => p.quota || EXAMPLE.money },
  { key: 'fecha_vencimiento', label: 'Fecha de vencimiento', group: 'Cuota', example: (company, p) => p.dueDate || EXAMPLE.date },
  { key: 'numero_cuota', label: 'Número de cuota', group: 'Cuota', example: () => '3' },
  { key: 'dias_mora', label: 'Días de mora', group: 'Cuota', example: () => '15' },
  { key: 'saldo_pendiente', label: 'Saldo pendiente', group: 'Contrato', example: (company, p) => p.balance || '$24.750.000' },
  { key: 'valor_ultimo_pago', label: 'Valor del último pago', group: 'Contrato', example: (company, p) => p.quota || '$2.250.000' },
  { key: 'nombre_inmobiliaria', label: 'Nombre de la inmobiliaria', group: 'Inmobiliaria', example: (company, p) => p.agency || EXAMPLE.agency },
  { key: 'nombre_proyecto', label: 'Nombre del proyecto', group: 'Proyecto', example: (company) => company?.name || EXAMPLE.project },
  { key: 'telefono_proyecto', label: 'Teléfono del proyecto', group: 'Proyecto', example: (company) => company?.phone || '601 555 1234' },
];

const FIELD_KEYS = new Set(TEMPLATE_FIELDS.map((f) => f.key));
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const hasVariable = (text) => /\{\{[^{}]*\}\}/.test(text);
const CUSTOM_CATEGORIES = ['UTILITY', 'MARKETING'];
const BODY_MAX = 1024;
const HEADER_MAX = 60;

/** PDFs Operix makes for each buyer, which a document header can attach when sent. */
export const DOCUMENT_SOURCES = [
  { key: 'estado_cuenta', label: 'Estado de cuenta del comprador', fileName: 'Estado de cuenta.pdf' },
  { key: 'plan_pagos', label: 'Plan de pagos del comprador', fileName: 'Plan de pagos.pdf' },
  { key: 'recibo', label: 'Recibo del último pago', fileName: 'Recibo.pdf' },
];
const MEDIA_FORMATS = ['IMAGE', 'VIDEO', 'DOCUMENT'];
const IMAGE_MAX = 5 * 1024 * 1024;

/**
 * The sample of a media header, uploaded to Meta for the review. A file the company
 * uploads also goes to storage, because it is what the template will attach; for a PDF
 * Operix makes per buyer, Meta gets a sample page.
 * Returns { format, source, handle, fileUrl?, fileName }.
 */
export const prepareHeaderSample = async (company, { format, source, file }, { saveFile }) => {
  const account = companyWhatsAppAccount(company);
  if (!account) fail('El proyecto no tiene un número de WhatsApp conectado.');
  if (!MEDIA_FORMATS.includes(format)) fail('El encabezado debe ser una imagen, un video o un documento.');
  if (format === 'DOCUMENT' && source && source !== 'file') {
    const doc = DOCUMENT_SOURCES.find((d) => d.key === source);
    if (!doc) fail('Ese documento no lo genera Operix.');
    return { format, source, handle: await uploadSampleDocument(account.accessToken), fileName: doc.fileName };
  }
  if (!file) fail('Adjunta el archivo del encabezado.');
  const kind = { 'image/jpeg': 'IMAGE', 'image/png': 'IMAGE', 'video/mp4': 'VIDEO', 'application/pdf': 'DOCUMENT' }[file.mimetype];
  if (kind !== format) fail('El archivo no corresponde al tipo de encabezado elegido.');
  if (format === 'IMAGE' && file.size > IMAGE_MAX) fail('Meta acepta imágenes de hasta 5 MB.');
  const handle = await uploadToMeta(account.accessToken, file.buffer, file.mimetype, file.originalname || 'archivo');
  const fileUrl = await saveFile(file);
  return { format, source: 'file', handle, fileUrl, fileName: file.originalname };
};

const median = (values) => {
  const sorted = values.filter((v) => Number(v) > 0).map(Number).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
const roundMoney = (value) => money(Math.round(value / 1000) * 1000);

/**
 * Samples that look like this project without exposing any buyer: one of its properties
 * (inventory, not personal data), a typical quota and balance of its contracts, and the
 * next payment day its policy allows. The buyer's name stays made up.
 */
export const projectSamples = async (company) => {
  if (!company?._id) return {};
  const scope = { companyId: company._id, tenantId: company.tenantId };
  const [lot, quotas, contracts, agency] = await Promise.all([
    Lot.findOne({ ...scope, isDeleted: { $ne: true } }).sort({ createdAt: 1 }).select('lotNumber manzana propertyType').lean(),
    Quota.find({ ...scope, type: 'normal' }).sort({ createdAt: -1 }).limit(200).select('value').lean(),
    Contract.find(scope).sort({ createdAt: -1 }).limit(100).select('totalValue').lean(),
    agencyName(company),
  ]);
  const quota = median(quotas.map((q) => q.value));
  const contractValue = median(contracts.map((c) => c.totalValue));

  // The next day the project's policy allows, after today (Bogotá)
  const today = toCalendarDate(new Date());
  const { allowedPaymentDays } = resolvePaymentPlanPolicy(company.paymentPlanPolicy);
  const due = [0, 1, 2].flatMap((ahead) => allowedPaymentDays.map((day) => dayInMonth(today.y, today.m + ahead, day)))
    .find((cal) => compareCalendar(cal, today) > 0);

  return {
    agency,
    property: lot ? propertyName(lot, company.propertyType) : null,
    quota: quota ? roundMoney(quota) : null,
    balance: contractValue ? roundMoney(contractValue * 0.6) : null,
    dueDate: due ? `${String(due.d).padStart(2, '0')}/${String(due.m + 1).padStart(2, '0')}/${due.y}` : null,
  };
};

/** The fields with this company's samples: its name and phone, and `projectSamples` when given. */
export const templateFieldsFor = (company, samples = {}) => TEMPLATE_FIELDS.map(({ key, label, group, example }) => ({
  key, label, group, example: example(company, samples),
}));

const fail = (message) => { throw new AppError(message, 400); };

/**
 * Meta's create-template payload for a company template, checked against the rules Meta
 * rejects at review: only Operix data as variables, none at the start or end of the text,
 * a sample for each one, and no variables in the header or footer.
 */
export const buildCompanyTemplate = (company, input = {}, fields = templateFieldsFor(company)) => {
  const name = String(input.name || '').trim();
  const bodyText = String(input.body || '').trim();
  const headerText = String(input.header || '').trim();
  const footerText = String(input.footer || '').trim();
  const category = CUSTOM_CATEGORIES.includes(input.category) ? input.category : 'UTILITY';
  const language = /^[a-z]{2}(_[A-Z]{2})?$/.test(input.language || '') ? input.language : LANGUAGE;

  if (!/^[a-z0-9_]{1,512}$/.test(name)) fail('El nombre solo puede tener minúsculas, números y guiones bajos.');
  if (name.startsWith('operix_')) fail('Los nombres que empiezan por «operix_» son de los avisos automáticos.');
  if (!bodyText) fail('Escribe el cuerpo del mensaje.');
  if (bodyText.length > BODY_MAX) fail(`El cuerpo admite hasta ${BODY_MAX} caracteres.`);
  if (headerText.length > HEADER_MAX) fail(`El encabezado admite hasta ${HEADER_MAX} caracteres.`);
  if (footerText.length > FOOTER_MAX) fail(`El pie de página admite hasta ${FOOTER_MAX} caracteres.`);
  if (hasVariable(headerText) || hasVariable(footerText)) fail('El encabezado y el pie de página no admiten datos variables.');
  const headerFormat = MEDIA_FORMATS.includes(input.headerFormat) ? input.headerFormat : null;
  const headerHandle = String(input.headerHandle || '').trim();
  if (headerFormat && !headerHandle) fail('Falta el archivo de ejemplo del encabezado.');

  const used = [...bodyText.matchAll(VARIABLE)].map((m) => m[1]);
  const unknown = used.find((key) => !FIELD_KEYS.has(key));
  if (unknown !== undefined) fail(`{{${unknown}}} no es un dato de Operix. Usa los botones de «Insertar dato».`);
  if (/^\{\{/.test(bodyText)) fail('Meta no acepta un mensaje que empiece con un dato variable.');
  if (/\}\}$/.test(bodyText.replace(/[.!?¡¿\s]+$/, ''))) fail('Meta no acepta un mensaje que termine con un dato variable.');

  const examples = input.examples || {};
  const keys = [...new Set(used)];
  const body = { type: 'BODY', text: bodyText };
  if (keys.length) {
    body.example = {
      body_text_named_params: keys.map((key) => ({
        param_name: key,
        example: String(examples[key] || '').trim() || fields.find((f) => f.key === key).example,
      })),
    };
  }

  const components = [];
  if (headerFormat) components.push({ type: 'HEADER', format: headerFormat, example: { header_handle: [headerHandle] } });
  else if (headerText) components.push({ type: 'HEADER', format: 'TEXT', text: headerText });
  components.push(body);
  if (footerText) components.push({ type: 'FOOTER', text: footerText });

  return { name, category, language, ...(keys.length ? { parameter_format: 'NAMED' } : {}), components };
};

// Meta only edits templates in these states; one in review waits for its answer
export const EDITABLE_STATUSES = ['APPROVED', 'REJECTED', 'PAUSED'];

/**
 * Meta's edit payload for a template of the project's account. Name and language never change,
 * nor the category of an approved one. The notices Operix sends (`operix_*`) only change their
 * text: the send side fills their data by position, so the same data must stay.
 */
export const buildTemplateEdit = async (company, current, input = {}, fields = templateFieldsFor(company)) => {
  if (!EDITABLE_STATUSES.includes(current.status)) fail('Meta está revisando esta plantilla o la desactivó: todavía no se puede editar.');
  if (current.category === 'AUTHENTICATION') fail('Las plantillas de código tienen un texto fijo de Meta y no se editan.');

  if (current.name.startsWith('operix_')) {
    const definition = DEFAULT_TEMPLATES[current.name];
    if (!definition || current.language !== LANGUAGE) fail('Esta plantilla no es de los avisos de Operix.');
    const text = String(input.body || '').trim();
    if (!text) fail('Escribe el cuerpo del mensaje.');
    if (text.length > BODY_MAX) fail(`El cuerpo admite hasta ${BODY_MAX} caracteres.`);
    if (/^\{\{/.test(text)) fail('Meta no acepta un mensaje que empiece con un dato variable.');
    if (/\}\}$/.test(text.replace(/[.!?¡¿\s]+$/, ''))) fail('Meta no acepta un mensaje que termine con un dato variable.');
    const agency = await agencyName(company);
    const expected = templateVariables(definition.components({ agency, companyPhone: company.phone, handle: 'x' }).find((c) => c.type === 'BODY').text);
    const found = templateVariables(text);
    if (found.join() !== expected.join()) fail(`El mensaje debe conservar, una vez cada uno, los datos ${expected.map((n) => `{{${n}}}`).join(', ')}.`);
    const handle = definition.documentHeader ? await uploadSampleDocument(companyWhatsAppAccount(company).accessToken) : null;
    const components = definition.components({ agency, companyPhone: company.phone, handle })
      .map((c) => (c.type === 'BODY' ? { ...c, text } : c));
    return { components };
  }

  // A carousel, a location or anything the form does not show would be lost
  if ((current.components || []).some((c) => !['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(c.type) || c.format === 'LOCATION')) {
    fail('Esta plantilla tiene partes que Operix no edita. Edítala en el administrador de WhatsApp de Meta.');
  }
  const template = buildCompanyTemplate(company, { ...input, name: current.name, language: current.language }, fields);
  // Buttons are not in the form: the ones it has stay
  const buttons = (current.components || []).filter((c) => c.type === 'BUTTONS');
  return {
    ...(current.status === 'APPROVED' ? {} : { category: template.category }),
    ...(template.parameter_format ? { parameter_format: template.parameter_format } : {}),
    components: [...template.components, ...buttons],
  };
};

// Every {{n}} of a text, in numeric order and with repeats
const templateVariables = (text) => [...text.matchAll(VARIABLE)].map((m) => m[1]).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));

/** A fresh sample of a version's media header: Meta needs one on every edit. */
const restoredHeaderHandle = async (company, format, media) => {
  const account = companyWhatsAppAccount(company);
  if (format === 'DOCUMENT' && media?.source !== 'file') return uploadSampleDocument(account.accessToken);
  if (media?.source === 'file' && media.fileUrl) {
    const response = await fetch(media.fileUrl, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) fail('Ya no está el archivo del encabezado de esa versión.');
    const type = response.headers.get('content-type') || { IMAGE: 'image/jpeg', VIDEO: 'video/mp4', DOCUMENT: 'application/pdf' }[format];
    return uploadToMeta(account.accessToken, Buffer.from(await response.arrayBuffer()), type, media.fileName || 'archivo');
  }
  return fail('Esa versión no guardó el archivo de su encabezado: no se puede restaurar desde Operix.');
};

/**
 * How the variables of a restored body go. Versions found in Meta before 2 Dec 2026 did not keep
 * `parameter_format` (the list of templates did not ask for it): a body with variables by name is
 * NAMED, or Meta reads {{nombre_comprador}} as a position and refuses the edit. A NAMED body also
 * needs a sample for each variable; the missing ones take the project's sample of that data.
 */
const restoredParameterFormat = (company, version, body) => {
  const names = body?.text ? [...new Set([...body.text.matchAll(VARIABLE)].map((m) => m[1]))] : [];
  const format = version.parameterFormat || (names.some((n) => !/^\d+$/.test(n)) ? 'NAMED' : undefined);
  if (format !== 'NAMED' || !names.length) return format;
  const given = new Map((body.example?.body_text_named_params || []).map((p) => [p.param_name, p.example]));
  const fields = templateFieldsFor(company);
  body.example = {
    body_text_named_params: names.map((name) => {
      const example = String(given.get(name) ?? '').trim() || fields.find((f) => f.key === name)?.example;
      if (!example) fail(`Esa versión usa {{${name}}}, que no es un dato de Operix: no se puede restaurar desde Operix.`);
      return { param_name: name, example: String(example) };
    }),
  };
  return format;
};

/**
 * Meta's edit payload that brings a template back to an earlier version. The notices of Operix only
 * take back their text (their data stay where the send side expects them); the rest take back every
 * part, with a fresh sample for a media header.
 */
export const buildRestoreEdit = async (company, current, version) => {
  if (!EDITABLE_STATUSES.includes(current.status)) fail('Meta está revisando esta plantilla o la desactivó: todavía no se puede editar.');
  if (current.category === 'AUTHENTICATION') fail('Las plantillas de código tienen un texto fijo de Meta y no se editan.');
  const body = (version.components || []).find((c) => c.type === 'BODY');
  if (current.name.startsWith('operix_')) return buildTemplateEdit(company, current, { body: body?.text || '' });

  const components = JSON.parse(JSON.stringify(version.components || []));
  const header = components.find((c) => c.type === 'HEADER' && MEDIA_FORMATS.includes(c.format));
  if (header) header.example = { header_handle: [await restoredHeaderHandle(company, header.format, version.media)] };
  const parameterFormat = restoredParameterFormat(company, version, components.find((c) => c.type === 'BODY'));
  return {
    ...(current.status === 'APPROVED' || !version.category ? {} : { category: version.category }),
    ...(parameterFormat ? { parameter_format: parameterFormat } : {}),
    components,
  };
};
