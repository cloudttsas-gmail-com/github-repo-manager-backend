import { isValidationLinkOpen } from '../utils/validationLink.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import AppError from '../utils/AppError.js';
import { whatsappService } from './whatsapp.service.js';
import { companyWhatsAppAccount, noticeBodyParams, noticeMessage, sendCompanyNotice } from './whatsappTemplates.service.js';
import { NOTICE_SWITCHES, switchKeyOf } from './noticeSwitches.service.js';
import { prepareDelivery, resetRoundTemplates } from './automaticNotices.service.js';
import { isWithinContactHours, nextContactWindow, resolveContactPolicy } from './contactPolicy.service.js';
import { renderTemplateMessage } from '../utils/whatsappMessage.js';
import Client from '../models/Client.js';
import { isClientExcluded } from './clientNoticeExclusions.service.js';

/** The buyers of these held notices the team left out of the manual sends of the notice, by id. */
const manuallyExcluded = async (docs, notice) => {
  const ids = [...new Set(docs.map((d) => d.clientId).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const clients = await Client.find({ _id: { $in: ids }, 'noticeExclusions.0': { $exists: true } }).select('name noticeExclusions').lean();
  return new Map(clients.filter((c) => isClientExcluded(c, notice, 'manual')).map((c) => [String(c._id), c]));
};

/**
 * Manual send of the notices a project turned off. While a notice is off, what Operix would have sent
 * stays in ScheduledNotice with status 'held' (sendCompanyNotice and the queue keep it). The team sees
 * each recipient with the message as it would arrive and sends it to the ones it picks.
 */

export const MAX_HELD_LIST = 500;
export const MAX_MANUAL_SEND = 200;
const WINDOW_FORMAT = { timeZone: 'America/Bogota', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' };

// The holiday reminder is listed with the reminder it replaces
const noticesOf = (notice) => (notice === 'cuota_por_vencer' ? ['cuota_por_vencer', 'cuota_por_vencer_festivo'] : [notice]);

/** What a held notice would send today: { skipReason } or { phone, name, send, values }. */
const prepareHeld = async (doc, company, policy, now) => {
  if (doc.immediate) {
    if (!doc.phone) return { skipReason: 'no_phone' };
    if (doc.notice === 'validar_datos' && !(await isValidationLinkOpen(doc.values?.validationUrl, company._id))) return { skipReason: 'link_closed' };
    return { phone: doc.phone, name: doc.values?.clientName || doc.values?.name || null, send: doc.notice, values: doc.values || {} };
  }
  return prepareDelivery(doc, company, policy, now);
};

const assertKnown = (notice) => {
  if (!NOTICE_SWITCHES[notice] || NOTICE_SWITCHES[notice].locked) throw new AppError('Ese aviso no se envía a mano.', 404);
};

/** The contracts (or buyers, for a notice without contract) of the held notices picked. */
export const heldNoticeScope = async (company, ids) => {
  const picked = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^[a-f\d]{24}$/i.test(id));
  const docs = await ScheduledNotice.find({ _id: { $in: picked }, companyId: company._id, status: 'held' }).select('contractId clientId').lean();
  return { contractIds: docs.map((d) => d.contractId).filter(Boolean), clientIds: docs.filter((d) => !d.contractId && d.clientId).map((d) => d.clientId) };
};

/** How many notices of each kind wait for a manual send in a project. */
export const heldCounts = async (company) => {
  const rows = await ScheduledNotice.aggregate([
    { $match: { companyId: company._id, status: 'held' } },
    { $group: { _id: '$notice', count: { $sum: 1 } } },
  ]);
  return rows.reduce((acc, r) => {
    const key = switchKeyOf(r._id);
    return { ...acc, [key]: (acc[key] || 0) + r.count };
  }, {});
};

/**
 * The held notices of one kind, each with the message as the recipient would read it. The ones that
 * no longer apply (paid quota, opted-out buyer…) are dropped on the way, with their reason.
 */
export const listHeldNotices = async (company, notice, now = new Date()) => {
  assertKnown(notice);
  const docs = await ScheduledNotice.find({ companyId: company._id, notice: { $in: noticesOf(notice) }, status: 'held' })
    .sort({ createdAt: 1 }).limit(MAX_HELD_LIST).lean();
  const account = companyWhatsAppAccount(company);
  const templates = account ? await whatsappService.getTemplates(account).catch(() => []) : [];
  const policy = resolveContactPolicy(company.contactPolicy);
  resetRoundTemplates();

  const items = [];
  let dropped = 0;
  // Left out by the team: kept (the exclusion may be removed) but not listed
  const excludedClients = await manuallyExcluded(docs, notice);
  const excluded = new Map();
  for (const doc of docs) {
    const out = doc.clientId && excludedClients.get(String(doc.clientId));
    if (out) { excluded.set(String(out._id), { clientId: String(out._id), name: out.name }); continue; }
    const prepared = await prepareHeld(doc, company, policy, now);
    if (prepared.skipReason) {
      await ScheduledNotice.updateOne({ _id: doc._id, status: 'held' }, { status: 'skipped', skipReason: prepared.skipReason });
      dropped += 1;
      continue;
    }
    const { templateName, components } = await noticeMessage(company, prepared.send, prepared.values);
    const params = noticeBodyParams(components);
    const rendered = renderTemplateMessage({ templateName, templateParams: params }, templates);
    items.push({
      id: String(doc._id),
      clientId: doc.clientId ? String(doc.clientId) : null,
      phone: prepared.phone,
      name: prepared.name,
      template: templateName,
      heldAt: doc.updatedAt || doc.createdAt,
      collection: Boolean(doc.collection),
      // Without the approved template the panel still shows the data that would fill it
      text: rendered.text || params.join(' · '),
      header: rendered.header || null,
      footer: rendered.footer || null,
      buttons: rendered.buttons || [],
    });
  }
  const collection = items.some((i) => i.collection);
  const inside = isWithinContactHours(now, policy);
  const next = !inside ? nextContactWindow(now, policy) : null;
  return {
    notice,
    label: NOTICE_SWITCHES[notice].label,
    items,
    dropped,
    // Buyers the team excluded from the manual sends of this notice (Clientes › ficha › Avisos de WhatsApp)
    excluded: [...excluded.values()],
    capped: docs.length === MAX_HELD_LIST,
    contactHours: collection ? { inside, next: next ? next.toLocaleString('es-CO', WINDOW_FORMAT) : null } : null,
  };
};

/**
 * Sends by hand the held notices picked (ids), one by one, checking each again first. Collection
 * reminders only go out inside the project's contact hours (Ley 2300). Returns one row per id.
 */
export const sendHeldNotices = async (company, notice, ids, actor, now = new Date()) => {
  assertKnown(notice);
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (!unique.length) throw new AppError('Elige al menos un número.', 400);
  if (unique.length > MAX_MANUAL_SEND) throw new AppError(`Puedes enviar hasta ${MAX_MANUAL_SEND} mensajes a la vez.`, 400);
  if (!companyWhatsAppAccount(company)) throw new AppError('El proyecto no tiene un número de WhatsApp conectado.', 400);
  if (process.env.ENABLE_NOTIFICATIONS !== 'true') throw new AppError('Los avisos están apagados en este servidor: no se envió nada.', 503);

  const docs = await ScheduledNotice.find({ _id: { $in: unique.filter((id) => /^[a-f\d]{24}$/i.test(id)) }, companyId: company._id, notice: { $in: noticesOf(notice) }, status: 'held' }).lean();
  const policy = resolveContactPolicy(company.contactPolicy);
  if (docs.some((d) => d.collection) && !isWithinContactHours(now, policy)) {
    const next = nextContactWindow(now, policy);
    throw new AppError(`Fuera del horario de contacto de la Ley 2300 para recordatorios de cobro.${next ? ` Puedes enviarlos desde el ${next.toLocaleString('es-CO', WINDOW_FORMAT)}.` : ''}`, 409);
  }
  resetRoundTemplates();

  const found = new Set(docs.map((d) => String(d._id)));
  const results = unique.filter((id) => !found.has(id)).map((id) => ({ id, result: 'missing' }));
  const excludedClients = await manuallyExcluded(docs, notice);
  for (const doc of docs) {
    if (doc.clientId && excludedClients.has(String(doc.clientId))) {
      results.push({ id: String(doc._id), result: 'skipped', reason: 'client_excluded' });
      continue;
    }
    // Claimed first, so two people sending at once never send it twice
    const claimed = await ScheduledNotice.findOneAndUpdate({ _id: doc._id, status: 'held' }, { status: 'sending', sentAt: now }, { new: true }).lean();
    if (!claimed) { results.push({ id: String(doc._id), result: 'missing' }); continue; }
    try {
      const prepared = await prepareHeld(claimed, company, policy, now);
      if (prepared.skipReason) {
        await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'skipped', skipReason: prepared.skipReason, sentAt: null });
        results.push({ id: String(doc._id), result: 'skipped', reason: prepared.skipReason });
        continue;
      }
      const sent = await sendCompanyNotice({ company, to: prepared.phone, notice: prepared.send, values: prepared.values, force: true, chatClientId: doc.clientId });
      const template = `operix_${prepared.send}`;
      if (!sent.success) {
        await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'failed', error: String(sent.error || 'Meta no aceptó el mensaje').slice(0, 500), sentAt: null, phone: prepared.phone, template, sentBy: actor });
        results.push({ id: String(doc._id), result: 'failed', error: sent.error });
        continue;
      }
      await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'sent', sentAt: now, phone: prepared.phone, template, sentBy: actor, waMessageId: sent.data?.messages?.[0]?.id });
      results.push({ id: String(doc._id), result: 'sent' });
    } catch (error) {
      await ScheduledNotice.updateOne({ _id: doc._id }, { status: 'failed', error: String(error.message).slice(0, 500), sentAt: null });
      results.push({ id: String(doc._id), result: 'failed', error: error.message });
    }
  }
  return results;
};
