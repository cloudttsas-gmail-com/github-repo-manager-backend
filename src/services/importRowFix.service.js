import Client from '../models/Client.js';
import Contract from '../models/Contract.js';
import Lot from '../models/Lot.js';
import AppError from '../utils/AppError.js';
import { parseExcelDate } from '../utils/date.js';
import { parseNumStringWithLocalization } from '../utils/math.js';
import { couldBeSamePerson } from '../utils/personName.js';
import { DOCUMENT_TYPE_HEADERS, normalizeHeader, plain } from '../utils/portfolioSheet.js';
import { TERMINABLE_STATUSES } from './contractTermination.service.js';
import { bogotaDay } from './statementSummary.service.js';
import { cleanDocumentNumber, documentProblem, parseDocumentType, readDocument } from '../utils/identityDocument.js';

/**
 * Finishing in Operix a lot whose row of the file did not get in complete: the row as it came is shown
 * as a form, and what the person writes replaces its cells before importing that row again.
 */

const NUMBER = (value) => parseNumStringWithLocalization(value) || null;
const WHOLE = (value) => parseInt(value, 10) || null;
const DAY = (value) => { const date = parseExcelDate(value); return date ? bogotaDay(date) : null; };
const TEXT = (value) => String(value).trim() || null;

// Each field of the form: how its cell is read and the headers it may come with (the first one is written)
const FIELDS = {
  state: { read: (value) => plain(value) || null, headers: ['ESTADO DEL LOTE'] },
  name: { read: TEXT, headers: ['NOMBRE', 'CLIENTE'] },
  documentType: { read: parseDocumentType, headers: DOCUMENT_TYPE_HEADERS },
  idNumber: { read: TEXT, headers: ['CEDULA'] },
  phone: { read: TEXT, headers: ['TELEFONO N1', 'TELÉFONO N1', 'TELEFONO', 'TELÉFONO'] },
  email: { read: TEXT, headers: ['CORREO ELECTRONICO', 'CORREO ELECTRÓNICO'] },
  contractDate: { read: DAY, headers: ['FECHA CONTRATO', 'FECHA CONTRATO (SELECCIONAR)'] },
  totalValue: { read: NUMBER, headers: ['VALOR TOTAL', 'VALOR DEL CONTRATO'] },
  installmentsCount: { read: WHOLE, headers: ['NUMERO DE CUOTAS', 'NO. CUOTAS', 'NUMERO CUOTAS', 'PLAZO CUOTAS'] },
  installmentValue: { read: NUMBER, headers: ['VALOR CUOTA'] },
  startDate: { read: DAY, headers: ['FECHA INICIO CUOTAS'] },
  paymentDay: { read: WHOLE, headers: ['DIA DE PAGO'] },
};
const isHeader = (header, names) => names.some((name) => normalizeHeader(name) === normalizeHeader(header));

const STATES = { vendido: 'Vendido', apartado: 'Apartado', disponible: 'Disponible' };
const LATEST_YEARS = [1990, 2100];

/** The form of a row: { state, name, idNumber, … }, null where the file had nothing it can read. */
export const rowFields = (rowData) => Object.fromEntries(Object.entries(FIELDS).map(([key, { read, headers }]) => {
  const cell = headers.map((name) => rowData.find(([header]) => isHeader(header, [name]))?.[1])
    .find((value) => value !== undefined && value !== null && value !== '');
  return [key, cell === undefined ? null : read(cell)];
}));

/** The form of a row with its document as it is kept: the type may be written next to the number */
export const rowFieldsOf = (rowData) => {
  const fields = rowFields(rowData);
  return { ...fields, ...(fields.idNumber && readDocument(fields.idNumber, fields.documentType)) };
};

/** The row of an issue; an issue without one (a lot that exists) starts with only its lot. */
export const rowOfIssue = async (issue) => {
  if (issue.rowData?.length) return issue.rowData;
  const lot = issue.lotId && await Lot.findOne({ _id: issue.lotId, companyId: issue.companyId }).lean();
  if (!lot) return null;
  return [
    ['ETAPA', lot.stage], ['MANZANA', lot.manzana], ['TORRE', lot.tower], ['PISO', lot.floor], ['LOTE', lot.lotNumber],
    ['REFERENCIA', lot.reference], ['NOMENCLATURA', lot.nomenclature], ['PRECIO LOTE', lot.price], ['VALOR TOTAL', lot.price],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '');
};

const amountOf = (value, label) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new AppError(`Escribe ${label}`, 400);
  return number;
};
const wholeOf = (value, max, label) => {
  const number = amountOf(value, label);
  if (!Number.isInteger(number) || number > max) throw new AppError(`Escribe ${label}`, 400);
  return number;
};
const dayOf = (value, label) => {
  const year = Number(String(value || '').slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) || !parseExcelDate(value) || year < LATEST_YEARS[0] || year > LATEST_YEARS[1]) throw new AppError(`Escribe ${label}`, 400);
  return value;
};

/** What the person wrote, checked. A lot that is not sold nor reserved needs nothing else. */
export const parseRowFix = (body = {}, { paid = 0 } = {}) => {
  const state = STATES[body.state] ? body.state : null;
  if (!state) throw new AppError('Elige si el lote está vendido, apartado o disponible', 400);
  if (paid > 0 && state !== 'vendido') throw new AppError('Este lote tiene pagos: solo se registran si queda vendido', 400);
  if (state === 'disponible') return { state };
  const write = (key) => (typeof body[key] === 'string' || typeof body[key] === 'number' ? String(body[key]).trim().slice(0, 150) : '');
  const [name, idNumber] = [write('name'), cleanDocumentNumber(write('idNumber'))];
  if (!name || !idNumber) throw new AppError('Escribe el nombre y el documento del comprador', 400);
  const problem = documentProblem(idNumber, write('documentType') || null);
  if (problem) throw new AppError(problem, 400);
  // Without a type, the one the row had still counts only for the number it came with
  const { documentType } = readDocument(idNumber, write('documentType'));
  const buyer = { state, name, documentType, idNumber, phone: write('phone') || null, email: write('email') || null };
  const given = (key) => body[key] !== undefined && body[key] !== null && body[key] !== '';
  if (state === 'apartado') {
    return { ...buyer, ...(given('totalValue') && { totalValue: amountOf(body.totalValue, 'el valor del contrato') }), ...(given('contractDate') && { contractDate: dayOf(body.contractDate, 'la fecha del contrato') }) };
  }
  return {
    ...buyer,
    contractDate: dayOf(body.contractDate, 'la fecha del contrato'),
    totalValue: amountOf(body.totalValue, 'el valor del contrato'),
    installmentsCount: wholeOf(body.installmentsCount, 600, 'cuántas cuotas tiene'),
    installmentValue: amountOf(body.installmentValue, 'el valor de la cuota'),
    startDate: dayOf(body.startDate, 'el inicio de las cuotas'),
    paymentDay: wholeOf(body.paymentDay, 31, 'el día de pago'),
  };
};

/** The row with the fields written: every other cell (payments, advisor, notes…) stays as it came. */
export const applyRowFix = (rowData, fields) => {
  const written = { ...fields, state: STATES[fields.state] };
  const replaced = Object.keys(written).flatMap((key) => FIELDS[key].headers);
  return [
    ...rowData.filter(([header]) => !isHeader(header, replaced)),
    ...Object.entries(written).filter(([, value]) => value !== null).map(([key, value]) => [FIELDS[key].headers[0], value]),
  ];
};

/**
 * Checks the fix against the project: the lot cannot be already sold to someone else, and a cédula that
 * exists must be the same person, whose data is kept (an import writes the row over the buyer's).
 */
export const completeFromProject = async (fields, { companyId, lotId }) => {
  const contract = lotId && await Contract.findOne({ companyId, lot: lotId, status: { $ne: 'TERMINADO' } }).populate('client', 'name idNumber').lean();
  // Importing a row replaces the quotas of its contract: never over a sale that is already running
  if (contract && (TERMINABLE_STATUSES.includes(contract.status) || cleanDocumentNumber(contract.client?.idNumber) !== fields.idNumber)) {
    throw new AppError(`Este lote ya tiene un contrato a nombre de ${contract.client?.name || 'otro comprador'}. Corrígelo desde ese contrato.`, 409);
  }
  if (!fields.idNumber) return [];
  const buyer = await Client.findOne({ companyId, idNumber: fields.idNumber }).lean();
  if (!buyer) return [];
  if (!couldBeSamePerson(buyer.name, fields.name)) {
    throw new AppError(`El documento ${fields.idNumber} ya es de ${buyer.name} en este proyecto. Revisa el número o el nombre.`, 409);
  }
  const kept = { name: buyer.name, documentType: buyer.documentType || fields.documentType, phone: fields.phone || buyer.phone || null, email: fields.email || buyer.email || null };
  Object.assign(fields, kept);
  const second = (buyer.phones || []).find((phone) => phone !== kept.phone);
  return [['TELEFONO N2', second], ['DIRECCION', buyer.address], ['LUGAR DE EXPEDICIÓN', buyer.expeditionPlace], ['COMPORTAMIENTO CLIENTE', buyer.behavior]]
    .filter(([, value]) => value);
};
