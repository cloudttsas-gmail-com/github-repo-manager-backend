import { parseExcelDate } from '../src/utils/date.js';

// Spreadsheet dates are calendar days: a date cell, a «DD/MM/YYYY» text and an Excel serial of the same day
// are stored as the same instant (noon in Bogotá), so the day never shifts back in Colombia.
describe('parseExcelDate', () => {
  const NOON_BOGOTA = '2025-01-10T17:00:00.000Z';
  const bogotaDay = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

  it('stores a «DD/MM/YYYY» text at noon in Bogotá', () => {
    expect(parseExcelDate('10/01/2025').toISOString()).toBe(NOON_BOGOTA);
    expect(parseExcelDate('10-01-25').toISOString()).toBe(NOON_BOGOTA);
  });

  it('takes a date cell as its calendar day, whatever clock read the file', () => {
    // SheetJS (cellDates): midnight UTC on a UTC server, or a few seconds off on a Bogotá clock
    for (const iso of ['2025-01-10T00:00:00.000Z', '2025-01-09T23:59:59.999Z', '2025-01-10T05:00:16.000Z']) {
      const d = parseExcelDate(new Date(iso));
      expect(d.toISOString()).toBe(NOON_BOGOTA);
      expect(bogotaDay(d)).toBe('2025-01-10');
    }
  });

  it('takes an Excel serial as its day, with or without a time', () => {
    expect(parseExcelDate(45667).toISOString()).toBe(NOON_BOGOTA);
    expect(parseExcelDate(45667.75).toISOString()).toBe(NOON_BOGOTA);
  });

  it('an ISO day text is the same day too', () => {
    expect(parseExcelDate('2025-01-10').toISOString()).toBe(NOON_BOGOTA);
  });

  it('empty or invalid values give null', () => {
    expect(parseExcelDate('')).toBeNull();
    expect(parseExcelDate('31/02/2025')).toBeNull();
    expect(parseExcelDate(new Date('x'))).toBeNull();
  });
});
