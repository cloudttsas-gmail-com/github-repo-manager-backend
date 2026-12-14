import mongoose from 'mongoose';
import Client from '../models/Client.js';
import AppError from '../utils/AppError.js';
import { NOTICE_SWITCHES, switchKeyOf } from './noticeSwitches.service.js';

/**
 * Per buyer: notices the team decided this buyer does not get, apart from the buyer's own opt-out
 * (contactConsent «baja», Ley 2300). Stored in Client.noticeExclusions as { notice, mode, reason, by, at }.
 * `notice` is one of CLIENT_NOTICES or 'all'; `mode` is 'auto' (never sent on its own), 'manual'
 * (left out of «Enviar manualmente» and of Envíos when 'all') or 'both'.
 */
export const CLIENT_NOTICES = [
  'bienvenida', 'validar_datos', 'plan_pagos', 'plan_actualizado', 'cuota_por_vencer', 'cuota_vencida',
  'pago_recibido', 'pago_rechazado', 'estado_cuenta',
];
export const EXCLUSION_MODES = ['auto', 'manual', 'both'];
export const MAX_BULK_CLIENTS = 1000;
const MAX_REASON = 300;

const blocks = (mode, kind) => mode === 'both' || mode === kind;

/** True when the team left this buyer out of the notice for this kind of send ('auto' | 'manual'). */
export const isClientExcluded = (client, notice, kind) => {
  const key = switchKeyOf(notice);
  return (client?.noticeExclusions || []).some((e) => (e.notice === 'all' || e.notice === key) && blocks(e.mode, kind));
};

/** Envíos (campañas) leave out a buyer excluded from every notice in the manual sends. */
export const isClientExcludedFromCampaigns = (client) => (client?.noticeExclusions || [])
  .some((e) => e.notice === 'all' && blocks(e.mode, 'manual'));

/** The exclusions of a buyer of the project (by id), or [] when there is none or no id. */
export const clientExclusionsOf = async (clientId) => {
  if (!clientId || !mongoose.isValidObjectId(clientId)) return [];
  const client = await Client.findById(clientId).select('noticeExclusions').lean();
  return client?.noticeExclusions || [];
};

/** The notices a buyer can be excluded from, with the label the panel shows. */
export const exclusionOptions = () => [
  { notice: 'all', label: 'Todos los avisos de WhatsApp de este proyecto' },
  ...CLIENT_NOTICES.map((notice) => ({ notice, label: NOTICE_SWITCHES[notice].label })),
];

/**
 * Sets (mode) or removes (mode null) the exclusion of a notice for buyers of the project. A reason is
 * required to set one. Returns how many buyers changed.
 */
export const setClientExclusion = async ({ tenantId, companyId, clientIds, notice, mode, reason, actor }) => {
  if (notice !== 'all' && !CLIENT_NOTICES.includes(notice)) throw new AppError('Ese aviso no se puede excluir por comprador.', 400);
  if (mode !== null && !EXCLUSION_MODES.includes(mode)) throw new AppError('Elige si se excluye del envío automático, del manual o de los dos.', 400);
  const ids = [...new Set((Array.isArray(clientIds) ? clientIds : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('Elige al menos un comprador.', 400);
  if (ids.length > MAX_BULK_CLIENTS) throw new AppError(`Puedes cambiar hasta ${MAX_BULK_CLIENTS} compradores a la vez.`, 400);
  const text = String(reason || '').trim().slice(0, MAX_REASON);
  if (mode && !text) throw new AppError('Escribe el motivo de la exclusión.', 400);

  const scope = { _id: { $in: ids }, tenantId, companyId };
  const found = await Client.countDocuments(scope);
  if (found !== ids.length) throw new AppError('Algún comprador no es de este proyecto.', 404);
  await Client.updateMany(scope, { $pull: { noticeExclusions: { notice } } });
  if (mode) {
    await Client.updateMany(scope, { $push: { noticeExclusions: { notice, mode, reason: text, by: actor, at: new Date() } } });
  }
  return { changed: ids.length };
};

/**
 * State of one notice for a buyer: 'none', 'auto', 'manual' or 'both' (the exclusion stored for the
 * notice), or 'all' when the buyer is excluded from every notice, which wins over the per-notice one
 * whatever its mode (the switch of the notice is locked). What each send honours is isClientExcluded.
 */
export const exclusionStateOf = (client, notice) => {
  const list = client?.noticeExclusions || [];
  if (list.some((e) => e.notice === 'all')) return 'all';
  const key = switchKeyOf(notice);
  const own = list.find((e) => e.notice === key);
  return own ? own.mode : 'none';
};

/**
 * Turns the automatic part of a notice exclusion off (off: true, a reason is required) or on for
 * buyers of the project, keeping the manual part: none → auto and manual → both when turning off,
 * auto → none and both → manual when turning on. Buyers excluded from all notices are not touched
 * and come back in `locked`. Returns how many buyers actually changed.
 */
export const setAutoExclusion = async ({ tenantId, companyId, clientIds, notice, off, reason, actor }) => {
  if (!CLIENT_NOTICES.includes(notice) || notice === 'estado_cuenta') throw new AppError('Ese aviso no se puede excluir por comprador.', 400);
  const ids = [...new Set((Array.isArray(clientIds) ? clientIds : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('Elige al menos un comprador.', 400);
  if (ids.length > MAX_BULK_CLIENTS) throw new AppError(`Puedes cambiar hasta ${MAX_BULK_CLIENTS} compradores a la vez.`, 400);
  const text = String(reason || '').trim().slice(0, MAX_REASON);
  if (off && !text) throw new AppError('Escribe el motivo de la exclusión.', 400);

  const clients = await Client.find({ _id: { $in: ids }, tenantId, companyId }).select('noticeExclusions').lean();
  const now = new Date();
  const locked = [];
  const operations = [];
  let changed = 0;
  clients.forEach((client) => {
    const state = exclusionStateOf(client, notice);
    if (state === 'all') { locked.push(String(client._id)); return; }
    const target = off ? { none: 'auto', manual: 'both' }[state] : { auto: null, both: 'manual' }[state];
    if (target === undefined) return;
    const previous = (client.noticeExclusions || []).find((e) => e.notice === notice);
    // Turning on from «both» keeps the motive of the manual exclusion, which did not change
    const entryReason = off ? text : previous?.reason;
    operations.push({ updateOne: { filter: { _id: client._id }, update: { $pull: { noticeExclusions: { notice } } } } });
    if (target) {
      operations.push({ updateOne: { filter: { _id: client._id }, update: { $push: { noticeExclusions: { notice, mode: target, reason: entryReason, by: actor, at: now } } } } });
    }
    changed += 1;
  });
  if (operations.length) await Client.bulkWrite(operations, { ordered: true });
  return { changed, locked };
};
