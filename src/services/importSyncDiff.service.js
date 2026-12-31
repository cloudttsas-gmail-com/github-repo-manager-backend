import crypto from 'crypto';
import XLSX from 'xlsx';
import Client from '../models/Client.js';
import Contract, { CONTRACT_TERMINATED, NOT_TERMINATED } from '../models/Contract.js';
import ImportIssue, { ISSUE_KINDS } from '../models/ImportIssue.js';
import ImportSnapshot from '../models/ImportSnapshot.js';
import ImportSync from '../models/ImportSync.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
// The importer's own readers: a row is compared as the importer would save it
import { clientDataOf, parseSaleState } from '../controllers/import.controller.js';
import { parseExcelDate } from '../utils/date.js';
import { parseNumStringWithLocalization } from '../utils/math.js';
import { couldBeSamePerson, isSamePerson } from '../utils/personName.js';
import {
  buildLotIndex, buyerDocumentOf, DOCUMENT_TYPE_HEADERS, findLot, getVal, getValMulti, isBlank, normalizeHeader, parseBehavior, parseIdentity, plain,
} from '../utils/portfolioSheet.js';
import { UPDATABLE_COLUMNS } from './columnUpdate.service.js';
import { normalizedWorkbook } from './importNormalize.service.js';
import { ID_TAKEN } from './importBuyerFix.service.js';
import { bogotaDay } from './statementSummary.service.js';
import { paidAfterSpread } from './importOverpayment.service.js';
import { cleanDocumentNumber, documentTypeName, documentTypeOf, isPlaceholderId } from '../utils/identityDocument.js';

/**
 * What changed in a project's spreadsheet since its last import, unit by unit (import wizard, step C,
 * planes/2026-12-18-normalizacion-en-el-importador.md, «Convivencia»).
 *
 * Every datum has three versions: the base (the photo of the last import, ImportSnapshot), the new
 * file and Operix today. The file and the base are read with the importer's own functions, so two
 * ways of writing the same value are never a change.
 *
 *   file = base                → nothing to do; if Operix differs, Operix is ahead (`behind`)
 *   file ≠ base, Operix = base → a clean change of the spreadsheet: it is applied
 *   file ≠ base, Operix = file → both already say the same (`match`): only the base moves
 *   the three differ           → a conflict: Operix stays unless the person chooses the file
 *
 * How a clean change is applied: a datum of the buyer, the contract or the unit changes only that
 * field; a new payment is registered on the quota that already exists; a change of the payment plan
 * imports the row again with the importer, and only when the sale has nothing of its own in Operix.
 * A cédula corrected in a row that kept its buyer's name is written on the buyer before anything else
 * (importBuyerFix.service.js). An emptied cell never clears what Operix has.
 * What cannot be applied safely is `manual`: it is explained and done by hand in Operix.
 */

const text = (value) => (isBlank(value) ? null : String(value).trim());
const digits = (value) => String(value ?? '').replace(/\D/g, '');
const empty = (value) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
const near = (a, b) => Math.abs((a || 0) - (b || 0)) < 1;
const money = (value) => (value ? `$ ${Math.round(value).toLocaleString('es-CO')}` : '');
const showDay = (day) => (day ? day.split('-').reverse().join('/') : '');
const capital = (value) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : '');
// The names the importer gives a buyer whose row has none
const PLACEHOLDER_NAME = /^CLIENTE_(REF|CEDULA)_/;
// The cédula the importer looks a buyer up by: the one of the row, or the one it makes up for a row without it
const importerIdOf = ({ writtenId, unit, row }) => writtenId || `SIN_CEDULA_${unit.reference || unit.nomenclature || row}`;
// Both sides are read clean: a photo or a buyer from before the types may have the number as it was written
const realId = (idNumber) => (idNumber && !isPlaceholderId(idNumber) ? cleanDocumentNumber(idNumber) : null);

// ---------------------------------------------------------------- the columns that are compared

const KINDS = {
  text: { parse: text, stored: text, same: (a, b) => plain(a) === plain(b), show: (v) => v || '' },
  email: { parse: text, stored: text, same: (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase(), show: (v) => v || '' },
  money: { parse: (v) => parseNumStringWithLocalization(v) || null, stored: (v) => v || null, same: near, show: money },
  number: { parse: (v) => parseNumStringWithLocalization(v) || null, stored: (v) => v || null, same: (a, b) => Math.abs(a - b) < 0.005, show: (v) => (v ? String(v) : '') },
  int: { parse: (v) => parseInt(v) || null, stored: (v) => v || null, same: (a, b) => a === b, show: (v) => (v ? String(v) : '') },
  day: {
    parse: (v) => { const date = parseExcelDate(v); return date ? bogotaDay(date) : null; },
    stored: (v) => (v ? bogotaDay(v) : null),
    same: (a, b) => a === b,
    show: showDay,
  },
};

/**
 * A column of the comparison. `read` gives its value in a row of the file; `current`, in Operix;
 * `same(fileValue, operixValue)` compares them; `write(value, ctx)` gives the update of its target
 * (client, contract or lot) and is null when the column cannot be changed alone (the payment plan).
 * `silent(row)` tells a row that says nothing of the column, whatever `read` gives: it is not compared.
 * `imported(row)` is what the importer saved when it differs from the cell, and `derived` marks a
 * column Operix fills by itself when the cell is empty. `key` is the field of the catalog
 * (data/portfolioFields.js) when it has one.
 */
const column = ({ key, label, group, target, path, headers, kind = 'text', ...custom }) => ({
  key,
  label,
  group,
  target,
  headers,
  read: (row) => KINDS[kind].parse(getValMulti(row, ...headers)),
  current: (ctx) => KINDS[kind].stored(ctx[target]?.[path]),
  same: KINDS[kind].same,
  show: KINDS[kind].show,
  write: group === 'plan' ? null : (value) => ({ [target]: { $set: { [path]: value } } }),
  ...custom,
});

/** A column of «Actualizar columnas» (columnUpdate.service.js), with its own reading and writing rules. */
const adopted = (source, { key, group }) => {
  const known = UPDATABLE_COLUMNS.find((c) => c.key === source);
  return {
    key,
    label: known.label,
    group,
    target: known.target,
    headers: known.headers,
    read: (row) => known.read(row)?.value ?? null,
    current: (ctx) => (ctx[known.target] ? known.current(ctx) : null),
    same: (a, b) => known.same(a, b),
    show: known.show,
    write: (value, { req }) => ({ [known.target]: known.write(value, { req }) }),
  };
};

const phonesOf = (client) => (client?.phones?.length ? client.phones : [client?.phone].filter(Boolean));

// A file exported from Operix brings what stands in for a missing name or cédula: it is not a datum of the buyer
const buyerNameOf = (row) => {
  const name = text(getValMulti(row, 'CLIENTE', 'NOMBRE'));
  return name && !PLACEHOLDER_NAME.test(name) ? name : null;
};

// The importer takes a row without a state as a signed sale. That is not something the file says: an emptied
// cell must not turn a reservation into a sale
export const STATE_HEADERS = ['ESTADO DEL LOTE', 'CONTRATOS', 'ESTADO CONTRATO', 'ESTADO'];
const withoutState = (row) => isBlank(getValMulti(row, ...STATE_HEADERS));
const contractStateOf = (row) => plain(parseSaleState(row).contractStatus) || null;
const lotStateOf = (row) => parseSaleState(row).lotStatus || null;

export const SYNC_COLUMNS = [
  // The buyer
  column({
    key: 'buyerName', label: 'Nombre', group: 'buyer', target: 'client', path: 'name', headers: ['CLIENTE', 'NOMBRE'],
    read: buyerNameOf,
    current: ({ client }) => (!client?.name || PLACEHOLDER_NAME.test(client.name) ? null : client.name),
  }),
  {
    key: 'phone1',
    label: 'Teléfonos',
    group: 'buyer',
    target: 'client',
    headers: ['TELEFONO N1', 'TELEFONO N2', 'TELEFONO'],
    read: (row) => clientDataOf(row).phones,
    current: ({ client }) => phonesOf(client),
    same: (a, b) => a.map(digits).join('|') === b.map(digits).join('|'),
    show: (value) => (value || []).join(' · '),
    write: (value) => ({ client: { $set: { phones: value, phone: value[0] } } }),
  },
  column({ key: 'email', label: 'Correo', group: 'buyer', target: 'client', path: 'email', kind: 'email', headers: ['CORREO ELECTRONICO', 'Correo electrónico'] }),
  column({ key: 'address', label: 'Dirección', group: 'buyer', target: 'client', path: 'address', headers: ['DIRECCION', 'Dirección'] }),
  column({
    key: 'documentType', label: 'Tipo de documento', group: 'buyer', target: 'client', path: 'documentType', headers: DOCUMENT_TYPE_HEADERS,
    read: (row) => buyerDocumentOf(row).documentType,
    silent: (row) => !buyerDocumentOf(row).written,
    current: ({ client }) => (client ? documentTypeOf(client) : null),
    show: (value) => documentTypeName({ documentType: value }),
  }),
  column({ key: 'idPlace', label: 'Lugar de expedición', group: 'buyer', target: 'client', path: 'expeditionPlace', headers: ['Lugar de expedición', 'LUGAR DE EXPEDICIÓN'] }),
  column({
    key: 'behavior', label: 'Comportamiento', group: 'buyer', target: 'client', path: 'behavior', headers: ['COMPORTAMIENTO CLIENTE', 'Comportamiento Cliente'],
    read: (row) => parseBehavior(getValMulti(row, 'COMPORTAMIENTO CLIENTE', 'Comportamiento Cliente')) ?? null,
  }),
  // The contract
  column({ key: 'notes', label: 'Observaciones', group: 'contract', target: 'contract', path: 'observations', headers: ['OBSERVACIONES'] }),
  column({ key: 'legal', label: 'Proceso jurídico', group: 'contract', target: 'contract', path: 'juridicalRequirement', headers: ['REQUERIMIENTO JURIDICO', 'Proceso Juridico'] }),
  column({ key: 'negotiation', label: 'Negociación', group: 'contract', target: 'contract', path: 'negotiation', headers: ['NEGOCIACION', 'NEGOCIACIÓN'] }),
  column({ key: 'appendix', label: 'Otrosí', group: 'contract', target: 'contract', path: 'appendix', headers: ['OTRO SI'] }),
  column({ key: 'bonus', label: 'Bono', group: 'contract', target: 'contract', path: 'bonus', headers: ['BONO'] }),
  column({ key: 'bonusValue', label: 'Valor del bono', group: 'contract', target: 'contract', path: 'bonusValue', kind: 'money', headers: ['VALOR BONO'] }),
  column({ key: 'siigo2024', label: 'Recaudado Siigo 2024', group: 'contract', target: 'contract', path: 'recaudadoSiigo2024', kind: 'money', headers: ['RECAUDO REPORTADO EN SIIGO 2024', 'RECAUDADO SIIGO 2024'] }),
  column({ key: 'siigo2025', label: 'Recaudado Siigo 2025', group: 'contract', target: 'contract', path: 'recaudadoSiigo2025', kind: 'money', headers: ['RECAUDO REPORTADO EN SIIGO 2025', 'RECAUDADO SIIGO 2025'] }),
  column({ key: 'advisorName', label: 'Asesor', group: 'contract', target: 'contract', path: 'commercial', headers: ['COMERCIAL', 'ASESOR'] }),
  adopted('legalStatus', { key: 'signed', group: 'contract' }),
  adopted('pazYSalvo', { key: 'clearance', group: 'contract' }),
  // The unit
  column({ key: 'area', label: 'Área', group: 'unit', target: 'lot', path: 'area', kind: 'number', headers: ['METROS 2', 'AREA TOTAL'] }),
  column({
    key: 'listPrice', label: 'Precio de lista', group: 'unit', target: 'lot', path: 'price', kind: 'money', headers: ['PRECIO LOTE'],
    // Without a list price the importer keeps the value of the sale as the unit's price
    imported: (row) => KINDS.money.parse(getVal(row, 'PRECIO LOTE')) || KINDS.money.parse(getValMulti(row, 'VALOR TOTAL', 'VALOR DEL CONTRATO')),
  }),
  // The payment plan: changing it means building the quotas of the sale again
  {
    key: 'unitState',
    label: 'Estado de la venta',
    group: 'plan',
    target: 'contract',
    headers: STATE_HEADERS,
    read: (row) => (withoutState(row) ? null : contractStateOf(row)),
    imported: contractStateOf,
    current: ({ contract }) => plain(contract?.status) || null,
    same: (a, b) => a === b,
    show: capital,
    write: null,
  },
  column({ key: 'contractDate', label: 'Fecha del contrato', group: 'plan', target: 'contract', path: 'contractDate', kind: 'day', headers: ['FECHA CONTRATO', 'FECHA CONTRATO (SELECCIONAR)'] }),
  column({ key: 'totalValue', label: 'Valor total', group: 'plan', target: 'contract', path: 'totalValue', kind: 'money', headers: ['VALOR DEL CONTRATO', 'VALOR TOTAL'] }),
  column({
    key: 'quotaCount', label: 'Número de cuotas', group: 'plan', target: 'contract', path: 'installmentsCount', kind: 'int', derived: true,
    headers: ['NO. CUOTAS', 'NUMERO DE CUOTAS', 'NUMERO CUOTAS', 'PLAZO CUOTAS'],
  }),
  column({ key: 'startDate', label: 'Fecha de inicio de cuotas', group: 'plan', target: 'contract', path: 'startDate', kind: 'day', headers: ['FECHA INICIO CUOTAS'] }),
  column({ key: 'quotaValue', label: 'Valor de la cuota', group: 'plan', target: 'contract', path: 'installmentValue', kind: 'money', headers: ['VALOR CUOTA'] }),
  column({ key: 'paymentDay', label: 'Día de pago', group: 'plan', target: 'contract', path: 'paymentDay', kind: 'int', headers: ['DIA DE PAGO'] }),
  column({
    key: 'initialCount', label: 'Cuotas de la inicial', group: 'plan', target: 'contract', path: 'initialQuotasCount', kind: 'int', derived: true,
    headers: ['# CUOTA INICIAL', 'NO. CUOTAS INICIAL', 'NUMERO DE CUOTAS INICIALES'],
    // Without a number of its own, the sale has the initial quotas the importer created: what the export says
    current: ({ contract, quotas }) => contract?.initialQuotasCount
      || [...(quotas?.values() || [])].filter((q) => q.type === 'inicial' && q.status !== QUOTA_CANCELLED).length || null,
  }),
];

const LOT_STATE = {
  key: 'unitState',
  label: 'Estado de la unidad',
  group: 'unit',
  target: 'lot',
  headers: STATE_HEADERS,
  read: (row) => (withoutState(row) ? null : lotStateOf(row)),
  imported: lotStateOf,
  current: ({ lot }) => lot?.status || null,
  same: (a, b) => a === b,
  show: capital,
  write: (value) => ({ lot: { $set: { status: value } } }),
};

// ---------------------------------------------------------------- reading the rows

export const QUOTA_HEADERS = [['inicial', /^cuota inicial (\d+)$/], ['normal', /^cuota\s*#?\s*(\d+)$/]];
const slotLabel = (slot) => {
  const [type, number] = slot.split(':');
  return type === 'inicial' ? `Cuota inicial ${number}` : `Cuota ${number}`;
};

/** What a row says was paid on each quota: Map('normal:3' → { amount, header, method }) */
const paymentsOf = (row) => {
  const keys = Object.keys(row);
  const paid = new Map();
  keys.forEach((key, i) => {
    const header = normalizeHeader(key);
    const [type, pattern] = QUOTA_HEADERS.find(([, p]) => p.test(header)) || [];
    if (!type) return;
    const amount = parseNumStringWithLocalization(row[key]);
    if (!(amount > 0)) return;
    const next = keys[i + 1];
    paid.set(`${type}:${Number(header.match(pattern)[1])}`, {
      amount, header: key, method: next && /METODO|PAGO/i.test(next) && !/CUOTA/i.test(next) ? text(row[next]) : null, methodHeader: next,
    });
  });
  return paid;
};

/** A row as the importer understands it: its unit, whether it is a sale and what was paid. null without a unit. */
export const readSyncRow = (row, propertyType, rowNum) => {
  const unit = parseIdentity(row, propertyType, rowNum);
  if (!unit) return null;
  const state = parseSaleState(row);
  const { idNumber: writtenId = null, documentType } = buyerDocumentOf(row);
  const cedula = realId(writtenId);
  const paid = paymentsOf(row);
  // As the importer: a sale is a unit with a state of sale and a buyer's cédula or payments
  const sale = !state.error && Boolean(state.contractStatus) && Boolean(writtenId || paid.size);
  // Only a signed sale has quotas: the payments of any other row are left out by the importer
  const signed = sale && String(state.contractStatus).toUpperCase() === 'FIRMADO';
  return {
    raw: row, row: rowNum, key: unit.unitKey || unit.lotKey, unit, label: unit.nomenclature, state, writtenId, cedula, documentType: cedula ? documentType : null, buyerName: buyerNameOf(row), sale, signed, payments: signed ? paid : new Map(),
  };
};

/** The normalized rows as the importer reads them from the workbook, in the same order */
export const importerRows = (normalized) => {
  const { workbook } = normalizedWorkbook(normalized);
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: null });
};

// ---------------------------------------------------------------- Operix today

const paidOn = (quota) => (quota.amountPaid > 0 ? quota.amountPaid : (quota.status === 'pagado' ? quota.value || 0 : 0));
const PLAN_KINDS = {
  extension: 'una prórroga', otrosi: 'un otrosí', recalculation: 'un recálculo del plan', deadline_change: 'un cambio de plazo', lot_transfer: 'un traspaso de unidad',
  refund_payment: 'una devolución', import_correction: 'una corrección de fechas',
};

/** What a sale has of its own in Operix: with any of it, its quotas are never built again from the file */
const movementsOf = (contract, quotas, ownPayments) => {
  const list = [];
  if (ownPayments > 0) list.push(ownPayments === 1 ? '1 pago registrado en Operix' : `${ownPayments} pagos registrados en Operix`);
  [...new Set((contract.planHistory || []).map((h) => PLAN_KINDS[h.kind]).filter(Boolean))].forEach((kind) => list.push(kind));
  if (contract.lotTransfers?.length && !list.includes(PLAN_KINDS.lot_transfer)) list.push(PLAN_KINDS.lot_transfer);
  if (quotas.some((q) => q.concept || q.status === QUOTA_CANCELLED)) list.push('cuotas creadas o anuladas en Operix');
  if (!contract.importedAt) list.push('su registro hecho en Operix y no en una importación');
  return list;
};

/** The project as it is today: lots, sales in force with their buyer and quotas, and what each sale has of its own */
export const loadOperix = async ({ tenantId, companyId, propertyType }) => {
  const [lots, contracts] = await Promise.all([
    // A deleted lot first: a live one with the same identity takes its place in the index
    Lot.find({ tenantId, companyId }).select('stage manzana tower floor lotNumber reference nomenclature propertyType unitKey status area price isDeleted')
      .sort({ isDeleted: -1 }).lean(),
    Contract.find({ tenantId, companyId })
      .select('lot client status contractDate negotiation appendix totalValue initialQuotasCount installmentsCount installmentValue paymentDay startDate bonus bonusValue recaudadoSiigo2024 recaudadoSiigo2025 '
        + 'commercial juridicalRequirement observations importedAt legalStatus pazYSalvo planHistory.kind lotTransfers.date')
      .populate('client', 'name documentType idNumber phone phones email address expeditionPlace behavior')
      .lean(),
  ]);
  const inForce = contracts.filter((c) => c.status !== CONTRACT_TERMINATED);
  const ids = inForce.map((c) => c._id);
  const [quotas, ownPayments] = await Promise.all([
    Quota.find({ contract: { $in: ids } }).select('contract type number value amountPaid status dueDate concept receiptUrl').lean(),
    PaymentAttempt.find({ companyId, contractId: { $in: ids }, source: { $ne: 'import' }, status: { $in: ['PENDIENTE', 'APROBADO'] } }).select('contractId').lean(),
  ]);
  const quotasOf = new Map();
  quotas.forEach((q) => quotasOf.set(String(q.contract), [...(quotasOf.get(String(q.contract)) || []), q]));
  const paymentsOfContract = new Map();
  ownPayments.forEach((p) => paymentsOfContract.set(String(p.contractId), (paymentsOfContract.get(String(p.contractId)) || 0) + 1));

  const contractsOf = new Map();
  contracts.forEach(({ client }) => client && contractsOf.set(String(client._id), (contractsOf.get(String(client._id)) || 0) + 1));

  const salesOf = new Map();
  const endedOf = new Map();
  contracts.forEach((contract) => {
    const lot = String(contract.lot);
    if (contract.status === CONTRACT_TERMINATED) {
      const id = realId(contract.client?.idNumber);
      if (id) endedOf.set(lot, new Set([...(endedOf.get(lot) || []), id]));
      return;
    }
    const list = quotasOf.get(String(contract._id)) || [];
    salesOf.set(lot, [...(salesOf.get(lot) || []), {
      contract,
      client: contract.client || null,
      buyerContracts: contract.client ? contractsOf.get(String(contract.client._id)) : 0,
      quotas: new Map(list.filter((q) => !q.concept).map((q) => [`${q.type}:${q.number}`, q])),
      movements: movementsOf(contract, list, paymentsOfContract.get(String(contract._id)) || 0),
    }]);
  });
  return { lotIndex: buildLotIndex(lots, propertyType), salesOf, endedOf, sales: inForce.length };
};

// ---------------------------------------------------------------- one unit

const MANUAL = {
  deleted: 'Esta unidad se eliminó en Operix. Si debe volver, créala de nuevo en Operix.',
  severalSales: 'Esta unidad tiene varios contratos vigentes en Operix. Revísala allá antes de sincronizarla.',
  ended: 'En Operix esta venta ya está terminada. Lo que cambió en la matriz no se aplica.',
  unitTaken: (status) => `En Operix la unidad está ${status} y no tiene un contrato vigente. Revísala allá antes de subir esta venta.`,
  saleGone: 'En la matriz esta unidad quedó sin venta y en Operix tiene un contrato vigente. Si el comprador desistió, termina el contrato desde su ficha.',
  buyerChanged: 'La matriz trae otra cédula y otro nombre para el comprador. Si es una corrección, cámbiala en la ficha del comprador; si la venta pasó a otra persona, haz la cesión desde el contrato.',
  otherBuyer: 'En Operix esta unidad tiene una venta vigente a otra persona. La venta de la matriz no se sube.',
  idAdded: 'La matriz ahora trae la cédula, pero el nombre no es el del comprador que tiene Operix. Revisa quién compró y escribe la cédula en su ficha.',
  emptied: (labels) => `La fila quedó sin ${labels.join(', ').toLowerCase()}. Complétala en la matriz para cambiar el plan de pagos.`,
  noPhoto: 'Operix no tiene la foto de esta unidad en una importación anterior: no se sabe cuál de los dos valores es el más reciente.',
  paymentConflict: 'En Operix esta cuota tiene otro valor pagado.',
  planOtherBuyer: 'La fila no trae la misma cédula que el comprador de esta venta en Operix. El plan de pagos se corrige desde el contrato.',
  planConflict: 'En Operix este dato del plan tiene otro valor. Se corrige desde el contrato.',
  plan: (movements) => (movements.length
    ? `Esta venta ya tiene ${movements.join(', ')}. El plan de pagos se corrige desde el contrato.`
    : 'Esta venta tiene datos cambiados en Operix. El plan de pagos se corrige desde el contrato.'),
};

const paymentsChanged = (next, base) => next.payments.size !== base.payments.size
  || [...next.payments].some(([slot, { amount }]) => !near(amount, base.payments.get(slot)?.amount));

const sameValue = (col, fileValue, other) => (empty(fileValue) && empty(other)) || (!empty(fileValue) && !empty(other) && col.same(fileValue, other));

/**
 * Compares one unit of the new file. Returns its changes (each with how it would be applied), what
 * Operix has that the file does not (`ahead`), and `protect`: why the row must never be imported
 * whole again («Todo otra vez»), or null.
 */
export const diffUnit = (next, base, { lot, sales = [], ended, twin }) => {
  const changes = [];
  const ahead = [];
  // What Operix has and the row no longer does: importing the row whole would clear it
  const emptied = [];
  const tags = new Set();
  const out = { key: next.key, unit: next.label, row: next.row, changes, ahead, tags, apply: null, protect: null };
  const add = (change) => { changes.push(change); if (change.group) tags.add(change.group); return change; };
  const manual = (id, label, note, extra = {}) => add({ id, label, status: 'manual', before: '', after: '', operix: '', note, whole: true, ...extra });
  const matrixChanged = (col) => !col.silent?.(next.raw) && (!base || !sameValue(col, col.read(next.raw), col.read(base.raw)));
  const rowChanged = () => !base || base.sale !== next.sale || base.cedula !== next.cedula || SYNC_COLUMNS.some(matrixChanged) || paymentsChanged(next, base);

  if (!lot) {
    out.apply = 'row';
    tags.add(next.sale ? 'sale' : 'unit');
    out.isNew = true;
    return out;
  }
  if (lot.isDeleted) {
    out.protect = 'La unidad se eliminó en Operix';
    if (rowChanged()) manual('deleted', 'Unidad', MANUAL.deleted);
    return out;
  }
  if (sales.length > 1 && !sales.some((s) => next.cedula && realId(s.client?.idNumber) === next.cedula)) {
    out.protect = 'Tiene varios contratos vigentes en Operix';
    if (rowChanged()) manual('severalSales', 'Venta', MANUAL.severalSales);
    return out;
  }
  const sale = sales.length > 1 ? sales.find((s) => realId(s.client?.idNumber) === next.cedula) : sales[0];
  const ctx = { lot, contract: sale?.contract, client: sale?.client, quotas: sale?.quotas };
  // The importer finds the sale of a row by its buyer: with another cédula (or none where Operix has one) it would
  // create a second buyer and a second contract on the unit, so that row never goes through it
  let rowFindsSale = !sale || importerIdOf(next) === cleanDocumentNumber(sale.client?.idNumber);
  out.ids = { lot: lot._id, contract: sale?.contract._id, client: sale?.client?._id };

  /** How the unit is applied, once every change is known */
  const finish = () => {
    const plan = changes.filter((c) => c.group === 'plan' && c.status === 'clean');
    const stuck = changes.some((c) => ['manual', 'conflict'].includes(c.status));
    const movements = sale?.movements || [];
    if (emptied.length) out.protect ||= `La fila quedó sin ${emptied.join(', ').toLowerCase()}`;
    if (plan.length) {
      if (!movements.length && !ahead.length && !stuck && rowFindsSale && !emptied.length) {
        // Nothing of its own in Operix: the row is imported again, whole, as the first time
        out.apply = 'row';
        return out;
      }
      let note = rowFindsSale || movements.length ? MANUAL.plan(movements) : MANUAL.planOtherBuyer;
      if (emptied.length && !movements.length) note = MANUAL.emptied(emptied);
      plan.forEach((c) => Object.assign(c, { status: 'manual', note }));
    }
    if (changes.some((c) => c.status === 'clean' || (c.status === 'conflict' && c.column?.write))) out.apply = 'parts';
    return out;
  };

  /** One column, three ways. Returns the change it adds, if any. */
  const compare = (col) => {
    if (col.silent?.(next.raw)) return null;
    const r = col.read(next.raw);
    const o = col.current(ctx);
    const show = (value) => (empty(value) ? '' : col.show(value));
    const entry = (status, b, extra = {}) => add({
      id: col.key, label: col.label, group: col.group, status, before: show(b), after: show(r), operix: show(o), column: col, value: r, ...extra,
    });
    if (!base) {
      if (empty(r) || sameValue(col, r, o)) return null;
      return entry(col.write ? 'conflict' : 'manual', null, { note: MANUAL.noPhoto });
    }
    const b = col.read(base.raw);
    const imported = col.imported ? col.imported(base.raw) : b;
    const untouched = sameValue(col, imported, o) || (empty(imported) && col.derived);
    if (sameValue(col, r, b)) {
      if (!untouched) ahead.push({ key: col.key, label: col.label, matrix: show(r), operix: show(o) });
      if (!untouched && empty(r) && !col.write) emptied.push(col.label);
      return null;
    }
    // An emptied cell never clears a datum in Operix
    if (empty(r)) {
      if (!empty(o)) emptied.push(col.label);
      return null;
    }
    if (sameValue(col, r, o)) return entry('match', b);
    if (untouched) return entry('clean', b);
    return col.write ? entry('conflict', b) : entry('manual', b, { note: MANUAL.planConflict });
  };

  if (!sale) {
    // No sale in force in Operix
    if (next.sale) {
      if (next.cedula && ended?.has(next.cedula)) {
        out.protect = 'La venta está terminada en Operix';
        if (rowChanged()) manual('ended', 'Venta', MANUAL.ended);
        return out;
      }
      const free = lot.status === 'disponible' || (base && !base.sale && base.state.lotStatus === lot.status);
      if (!free) {
        out.protect = `En Operix la unidad está ${lot.status}`;
        if (rowChanged()) manual('unitTaken', 'Venta', MANUAL.unitTaken(lot.status));
        return out;
      }
      out.apply = 'row';
      out.isNew = true;
      tags.add('sale');
      return out;
    }
    [LOT_STATE, ...SYNC_COLUMNS.filter((col) => col.target === 'lot')].forEach(compare);
  } else {
    const { contract, client, quotas, movements } = sale;
    if (movements.length) out.protect = `Tiene ${movements.join(', ')}`;
    else if (!rowFindsSale) out.protect = 'El comprador de la fila no es el de la venta en Operix';
    if (!next.sale) {
      out.protect ||= 'En Operix tiene un contrato vigente';
      // Sold in Operix and not in the file: the file did not change, unless it had the sale before
      if (base?.sale) manual('saleGone', 'Venta', MANUAL.saleGone);
      else if (base) SYNC_COLUMNS.filter((col) => col.target === 'lot').forEach(compare);
      return finish();
    }
    const operixId = realId(client?.idNumber);
    // The buyer's data are not compared: Operix is ahead, or the row's buyer gets a record of their own
    let skipBuyer = false;
    if (next.cedula && next.cedula !== operixId) {
      out.protect ||= operixId ? 'En Operix la venta vigente es de otra cédula' : 'El comprador no tiene cédula en Operix';
      if (base && base.cedula === next.cedula) {
        // The file says what it said: the buyer changed in Operix (a cession or a corrected cédula)
        skipBuyer = true;
        ahead.push({ key: 'buyerId', label: 'Cédula', matrix: next.cedula, operix: operixId || '' });
      } else {
        const change = { group: 'buyer', before: base?.cedula || '', after: next.cedula, operix: operixId || '' };
        const operixName = PLACEHOLDER_NAME.test(client?.name || '') ? '' : client?.name;
        const sameBuyer = couldBeSamePerson(operixName, next.buyerName);
        // The row kept its buyer: against the file it had, or against Operix when Operix had no cédula. A buyer
        // with another name in Operix is right only when several rows shared the cédula (two people, one record)
        const nameErased = !next.buyerName && Boolean(base?.buyerName);
        const kept = !nameErased && (operixId
          ? Boolean(base) && base.cedula === operixId && couldBeSamePerson(base.buyerName, next.buyerName) && (sameBuyer || sale.buyerContracts > 1)
          : sameBuyer);
        // Joining two records cannot be undone: the names must be the same, and the other one must keep its cédula
        const taken = twin && (twin.leaves || !isSamePerson(twin.name, next.buyerName));
        if (kept && !taken) {
          add({ id: 'buyerId', label: 'Cédula', status: 'clean', ...change });
          out.sameBuyer = sameBuyer;
          skipBuyer = !sameBuyer;
          // Written before the row is imported: from then on the importer finds its sale
          rowFindsSale = true;
        } else {
          let note = MANUAL.otherBuyer;
          if (kept) note = ID_TAKEN;
          else if (!operixId) note = MANUAL.idAdded;
          else if (base && base.cedula === operixId) note = MANUAL.buyerChanged;
          manual('buyerId', 'Cédula', note, change);
          if (operixId) return finish();
          // Someone else's name and phone are not written on this buyer either
          skipBuyer = !sameBuyer;
        }
      }
    }
    SYNC_COLUMNS.filter((col) => !(skipBuyer && col.group === 'buyer') && ctx[col.target]).forEach(compare);

    // Payments, quota by quota, as the importer leaves them: what a quota received above its value is
    // a credit on the next quotas that owe something
    const nextPaid = paidAfterSpread(next.payments, quotas);
    const basePaid = base ? paidAfterSpread(base.payments, quotas) : null;
    const slots = new Set([...nextPaid.keys(), ...(basePaid ? basePaid.keys() : [])]);
    slots.forEach((slot) => {
      const r = nextPaid.get(slot) || 0;
      const b = basePaid ? basePaid.get(slot) || 0 : null;
      const quota = quotas.get(slot);
      const o = quota ? paidOn(quota) : 0;
      const entry = (group, status, extra = {}) => add({
        id: `pay:${slot}`, label: slotLabel(slot), group, status, before: money(b), after: money(r), operix: money(o), slot, ...extra,
      });
      if (b === null) {
        if (!near(r, o)) entry('payments', 'manual', { note: MANUAL.noPhoto });
        return;
      }
      if (near(r, b)) {
        if (!near(o, b)) ahead.push({ key: `pay:${slot}`, label: slotLabel(slot), matrix: money(r), operix: money(o) });
        return;
      }
      if (near(r, o)) { entry('payments', 'match'); return; }
      if (!near(o, b)) { entry('payments', 'manual', { note: MANUAL.paymentConflict }); return; }
      const open = quota && !quota.concept && ['pendiente', 'mora'].includes(quota.status);
      if (r > b && open && r - b <= (quota.value || 0) - o + 0.5) {
        entry('payments', 'clean', {
          payment: { quotaId: quota._id, amount: r - b, expected: quota.amountPaid || 0, method: next.payments.get(slot)?.method || null, contractId: contract._id },
        });
        return;
      }
      // A payment that got smaller, disappeared or does not fit the quota: the quotas must be built again
      entry('plan', 'clean');
    });
    // Paid in Operix on a quota neither file names
    quotas.forEach((quota, slot) => {
      if (!slots.has(slot) && paidOn(quota) > 0) ahead.push({ key: `pay:${slot}`, label: slotLabel(slot), matrix: '', operix: money(paidOn(quota)) });
    });
  }
  return finish();
};

// ---------------------------------------------------------------- the whole file

const bucketOf = (unit) => {
  if (unit.changes.some((c) => ['manual', 'conflict'].includes(c.status))) return 'careful';
  if (unit.isNew) return 'new';
  if (unit.changes.some((c) => c.status === 'clean')) return 'changed';
  return 'same';
};

const tokenOf = (unit) => crypto.createHash('sha1')
  .update(JSON.stringify([unit.apply, unit.changes.map((c) => [c.id, c.status, c.before, c.after, c.operix])]))
  .digest('hex').slice(0, 16);

// A lot finished in «Revisión de datos» imports its row alone and leaves its photo (importReview.controller.js, fixIssue)
const onlyFixedRows = async (companyId, photos) => {
  const fixed = await ImportIssue.find({ companyId, status: 'resolved', kind: { $nin: [ISSUE_KINDS.SHARED_ID, ISSUE_KINDS.WARNING] } }).select('file row').lean();
  if (photos > fixed.length || await ImportSync.exists({ companyId })) return false;
  const keyOf = (file, row) => `${file || ''}|${row || 2}`;
  const rows = new Set(fixed.map((issue) => keyOf(issue.file, issue.row)));
  return (await ImportSnapshot.find({ companyId }).select('file row').lean()).every((photo) => rows.has(keyOf(photo.file, photo.row)));
};

/** Whether a project is imported for the first time, synchronized with its last photo, or has data without a photo */
export const syncModeOf = async ({ tenantId, companyId }) => {
  const [photos, sales] = await Promise.all([
    ImportSnapshot.countDocuments({ companyId }),
    Contract.countDocuments({ tenantId, companyId, status: NOT_TERMINATED }),
  ]);
  const hasBase = photos > 0 && !(sales > 0 && await onlyFixedRows(companyId, photos));
  return { mode: hasBase ? 'sync' : sales > 0 ? 'baseline' : 'first', photos, sales };
};

/**
 * Compares the normalized file with the last photo and with Operix today. Reads only.
 * @returns {{ mode, units, same, gone, behind, base, rows }} `units` are the ones with something to
 * show (new, changed, careful), each with its internal changes; `rows` is every row read, by unit.
 */
export const diffImport = async ({ tenantId, companyId, propertyType, normalized }) => {
  const { mode, photos, sales } = await syncModeOf({ tenantId, companyId });
  if (mode === 'first') return { mode };
  const [operix, snapshots] = await Promise.all([
    loadOperix({ tenantId, companyId, propertyType }),
    ImportSnapshot.find({ companyId }).select('unitKey cells file row importedAt importedBy').lean(),
  ]);
  const photoOf = new Map(snapshots.map((s) => [s.unitKey, s]));
  const raws = importerRows(normalized);
  const rows = raws.map((raw, i) => readSyncRow(raw, propertyType, normalized.rows[i].row)).filter(Boolean);

  // Who already has each cédula of the file in the project
  const cedulas = [...new Set(rows.map((r) => r.cedula).filter(Boolean))];
  const twinOf = new Map((await Client.find({ tenantId, companyId, idNumber: { $in: cedulas } }).select('name idNumber').lean()).map((c) => [c.idNumber, c]));

  // A buyer whose own rows now say another cédula is not the owner of the one they have (two rows that swap them)
  rows.forEach((next) => {
    const lot = findLot(operix.lotIndex, next.unit);
    (lot ? operix.salesOf.get(String(lot._id)) || [] : []).forEach(({ client }) => {
      const twin = twinOf.get(cleanDocumentNumber(client?.idNumber));
      if (twin && next.cedula && next.cedula !== twin.idNumber) twin.leaves = true;
    });
  });

  const last = snapshots.reduce((latest, s) => (!latest || s.importedAt > latest.importedAt ? s : latest), null);
  const units = [];
  const behind = [];
  let same = 0;
  rows.forEach((next) => {
    const photo = photoOf.get(next.key);
    const base = photo ? readSyncRow(Object.fromEntries(photo.cells), propertyType, photo.row) : null;
    const lot = findLot(operix.lotIndex, next.unit);
    const unit = diffUnit(next, base, { lot, sales: lot ? operix.salesOf.get(String(lot._id)) : [], ended: lot ? operix.endedOf.get(String(lot._id)) : null, twin: twinOf.get(next.cedula) });
    Object.assign(unit, { next, base, lotId: lot?._id, bucket: bucketOf(unit) });
    unit.token = tokenOf(unit);
    unit.ahead.forEach((item) => behind.push({ unit: unit.unit, row: unit.row, ...item }));
    if (unit.bucket === 'same') same++;
    units.push(unit);
  });
  const seen = new Set(rows.map((r) => r.key));
  const gone = snapshots.filter((s) => !seen.has(s.unitKey)).map((s) => ({
    key: s.unitKey, unit: readSyncRow(Object.fromEntries(s.cells), propertyType, s.row)?.label || s.unitKey, row: s.row, file: s.file,
  }));
  return {
    mode,
    base: last ? { file: last.file || '', at: last.importedAt, by: last.importedBy?.name || '', units: photos } : null,
    sales,
    units,
    same,
    gone,
    behind,
  };
};

// ---------------------------------------------------------------- what the panel gets

const MAX_UNITS = 1500;
const MAX_LIST = 300;
const TAG_ORDER = ['sale', 'payments', 'buyer', 'contract', 'unit', 'plan'];

const changeView = ({ id, label, group, status, before, after, operix, note, column, whole }) => ({
  id, label, group: group || '', status, before, after, operix, note: note || '',
  // A conflict of a datum can be settled with the file; the rest only with what Operix has
  canUseFile: status === 'conflict' && Boolean(column?.write),
  whole: Boolean(whole),
});

/** The comparison as the panel shows it; `titles` gives the title of each column in the client's file */
export const diffView = (diff, { titles = {} } = {}) => {
  if (diff.mode === 'first') return { mode: 'first' };
  const whole = diff.units.filter((u) => !u.protect);
  // «Todo otra vez»: the rows it would import again, the ones it never touches and what it would overwrite
  const all = {
    rows: whole.length,
    protected: diff.units.filter((u) => u.protect).slice(0, MAX_LIST).map((u) => ({ unit: u.unit, row: u.row, why: u.protect })),
    protectedCount: diff.units.length - whole.length,
    overwrites: whole.reduce((sum, u) => sum + u.ahead.length, 0),
  };
  if (diff.mode === 'baseline') return { mode: 'baseline', sales: diff.sales, all };
  const listed = diff.units.filter((u) => u.bucket !== 'same');
  const count = (bucket) => listed.filter((u) => u.bucket === bucket).length;
  return {
    mode: 'sync',
    base: diff.base,
    counts: { new: count('new'), changed: count('changed'), careful: count('careful'), same: diff.same, gone: diff.gone.length, behind: diff.behind.length },
    units: listed.slice(0, MAX_UNITS).map((u) => ({
      key: u.key,
      unit: u.unit,
      row: u.row,
      bucket: u.bucket,
      tags: TAG_ORDER.filter((tag) => u.tags.has(tag)),
      apply: u.apply,
      token: u.token,
      sale: u.next.sale,
      changes: u.changes.map(changeView),
    })),
    cut: listed.length > MAX_UNITS,
    gone: diff.gone.slice(0, MAX_LIST),
    behind: diff.behind.slice(0, MAX_LIST).map((item) => ({ ...item, column: titles[item.key] || '' })),
    all,
  };
};
