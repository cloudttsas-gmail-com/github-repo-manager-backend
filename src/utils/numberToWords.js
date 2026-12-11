/**
 * Spanish words for what a contract writes out: amounts in pesos, counts, percentages, clause
 * numbers (PRIMERA, DÉCIMA SEGUNDA…) and the signing date. Upper case like the contract models;
 * the count helpers return lower case («veinticuatro (24)»).
 */

const UNITS = ['', 'UNO', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE'];
const TEENS = ['DIEZ', 'ONCE', 'DOCE', 'TRECE', 'CATORCE', 'QUINCE', 'DIECISÉIS', 'DIECISIETE', 'DIECIOCHO', 'DIECINUEVE'];
const TWENTIES = ['VEINTE', 'VEINTIUNO', 'VEINTIDÓS', 'VEINTITRÉS', 'VEINTICUATRO', 'VEINTICINCO', 'VEINTISÉIS', 'VEINTISIETE', 'VEINTIOCHO', 'VEINTINUEVE'];
const TENS = ['', '', '', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
const HUNDREDS = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

// «UNO» becomes «UN» before a noun or MIL/MILLONES (VEINTIÚN MIL, UN PESO)
const apocopate = (words) => words.replace(/VEINTIUNO$/, 'VEINTIÚN').replace(/UNO$/, 'UN');

const belowHundred = (n) => {
  if (n < 10) return UNITS[n];
  if (n < 20) return TEENS[n - 10];
  if (n < 30) return TWENTIES[n - 20];
  const unit = n % 10;
  return unit ? `${TENS[Math.floor(n / 10)]} Y ${UNITS[unit]}` : TENS[n / 10];
};

const belowThousand = (n) => {
  if (n === 100) return 'CIEN';
  const hundred = Math.floor(n / 100);
  const rest = n % 100;
  return [HUNDREDS[hundred], rest ? belowHundred(rest) : ''].filter(Boolean).join(' ');
};

const belowMillion = (n) => {
  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;
  const head = thousands === 0 ? '' : thousands === 1 ? 'MIL' : `${apocopate(belowThousand(thousands))} MIL`;
  return [head, rest ? belowThousand(rest) : ''].filter(Boolean).join(' ');
};

/** 1234 → «MIL DOSCIENTOS TREINTA Y CUATRO». Whole numbers from 0 up to 999 999 999 999. */
export const numberToWords = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 999999999999) throw new RangeError(`No se puede escribir en letras: ${value}`);
  if (n === 0) return 'CERO';
  const millions = Math.floor(n / 1000000);
  const rest = n % 1000000;
  const head = millions === 0 ? '' : millions === 1 ? 'UN MILLÓN' : `${apocopate(belowMillion(millions))} MILLONES`;
  return [head, rest ? belowMillion(rest) : ''].filter(Boolean).join(' ');
};

/** Rounded to the peso: «DOSCIENTOS CINCUENTA MILLONES DE PESOS M/CTE», «UN PESO M/CTE». */
export const pesosInWords = (value) => {
  const n = Math.round(Number(value) || 0);
  if (n === 1) return 'UN PESO M/CTE';
  const words = apocopate(numberToWords(n));
  const of = n > 0 && n % 1000000 === 0 ? ' DE' : '';
  return `${words}${of} PESOS M/CTE`;
};

const lower = (text) => text.toLocaleLowerCase('es-CO');

/** 24 → «veinticuatro (24)»; `apocope` for a following noun: «veintiún (21) días». */
export const countWithWords = (value, { apocope = false } = {}) => {
  const n = Number(value);
  const words = numberToWords(n);
  return `${lower(apocope ? apocopate(words) : words)} (${n})`;
};

/** 20 → «veinte por ciento (20 %)»; 2.5 → «dos coma cinco por ciento (2,5 %)». */
export const percentWithWords = (value) => {
  const n = Number(value);
  const [whole, decimals] = String(n).split('.');
  const words = decimals
    ? `${lower(numberToWords(Number(whole)))} coma ${lower(numberToWords(Number(decimals)))}`
    : lower(numberToWords(n));
  return `${words} por ciento (${String(n).replace('.', ',')} %)`;
};

const ORDINAL_UNITS = ['', 'PRIMERA', 'SEGUNDA', 'TERCERA', 'CUARTA', 'QUINTA', 'SEXTA', 'SÉPTIMA', 'OCTAVA', 'NOVENA'];
const ORDINAL_TENS = ['', 'DÉCIMA', 'VIGÉSIMA', 'TRIGÉSIMA', 'CUADRAGÉSIMA', 'QUINCUAGÉSIMA', 'SEXAGÉSIMA', 'SEPTUAGÉSIMA', 'OCTOGÉSIMA', 'NONAGÉSIMA'];

/** Clause number as the contracts write it: 1 → PRIMERA, 12 → DÉCIMA SEGUNDA (1 to 99). */
export const clauseOrdinal = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new RangeError(`Número de cláusula fuera de rango: ${value}`);
  return [ORDINAL_TENS[Math.floor(n / 10)], ORDINAL_UNITS[n % 10]].filter(Boolean).join(' ');
};

export const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** YYYY-MM-DD of a date in Bogotá (a plain YYYY-MM-DD string is kept). */
export const calendarDay = (value) => {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
};

/** «a los once (11) días del mes de diciembre de dos mil veintiséis (2.026)», as the signing line reads. */
export const dateInWords = (value) => {
  const day = calendarDay(value);
  if (!day) return '';
  const [y, m, d] = day.split('-').map(Number);
  const dayPart = d === 1 ? 'al primer (1) día' : `a los ${countWithWords(d, { apocope: true }).replace(/ \(/, ' (')} días`;
  const year = `${lower(numberToWords(y))} (${y.toLocaleString('es-CO')})`;
  return `${dayPart} del mes de ${MONTHS[m - 1]} de ${year}`;
};

/** «11 de diciembre de 2026». */
export const longDate = (value) => {
  const day = calendarDay(value);
  if (!day) return '';
  const [y, m, d] = day.split('-').map(Number);
  return `${d} de ${MONTHS[m - 1]} de ${y}`;
};

/** «11/12/2026». */
export const shortDate = (value) => {
  const day = calendarDay(value);
  if (!day) return '';
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
};
