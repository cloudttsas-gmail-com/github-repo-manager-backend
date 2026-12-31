import { portfolioFieldCatalog } from '../data/portfolioFields.js';
import { ISSUE_KINDS } from '../models/ImportIssue.js';
import ImportSnapshot from '../models/ImportSnapshot.js';
import Lot from '../models/Lot.js';
import { buildLotIndex, findLot } from '../utils/portfolioSheet.js';
import { normalizePropertyType } from '../utils/propertyIdentifier.js';
import { currentProfile } from './importProfile.service.js';
import { importReviewRows, rowProblems, ROW_LEVELS } from './importReviewRows.service.js';
import { readSyncRow } from './importSyncDiff.service.js';
import { TODO_LEVELS } from './importTodo.service.js';

/**
 * What is left to correct of an import («Revisión de datos»), told as what to change in the project's
 * own spreadsheet: the row, the unit and the column of each problem. The corrected spreadsheet goes
 * back through the import wizard, which only applies what changed. It has the shape of the list the
 * wizard gives (importTodo.service.js) and, like it, never a buyer's name, ID, phone or e-mail.
 */

const PLAN = ['totalValue', 'quotaCount', 'quotaValue', 'initialCount'];
const CONFIRM = 'Si está mal, corrígelo en tu archivo. Si está bien, no lo cambies: confírmalo en Revisión de datos con «Está bien así».';

/**
 * Each problem in the file: the columns it is corrected in (keys of data/portfolioFields.js), what
 * happens and what to do. `detail` marks the ones whose detail only has amounts, dates and numbers of
 * quotas: the others name people, so the row and the column are enough.
 */
export const IN_THE_FILE = {
  no_phone: { columns: ['phone1'], what: 'El comprador no tiene un celular válido: no recibe avisos.', todo: 'Escribe su celular de 10 dígitos.' },
  no_id: { columns: ['buyerId'], what: 'El comprador entró sin cédula: no recibe avisos.', todo: 'Escribe el número de su documento, sin puntos.' },
  no_value: { columns: ['totalValue'], detail: true, what: 'El contrato entró sin valor.', todo: 'Escribe el valor total del contrato.' },
  no_start_date: { columns: ['startDate'], detail: true, what: 'Operix no sabe desde cuándo se cobran las cuotas.', todo: 'Escribe la fecha de la primera cuota, como día/mes/año.' },
  zero_quota: { columns: ['quotaValue', 'quotaCount'], detail: true, what: 'Hay cuotas que quedaron en $ 0.', todo: 'Escribe el valor de la cuota y revisa el número de cuotas.' },
  sum_over: { columns: PLAN, detail: true, what: 'Las cuotas suman más que el valor del contrato.', todo: 'Corrige el valor total, el número de cuotas o su valor hasta que sumen lo mismo.' },
  sum_short: { columns: PLAN, detail: true, what: 'Las cuotas suman menos que el valor del contrato.', todo: 'Corrige el valor total, el número de cuotas o su valor hasta que sumen lo mismo.' },
  shared_id: { columns: ['buyerId', 'buyerName'], what: 'La misma cédula está con nombres distintos en varias filas.', todo: 'Escribe en cada fila la cédula de su comprador. Si es una sola persona, escribe el nombre igual en todas.' },
  same_name: { columns: ['buyerId'], what: 'El mismo nombre está con dos cédulas casi iguales: puede ser una sola persona.', todo: 'Escribe la cédula correcta en todas sus filas. Si son dos personas, confírmalo en Revisión de datos con «Está bien así».' },
  same_id: { columns: ['buyerId'], what: 'La cédula está en dos compradores de Operix.', todo: 'Se corrige en Operix: Revisión de datos › Unir compradores.' },
  heavy_arrears: { columns: ['startDate'], detail: true, what: 'La venta entró con más de 12 cuotas vencidas.', todo: `Revisa la fecha de inicio y los pagos de la fila. ${CONFIRM}` },
  future_date: { columns: ['contractDate'], detail: true, what: 'La fecha del contrato es posterior a la importación.', todo: CONFIRM },
  paid_ahead: { columns: ['startDate'], detail: true, what: 'Hay cuotas pagadas mucho antes de su vencimiento.', todo: `Revisa la fecha de inicio y los pagos de la fila. ${CONFIRM}` },
  big_quota: { columns: [], detail: true, what: 'Una cuota es mucho mayor que las demás: puede tener un dígito de más.', todo: `Revisa la columna de esa cuota. ${CONFIRM}` },
  over_paid: { columns: [], detail: true, what: 'Una cuota tiene pagado más de lo que vale.', todo: 'Revisa la columna de esa cuota. Si el comprador sí pagó de más, pasa el excedente a las siguientes cuotas desde el contrato en Operix.' },
  same_payment: { columns: [], detail: true, what: 'El mismo pago está en varios lotes del comprador.', todo: `Deja el pago solo en la fila que corresponde. ${CONFIRM}` },
  price_gap: { columns: ['totalValue', 'listPrice'], detail: true, what: 'El valor del contrato es muy distinto del precio de lista.', todo: CONFIRM },
  no_advisor: { columns: ['advisorName', 'advisorId'], what: 'La venta no tiene un asesor del equipo. No detiene los avisos.', todo: 'Escribe el asesor y su cédula en tu archivo y súbelo en Importar datos › Actualizar columnas.' },
  document_type: { columns: ['documentType', 'buyerId'], what: 'Está como cédula de ciudadanía y tiene 9 números. No detiene los avisos.', todo: 'Escribe el tipo en la columna TIPO DE DOCUMENTO (Pasaporte, NIT…) o corrige el número.' },
  no_email: { columns: ['email'], what: 'El comprador no tiene correo. No detiene los avisos.', todo: 'Escribe su correo, si lo tienes.' },
  [ISSUE_KINDS.AVAILABLE_WITH_PAYMENTS]: { columns: ['unitState'], detail: true, what: 'El lote está disponible y tiene pagos: no se registraron.', todo: 'Si se vendió, escribe el estado Vendido con los datos del comprador y del contrato. Si no, borra los pagos de la fila.' },
  [ISSUE_KINDS.RESERVED_WITH_PAYMENTS]: { columns: ['unitState'], detail: true, what: 'El lote está apartado y tiene pagos: no se registraron.', todo: 'Si ya se firmó, escribe el estado Vendido con los datos del contrato. Si no, borra los pagos de la fila.' },
  [ISSUE_KINDS.SOLD_WITHOUT_BUYER]: { columns: ['buyerId', 'buyerName'], detail: true, what: 'El lote quedó vendido, sin comprador ni contrato.', todo: 'Escribe la cédula, el nombre y los datos del contrato.' },
  [ISSUE_KINDS.ERROR]: { columns: [], detail: true, what: 'Operix no pudo guardar la fila.', todo: 'Corrige lo que dice cada fila.' },
  [ISSUE_KINDS.WARNING]: { columns: [], detail: true, what: 'La fila entró con un aviso.', todo: 'Revisa lo que dice cada fila. Si está bien, ciérralo en Revisión de datos.' },
};
// A warning of the importer may quote an advisor's cédula
const WITH_ID = /c[ée]dula/i;

/** Lot → where it is in the last file that brought it, and its row: { row, unit, file, cells } */
export const placesOf = async (company) => {
  const propertyType = normalizePropertyType(company.propertyType);
  const [lots, photos] = await Promise.all([
    Lot.find({ tenantId: company.tenantId, companyId: company._id }).select('stage manzana tower floor lotNumber reference nomenclature propertyType unitKey isDeleted').sort({ isDeleted: -1 }).lean(),
    ImportSnapshot.find({ companyId: company._id }).select('cells row file').lean(),
  ]);
  const index = buildLotIndex(lots, propertyType);
  const places = new Map();
  photos.forEach(({ cells, row, file }) => {
    const read = readSyncRow(Object.fromEntries(cells), propertyType, row);
    const lot = read && findLot(index, read.unit);
    if (lot) places.set(String(lot._id), { row, unit: read.label, file, cells });
  });
  return places;
};

/** The list of a project: { levels, groups, points }, as `todoWorkbook` writes it. */
export const reviewTodo = async (company) => {
  const [rows, places, profile] = await Promise.all([importReviewRows(company), placesOf(company), currentProfile({ tenantId: company.tenantId, companyId: company._id })]);
  const headers = new Map(portfolioFieldCatalog(company.propertyType).fields.map((field) => [field.key, field.header.trim()]));
  const titleOf = (key) => profile?.fields?.[key]?.header || headers.get(key);

  const labels = rowProblems(rows);
  const levels = ROW_LEVELS.map((level) => ({ level, ...TODO_LEVELS[level], groups: [] }));
  labels.forEach(({ key, level, label }) => {
    const { columns, detail, what, todo } = IN_THE_FILE[key];
    const entries = rows.flatMap((row) => {
      const place = places.get(String(row.lotId)) || {};
      const found = [...row.problems.filter((p) => p.key === key).map((p) => p.detail), ...row.issues.filter((i) => i.kind === key).map((i) => i.message)];
      return found.map((text) => ({
        row: place.row || 0, unit: place.unit || row.lot, column: columns.map(titleOf).join(' · '), detail: detail && !WITH_ID.test(text) ? text : '',
      }));
    }).sort((a, b) => a.row - b.row);
    levels.find((item) => item.level === level).groups.push({ kind: key, level, title: label, what, todo, count: entries.length, rows: entries });
  });
  const shown = levels.filter((level) => level.groups.length);
  shown.forEach((level, i) => level.groups.sort((a, b) => b.count - a.count).forEach((group, j) => { group.number = `${i + 1}.${j + 1}`; }));
  const groups = shown.flatMap((level) => level.groups);
  // The rows are the ones of the last file, when they all come from the same one
  const files = new Set([...places.values()].map((place) => place.file).filter(Boolean));
  return {
    levels: shown, groups, points: groups.reduce((sum, group) => sum + group.count, 0), file: files.size === 1 ? [...files][0] : company.importReview?.file || '',
  };
};
