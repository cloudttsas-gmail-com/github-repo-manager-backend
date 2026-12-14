export const roundMoney = (value) => {
  if (value === undefined || value === null || isNaN(value)) return 0;
  return Math.round(Number(value) / 1000) * 1000;
};

/**
 * A number read from a spreadsheet cell, never rounded. A numeric cell passes through untouched
 * (29999999.4 stays 29999999.4). Text is read the Colombian way: dots and commas between groups of
 * three digits are thousands separators («$ 1.250.000», «1,250,000»), and a comma or dot followed by
 * one or two final digits is the decimal mark («29.999.999,4», «12,5», «29999999.4»).
 */
export const parseNumStringWithLocalization = (val) => {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined || val === '') return 0;

  let s = val.toString().trim().replace(/[$\s]/g, '');
  const negative = /^-/.test(s);
  s = s.replace(/^-/, '');

  // A separator followed by one or two digits at the end is the decimal mark
  const decimal = s.match(/^([\d.,]*?)[.,](\d{1,2})$/);
  let integerPart = s;
  let fraction = '';
  if (decimal) {
    [, integerPart, fraction] = decimal;
  }
  integerPart = integerPart.replace(/[.,]/g, '');
  if (!/^\d*$/.test(integerPart) || (!integerPart && !fraction)) {
    // Text around the number («100 m2»): the leading number with every separator dropped, as before
    const legacy = parseFloat(s.replace(/[.,]/g, ''));
    return isNaN(legacy) ? 0 : (negative ? -legacy : legacy);
  }

  const result = parseFloat(`${integerPart || '0'}${fraction ? `.${fraction}` : ''}`);
  if (isNaN(result)) return 0;
  return negative ? -result : result;
};

/**
 * Parses a payment amount sent by a form. Returns the number when it is finite and
 * greater than 0, or null otherwise, so a negative, zero or non-numeric amount is
 * rejected instead of being taken as the full quota value.
 */
export const parsePositiveAmount = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(String(val).trim());
  return Number.isFinite(n) && n > 0 ? n : null;
};
