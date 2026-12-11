const DAY_MS = 86400 * 1000;
// Spreadsheet dates are calendar days, stored at noon in Bogotá (17:00 UTC) so the day never shifts
const calendarDay = (year, monthIndex, day) => new Date(Date.UTC(year, monthIndex, day, 17));

/**
 * A date from a spreadsheet cell: a date cell, an Excel serial or a text. Every form is taken as its
 * calendar day and stored the same way (noon in Bogotá), so a date cell, «10/01/2025» and the serial
 * 45667 give the same instant.
 * @param {any} val - Value to parse
 * @returns {Date|null}
 */
export const parseExcelDate = (val) => {
  if (val === null || val === undefined || val === '') return null;

  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    // SheetJS (cellDates) gives the day at midnight UTC, or a few seconds or hours off depending on the
    // clock that read the file (23:59:59.999 the day before, 05:00:16 in Bogotá): the nearest UTC day
    const day = new Date(Math.round(val.getTime() / DAY_MS) * DAY_MS);
    return calendarDay(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    // Excel serial: days since 1899-12-30; a fraction is the time of day
    const day = new Date(Math.floor(val + 1e-9 - 25569) * DAY_MS);
    return calendarDay(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  }

  const text = String(val).trim();
  // Text dates are day first, as the export writes them (formatDateSmall): «10-04-26» is 10 April 2026
  const dayFirst = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (dayFirst) {
    const [, day, month, rawYear] = dayFirst.map(Number);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const d = calendarDay(year, month - 1, day);
    return d.getUTCDate() === day && d.getUTCMonth() === month - 1 ? d : null;
  }

  // ISO day («2025-01-10», optionally with a time): its calendar day
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (iso) {
    const [, year, month, day] = iso.map(Number);
    const d = calendarDay(year, month - 1, day);
    return d.getUTCDate() === day && d.getUTCMonth() === month - 1 ? d : null;
  }

  const d = new Date(text);
  return isNaN(d.getTime()) ? null : d;
};

/** Number format of the date cells Operix writes in its spreadsheets (day first). */
export const EXCEL_DATE_FORMAT = 'dd/mm/yyyy';

/**
 * The Excel serial number (whole days since 1899-12-30) of the day a date falls on in Bogotá, for a
 * real date cell: Excel shows it with EXCEL_DATE_FORMAT and the import reads it back as the same day.
 * null without a valid date.
 */
export const excelDateSerial = (date) => {
  if (!date) return null;
  const d = new Date(date);
  if (isNaN(d.getTime())) return null;
  const [year, month, day] = d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86400000 + 25569;
};

/**
 * Format a Date object to DD-MM-YY string
 * @param {Date|string} date
 * @returns {string}
 */
export const formatDateSmall = (date) => {
  if (!date) return '';
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  const day = d.getDate().toString().padStart(2, '0');
  const month = (d.getMonth() + 1).toString().padStart(2, '0');
  const year = d.getFullYear().toString().slice(-2);
  return `${day}-${month}-${year}`;
};

/**
 * Validates if a string is a valid ISO date
 */
export const isValidISODate = (val) => {
  if (!val) return false;
  return !isNaN(Date.parse(val));
};
