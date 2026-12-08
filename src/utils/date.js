/**
 * Helper to parse dates from Excel serial numbers or standard date strings/objects.
 * @param {any} val - Value to parse
 * @returns {Date|null}
 */
export const parseExcelDate = (val) => {
  if (!val) return null;
  if (val instanceof Date) return val;

  if (typeof val === 'number') {
    // Excel date serial number (days since 1900-01-01)
    return new Date(Math.round((val - 25569) * 86400 * 1000));
  }

  // Text dates are day first, as the export writes them (formatDateSmall): «10-04-26» is 10 April 2026.
  // Stored at noon in Bogotá so the day never shifts
  const dayFirst = String(val).trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (dayFirst) {
    const [, day, month, rawYear] = dayFirst.map(Number);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const d = new Date(Date.UTC(year, month - 1, day, 17));
    return d.getUTCDate() === day && d.getUTCMonth() === month - 1 ? d : null;
  }

  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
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
