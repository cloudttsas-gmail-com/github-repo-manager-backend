import Client from '../models/Client.js';
import Contract, { NOT_TERMINATED } from '../models/Contract.js';
import { getNextSequence } from '../models/Counter.js';
import ImportSnapshot from '../models/ImportSnapshot.js';
import ImportSync from '../models/ImportSync.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota from '../models/Quota.js';
// The importer of always: a new unit, a new sale and a changed plan go through it, row by row
import { importPreparedWorkbook } from '../controllers/import.controller.js';
import { actorOf } from '../utils/actor.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { errorForLog } from '../utils/logPrivacy.js';
import { isBlank, normalizeHeader } from '../utils/portfolioSheet.js';
import { publicLinkUrl } from '../utils/publicLinks.js';
import { evaluateCommissionMilestones } from './commission.service.js';
import { applyBuyerFixes } from './importBuyerFix.service.js';
import { normalizedWorkbook } from './importNormalize.service.js';
import { saveImportSnapshot } from './importSnapshot.service.js';
import { diffImport, importerRows, readSyncRow, syncModeOf } from './importSyncDiff.service.js';
import { evaluateContractLegalFollowUp } from './legalFollowUp.service.js';
import { recalculatePlanAfterInitialPayment } from './paymentPlan.service.js';

/**
 * Applying a synchronization (import wizard, step C; the comparison is importSyncDiff.service.js).
 *
 * Operix is read again right before writing, so a change someone made between the preview and the
 * click is seen: each chosen unit comes with the `token` of what the person saw, and a unit whose
 * token no longer matches is not applied. Every write is safe to repeat: a field is set to a value, a
 * payment is only registered if the quota still has what the comparison saw, and a second run finds
 * what the first one applied as «already the same».
 *
 * After writing, the photo of each unit moves to the new file, except for what stays pending (not
 * chosen, or a conflict left for later): that keeps its old base and comes back next time.
 */

const MAX_UNITS = 5000;
const MAX_LOGGED_CHANGES = 3000;
const MAX_ANSWER = 300;
// As the importer writes it on each imported payment
const IMPORTED_NOTE = 'Pago importado desde Excel';
const QUOTA_OF_SLOT = { inicial: /^cuota inicial (\d+)$/, normal: /^cuota\s*#?\s*(\d+)$/ };

/** What the person chose: { mode: 'changes' | 'all', units: [{ key, token, decisions: { changeId: 'matrix' | 'operix' } }] } */
export const parseSelection = (raw) => {
  let body;
  try {
    body = JSON.parse(raw || '');
  } catch {
    throw new AppError('Falta qué se va a sincronizar. Vuelve al paso Revisión.', 400);
  }
  const mode = body?.mode === 'all' ? 'all' : 'changes';
  const units = (Array.isArray(body?.units) ? body.units : []).slice(0, MAX_UNITS)
    .filter((u) => u && typeof u.key === 'string' && typeof u.token === 'string')
    .map((u) => ({
      key: u.key,
      token: u.token,
      decisions: Object.fromEntries(Object.entries(u.decisions && typeof u.decisions === 'object' ? u.decisions : {})
        .filter(([, decision]) => ['matrix', 'operix'].includes(decision))),
    }));
  if (mode === 'changes' && units.length === 0) throw new AppError('No elegiste ningún cambio para sincronizar.', 400);
  return { mode, units };
};

const cellsOf = (raw) => Object.entries(raw).filter(([, value]) => !isBlank(value));

/** The titles of a row a change reads: the columns of its field, or the column of its quota */
const titlesOf = (change, raw) => {
  if (change.slot) {
    const [type, number] = change.slot.split(':');
    return Object.keys(raw).filter((key) => Number(normalizeHeader(key).match(QUOTA_OF_SLOT[type])?.[1]) === Number(number));
  }
  const wanted = change.column.headers.map(normalizeHeader);
  return Object.keys(raw).filter((key) => wanted.includes(normalizeHeader(key)));
};

/**
 * The new photo of a unit: the row of the new file, with the old value of every datum that stays
 * pending. null when the photo must not move (a pending matter of the whole unit, or no base to keep).
 */
const photoCells = (unit, pending) => {
  if (pending.length === 0) return cellsOf(unit.next.raw);
  if (!unit.base || pending.some((change) => change.whole || (!change.column && !change.slot))) return null;
  const merged = { ...unit.next.raw };
  pending.forEach((change) => {
    titlesOf(change, unit.next.raw).forEach((title) => delete merged[title]);
    titlesOf(change, unit.base.raw).forEach((title) => { merged[title] = unit.base.raw[title]; });
  });
  return cellsOf(merged);
};

const mergeUpdate = (updates, id, update) => {
  const merged = updates.get(String(id)) || {};
  Object.entries(update).forEach(([operator, fields]) => { merged[operator] = { ...merged[operator], ...fields }; });
  updates.set(String(id), merged);
};

/**
 * Registers what the file says was paid on a quota that already exists, as the importer does for
 * each paid quota: an approved payment with its receipt, dated on the quota's due date, without
 * notices to the buyer and without late interest. The quota only takes it if it still has what the
 * comparison saw; false when it changed meanwhile.
 */
const registerImportedPayment = async (req, { quotaId, amount, expected, method, contractId }) => {
  const { tenantId, companyId } = req.user;
  const [quota, contract] = await Promise.all([
    Quota.findOne({ _id: quotaId, tenantId, companyId, contract: contractId }).lean(),
    Contract.findOne({ _id: contractId, tenantId, companyId, status: NOT_TERMINATED }).select('client contractDate startDate').lean(),
  ]);
  if (!quota || !contract) return false;
  const paid = (quota.amountPaid || 0) + amount;
  const paymentMethod = method || 'Importado';
  const date = quota.dueDate || contract.contractDate || contract.startDate || new Date();
  const taken = await Quota.findOneAndUpdate(
    { _id: quotaId, tenantId, companyId, status: { $in: ['pendiente', 'mora'] }, amountPaid: expected > 0 ? expected : { $in: [0, null] } },
    {
      $set: {
        amountPaid: paid, ...(paid >= quota.value && { status: 'pagado' }), paymentBank: paymentMethod, paymentMethod, paymentObservations: IMPORTED_NOTE, paymentDate: date,
      },
    },
    { new: true },
  );
  if (!taken) return false;
  const receiptNumber = await getNextSequence(companyId, tenantId, 'RECEIPT');
  const apiUrl = process.env.API_URL || `${req.protocol}://${req.get('host')}`;
  await Quota.updateOne({ _id: quotaId }, { $set: { receiptNumber, ...(!taken.receiptUrl && { receiptUrl: publicLinkUrl('receipt', quotaId, apiUrl) }) } });
  await PaymentAttempt.create({
    tenantId,
    companyId,
    contractId,
    clientId: contract.client,
    quotas: [{ quotaId, amount }],
    amount,
    paymentType: paid < quota.value ? 'PARCIAL' : 'TOTAL',
    quotaValue: quota.value,
    banco: paymentMethod,
    paymentMethod,
    fechaPago: date,
    observations: IMPORTED_NOTE,
    status: 'APROBADO',
    appliedToQuotas: true,
    receiptNumber,
    approvedBy: req.user.userId,
    approvedAt: new Date(),
    source: 'import',
  });
  return true;
};

/** What a registered payment moves in its contract, as after a payment registered by hand: never undoes the payment */
const afterPayments = async (req, contractIds) => {
  const { tenantId, companyId } = req.user;
  for (const contractId of contractIds) {
    try {
      await recalculatePlanAfterInitialPayment({ contractId, tenantId, companyId, req });
      await evaluateCommissionMilestones({ contractId, tenantId, companyId });
      await evaluateContractLegalFollowUp({ contractId, tenantId, companyId });
    } catch (error) {
      console.error('[IMPORT_SYNC] The contract was not re-evaluated after its payments:', errorForLog(error));
    }
  }
};

/**
 * Applies a synchronization. `selection.mode`:
 *  - changes: the chosen units, each as the comparison says (a field, a payment or the whole row);
 *  - all («Todo otra vez»): every row through the importer again, except the units Operix protects.
 * Returns { status, body } like the importer.
 */
export const applySync = async ({ req, normalized, propertyType, selection, fileName, data = 'real' }) => {
  const { tenantId, companyId } = req.user;
  const diff = await diffImport({ tenantId, companyId, propertyType, normalized });
  if (diff.mode === 'first') throw new AppError('Este proyecto todavía no tiene datos con los cuales comparar: súbelo desde el paso Subir.', 409);
  if (diff.mode === 'baseline' && selection.mode !== 'all') {
    throw new AppError('Este proyecto no tiene la foto de una importación anterior. Guarda primero la línea base.', 409);
  }
  const at = new Date();
  const actor = actorOf(req);
  const entryOf = new Map(normalized.rows.map((entry) => [entry.row, entry]));
  const counts = { fields: 0, payments: 0, rows: 0, kept: 0, pending: 0, protected: 0 };
  const log = [];
  const skipped = [];
  const photos = [];
  const toImport = [];
  const note = (unit, change, result, why) => log.push({
    unit: unit.unit, row: unit.row, label: change.label, before: change.before || '', after: change.after || '', operix: change.operix || '', result, ...(why && { note: why }),
  });

  if (selection.mode === 'all') {
    diff.units.forEach((unit) => {
      if (!unit.protect) return toImport.push(unit);
      counts.protected++;
      return skipped.push({ unit: unit.unit, row: unit.row, why: `${unit.protect}: no se volvió a importar.` });
    });
  } else {
    const chosen = new Map(selection.units.map((u) => [u.key, u]));
    const updates = { client: new Map(), contract: new Map(), lot: new Map() };
    const payments = [];
    const parts = [];
    // The corrected cédulas go first: the rest of their rows is written on the buyer they end with
    const fixesBuyer = (unit) => unit.changes.some((change) => change.id === 'buyerId' && change.status === 'clean');
    const { clientOf, failed } = await applyBuyerFixes(req, diff.units.filter((unit) => chosen.get(unit.key)?.token === unit.token && fixesBuyer(unit)));
    const targetOf = (unit, target) => (target === 'client' && clientOf.get(unit.key)) || unit.ids[target];
    diff.units.forEach((unit) => {
      if (unit.bucket === 'same') {
        unit.changes.forEach((change) => note(unit, change, 'match'));
        return photos.push({ unit, pending: [] });
      }
      const pick = chosen.get(unit.key);
      if (!pick) return counts.pending++;
      if (pick.token !== unit.token) {
        counts.pending++;
        return skipped.push({ unit: unit.unit, row: unit.row, why: 'Cambió en Operix mientras lo revisabas. Vuelve a Revisión para verlo.' });
      }
      if (failed.has(unit.key)) {
        counts.pending++;
        unit.changes.forEach((change) => note(unit, change, 'skipped', failed.get(unit.key)));
        return skipped.push({ unit: unit.unit, row: unit.row, why: failed.get(unit.key) });
      }
      if (unit.apply === 'row') return toImport.push(unit);
      const state = { unit, pending: [] };
      unit.changes.forEach((change) => {
        const decision = pick.decisions[change.id];
        if (change.status === 'match') return note(unit, change, 'match');
        if (change.id === 'buyerId' && change.status === 'clean') {
          counts.fields++;
          return note(unit, change, 'applied');
        }
        const useFile = change.status === 'clean' || (change.status === 'conflict' && decision === 'matrix' && Boolean(change.column?.write));
        if (useFile && change.payment) return payments.push({ state, change });
        if (useFile) {
          Object.entries(change.column.write(change.value, { req })).forEach(([target, update]) => mergeUpdate(updates[target], targetOf(unit, target), update));
          counts.fields++;
          return note(unit, change, 'applied');
        }
        if (decision === 'operix') {
          counts.kept++;
          return note(unit, change, 'kept');
        }
        state.pending.push(change);
        return note(unit, change, change.status === 'manual' ? 'manual' : 'pending', change.note);
      });
      return parts.push(state);
    });

    const writes = (updatesOf, filter) => [...updatesOf].map(([id, update]) => ({ updateOne: { filter: { _id: id, tenantId, companyId, ...filter }, update } }));
    if (updates.client.size) await Client.bulkWrite(writes(updates.client), { ordered: false });
    if (updates.contract.size) await Contract.bulkWrite(writes(updates.contract, { status: NOT_TERMINATED }), { ordered: false });
    if (updates.lot.size) await Lot.bulkWrite(writes(updates.lot), { ordered: false });

    const paidContracts = new Set();
    for (const { state, change } of payments) {
      if (await registerImportedPayment(req, change.payment)) {
        counts.payments++;
        paidContracts.add(String(change.payment.contractId));
        note(state.unit, change, 'applied');
      } else {
        state.pending.push(change);
        note(state.unit, change, 'skipped', 'La cuota cambió en Operix mientras se sincronizaba.');
        skipped.push({ unit: state.unit.unit, row: state.unit.row, why: `${change.label}: la cuota cambió en Operix mientras se sincronizaba. No se registró el pago.` });
      }
    }
    await afterPayments(req, paidContracts);
    // A unit comes back in the next comparison when it was not chosen or something of it was left for later
    counts.pending += parts.filter((state) => state.pending.length > 0).length;
    photos.push(...parts);
  }

  let importer = null;
  if (toImport.length) {
    const rows = toImport.map((unit) => entryOf.get(unit.row)).filter(Boolean);
    const { workbook, rowNumbers } = normalizedWorkbook({ headers: normalized.headers, rows });
    // A project that already sends its notices is not paused again: the importer holds each sale with bad data on its own
    const answer = await importPreparedWorkbook(req, { workbook, rowNumbers, fileName, pauseNotices: false });
    if (answer.status !== 200) throw new AppError(answer.body.message || 'No se pudieron importar las filas nuevas', answer.status);
    counts.rows = rows.length;
    importer = {
      summary: answer.body.summary, errors: answer.body.errors.slice(0, MAX_ANSWER), warnings: answer.body.warnings.slice(0, MAX_ANSWER),
    };
    if (selection.mode !== 'all') {
      toImport.forEach((unit) => {
        if (unit.isNew) note(unit, { label: unit.next.sale ? 'Venta nueva' : 'Unidad nueva' }, 'applied');
        unit.changes.forEach((change) => note(unit, change, change.status === 'match' ? 'match' : 'applied'));
      });
    }
  }

  // The importer already saved the photo of the rows it imported; these are the rest
  const photoRows = photos.map(({ unit, pending }) => ({ row: unit.row, unitKey: unit.key, cells: photoCells(unit, pending) })).filter((photo) => photo.cells);
  await saveImportSnapshot({ tenantId, companyId, file: fileName, importedAt: at, actor, rows: photoRows });

  const mode = selection.mode === 'all' ? 'all' : 'sync';
  const totals = { ...counts, skipped: skipped.length, same: diff.same || 0, gone: diff.gone.length, behind: diff.behind.length };
  const sync = await ImportSync.create({
    tenantId, companyId, mode, data, file: fileName, at, by: { accountId: actor.accountId, name: actor.name }, counts: totals,
    changes: log.slice(0, MAX_LOGGED_CHANGES), cut: log.length > MAX_LOGGED_CHANGES,
  });
  await logAudit(req, { action: 'IMPORT_SYNC', module: 'IMPORT', targetId: companyId, details: { file: fileName, mode, data, syncId: sync._id, ...totals } });

  const applied = counts.fields + counts.payments + counts.rows;
  return {
    status: 200,
    body: {
      success: true,
      message: applied ? 'Sincronización terminada' : 'No se aplicó ningún cambio',
      sync: { mode, counts: totals, skipped: skipped.slice(0, MAX_ANSWER), importer },
    },
  };
};

/**
 * The base of a project imported before Operix kept photos: saves the photo of the file it was
 * imported with and writes nothing else. Only for a project with sales and no photo, or only those of
 * the lots finished in «Revisión de datos», which are kept: they are newer than the file.
 */
export const saveBaseline = async ({ req, normalized, propertyType, fileName }) => {
  const { tenantId, companyId } = req.user;
  const { mode } = await syncModeOf({ tenantId, companyId });
  if (mode === 'sync') throw new AppError('Este proyecto ya tiene la foto de su última importación.', 409);
  if (mode === 'first') throw new AppError('Este proyecto todavía no tiene datos: súbelo desde el paso Subir.', 409);
  const rows = importerRows(normalized)
    .map((raw, i) => readSyncRow(raw, propertyType, normalized.rows[i].row))
    .filter(Boolean)
    .map((row) => ({ row: row.row, unitKey: row.key, cells: cellsOf(row.raw) }));
  const at = new Date();
  const actor = actorOf(req);
  const kept = new Set(await ImportSnapshot.distinct('unitKey', { companyId }));
  await saveImportSnapshot({ tenantId, companyId, file: fileName, importedAt: at, actor, rows: rows.filter((row) => !kept.has(row.unitKey)) });
  await ImportSync.create({
    tenantId, companyId, mode: 'baseline', file: fileName, at, by: { accountId: actor.accountId, name: actor.name }, counts: { units: rows.length },
  });
  await logAudit(req, { action: 'IMPORT_BASELINE', module: 'IMPORT', targetId: companyId, details: { file: fileName, units: rows.length } });
  return rows.length;
};

/** Where a project stands: first import, synchronizing or without a base, with its last photo and its last synchronization */
export const syncStatus = async ({ tenantId, companyId }) => {
  const [{ mode, photos, sales }, lastPhoto, lastSync] = await Promise.all([
    syncModeOf({ tenantId, companyId }),
    ImportSnapshot.findOne({ companyId }).sort({ importedAt: -1 }).select('file importedAt importedBy').lean(),
    ImportSync.findOne({ companyId }).sort({ at: -1 }).select('mode file at by counts').lean(),
  ]);
  return {
    mode,
    sales,
    base: lastPhoto ? { file: lastPhoto.file || '', at: lastPhoto.importedAt, by: lastPhoto.importedBy?.name || '', units: photos } : null,
    last: lastSync ? { mode: lastSync.mode, file: lastSync.file || '', at: lastSync.at, by: lastSync.by?.name || '', counts: lastSync.counts || {} } : null,
  };
};
