import { buildNomenclature, buildUnitKey, stripFieldPrefix } from './propertyIdentifier.js';
import { parseExcelDate } from './date.js';
import { parseNumStringWithLocalization } from './math.js';
import { readDocument, writtenDocumentType } from './identityDocument.js';

/**
 * Reading the rows of the plantilla de cobranza (portfolio sheet). Shared by the full import
 * (import.controller.js) and by «Actualizar columnas» (columnUpdate.service.js), so a row finds its
 * lot the same way in both.
 */

/** The portfolio is the first sheet; one with the contracts already terminated is never read. */
export const portfolioSheetName = ({ SheetNames }) => SheetNames.find((name) => String(name).trim().toUpperCase() !== 'DESISTIMIENTOS') || SheetNames[0];

export const normalizeHeader = (key) => String(key).toLowerCase().replace(/\s+/g, ' ').trim();
export const plain = (value) => String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The value of a column by its header (case and spacing ignored); exact header first, then «HEADER.1». */
export const getVal = (row, keyName) => {
  const keys = Object.keys(row);
  const targetClean = normalizeHeader(keyName);
  // Try exact match first to avoid "mixing" (e.g. LOTE vs LOTE.1)
  const exactKey = keys.find((k) => normalizeHeader(k) === targetClean);
  if (exactKey) return row[exactKey];
  // Fallback to startsWith for cases with suffixes like .1, .2
  const prefixKey = keys.find((k) => normalizeHeader(k).startsWith(`${targetClean}.`));
  return prefixKey ? row[prefixKey] : undefined;
};

/** The first non-empty value among several column names (aliases). */
export const getValMulti = (row, ...keys) => {
  for (const key of keys) {
    const val = getVal(row, key);
    if (val !== undefined && val !== null && val !== '') return val;
  }
  return undefined;
};

/** The titles of the column with the type of the buyer's document */
export const DOCUMENT_TYPE_HEADERS = ['TIPO DE DOCUMENTO', 'TIPO DOCUMENTO', 'TIPO DE CEDULA'];

/**
 * The buyer's document of a row: { idNumber, documentType, written }. `written` is the type the file
 * says, in its column or next to the number; null when the type only comes from the number.
 */
export const buyerDocumentOf = (row) => {
  const raw = getValMulti(row, 'CEDULA');
  if (raw === undefined || String(raw).trim() === '') return { idNumber: undefined, documentType: null, written: null };
  const typeCell = getValMulti(row, ...DOCUMENT_TYPE_HEADERS);
  return { ...readDocument(raw, typeCell), written: writtenDocumentType(raw, typeCell) };
};

export const isBlank = (value) => value === undefined || value === null || String(value).trim() === '';

/** Whether the sheet has the column (every row carries all the columns: defval null). */
export const hasColumn = (row, keyName) => getVal(row, keyName) !== undefined;

/** Money of every paid quota of the row, initial and regular. */
export const paidInRow = (row) => Object.keys(row).reduce((sum, k) => (
  /^cuota (inicial \d+|\s*#?\s*\d+)$/.test(normalizeHeader(k)) ? sum + (parseNumStringWithLocalization(row[k]) || 0) : sum), 0);

const YES = ['si', 's', 'x', 'yes', 'true', '1', 'firmado'];
const NO = ['no', 'n', 'false', '0', 'sin firmar'];
/** «Si» / «No» of a cell: true, false, or undefined when empty or unclear. */
export const yesNo = (value) => {
  const text = plain(value);
  if (!text) return undefined;
  if (YES.includes(text)) return true;
  if (NO.includes(text)) return false;
  return undefined;
};

const BEHAVIOR_WORDS = [[/^dispuest[oa]s?\b/, 'DISPUESTO'], [/^indecis[oa]s?\b/, 'INDECISO'], [/^evasiv[oa]s?\b/, 'EVASIVO']];
/**
 * COMPORTAMIENTO CLIENTE as Operix filters and counts it: «Dispuesto a pagar» is DISPUESTO, «Indeciso o
 * sin flujo» INDECISO and «Evasivo - Conflictivo» EVASIVO. Any other text stays as written.
 */
export const parseBehavior = (value) => {
  if (isBlank(value)) return undefined;
  const text = plain(value);
  return BEHAVIOR_WORDS.find(([word]) => word.test(text))?.[1] || String(value).trim();
};

/** «PAZ Y SALVO» (the text itself or Si/No) and FECHA PAZ Y SALVO; undefined when the row says nothing. */
export const parsePazYSalvo = (row) => {
  const raw = getVal(row, 'PAZ Y SALVO');
  const date = parseExcelDate(getVal(row, 'FECHA PAZ Y SALVO'));
  if (isBlank(raw)) return date ? { pazYSalvo: { issued: true, date } } : {};
  const text = plain(raw);
  const answer = text.includes('paz y salvo') ? true : yesNo(raw);
  if (answer === undefined) return { warning: `PAZ Y SALVO «${String(raw).trim()}» no se entiende (usa PAZ Y SALVO, Si o No)` };
  return { pazYSalvo: answer ? { issued: true, ...(date ? { date } : {}) } : { issued: false } };
};

/** Lot identity of a row: unit key, reference and name, as the lots import builds them. null without a lot. */
export const parseIdentity = (row, companyPropertyType, rowNum) => {
  const stage = getVal(row, 'ETAPA')?.toString().trim() || 'Desconocida';
  // «Mz A» or «Lote 5» in the cell keep only «A» and «5»: the label is added when shown
  const manzana = stripFieldPrefix(getValMulti(row, 'MANZANA', 'Manzana', 'Block', 'block', 'Manzana (Block)'), 'manzana') || undefined;
  const tower = stripFieldPrefix(getValMulti(row, 'TORRE', 'Torre', 'tower', 'BLOQUE', 'Bloque', 'EDIFICIO', 'Edificio'), 'tower') || undefined;
  const floor = stripFieldPrefix(getValMulti(row, 'PISO', 'Piso', 'floor', 'NIVEL', 'Nivel'), 'floor') || undefined;
  const lotNumber = stripFieldPrefix(getValMulti(
    row,
    'LOTE', 'Lote', 'CASA', 'Casa', 'APARTAMENTO', 'Apartamento', 'APTO', 'Apto', 'LOCAL', 'Local', 'UNIDAD', 'Unidad', 'Número',
  ), 'unit') || 'N/A';
  const referenceInput = getValMulti(row, 'REFERENCIA', 'Referencia')?.toString().trim() || undefined;
  const nomenclatureInput = getValMulti(row, 'NOMENCLATURA', 'Nomenclatura')?.toString() || undefined;
  if ((!lotNumber || lotNumber === 'N/A') && !referenceInput) return null;

  const identity = { stage, manzana, tower, floor, lotNumber };
  const unitKey = buildUnitKey(companyPropertyType, identity);
  // Same name as a lot created by hand or with the lots import: «Etapa 1 - Mz A - Lote 5»
  const nomenclature = nomenclatureInput || buildNomenclature(companyPropertyType, identity);
  const reference = referenceInput || (companyPropertyType === 'lotes' ? `MZ_${manzana || '0'}_LT_${lotNumber}` : unitKey);
  // Identification is by combination of reference and nomenclature
  const lotKey = `${String(reference || '').trim().toLowerCase()}|${String(nomenclature || '').trim().toLowerCase()}`;
  return { ...identity, unitKey, nomenclature, reference, lotKey, rowNum };
};

/**
 * Index of the project's lots to find the lot of a row: by «reference|nomenclature» and by unit key,
 * as the import identifies them.
 */
export const buildLotIndex = (lots, companyPropertyType) => {
  const index = new Map();
  lots.forEach((l) => {
    const ref = (l.reference || '').toString().trim().toLowerCase();
    const nom = (l.nomenclature || '').toString().trim().toLowerCase();
    index.set(`${ref}|${nom}`, l);
    index.set(buildUnitKey(l.propertyType || companyPropertyType, {
      stage: l.stage,
      manzana: l.manzana,
      tower: l.tower,
      floor: l.floor,
      lotNumber: l.lotNumber,
    }), l);
  });
  return index;
};

/** The lot of a row's identity (parseIdentity) in an index of buildLotIndex: unit key first. */
export const findLot = (index, unit) => index.get(unit.unitKey) || index.get(unit.lotKey);
