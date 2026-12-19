import AppError from './AppError.js';

/**
 * Date-only strings ("2026-11-05") come from date pickers. Parsed as is they
 * become UTC midnight, which shows as the previous day in Colombia, so they are
 * stored at noon Bogotá time instead.
 */
export const parseBusinessDate = (value, fallback = new Date()) => {
  if (!value) return fallback;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T12:00:00-05:00`);
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
};

// ---------------------------------------------------------------- Bogotá periods
// Every figure that groups money by day or month (Inicio, reports, the advisor report) uses these,
// so a payment falls in the same month on every screen whatever the server's time zone.

const TIME_ZONE = 'America/Bogota';
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export const MONTH_NAMES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
/** A 'YYYY-MM' month as messages say it: '2027-01' → 'enero de 2027'. Anything else comes back as is. */
export const monthText = (period) => {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(period ?? ''));
  return match ? `${MONTH_NAMES[Number(match[2]) - 1].toLowerCase()} de ${match[1]}` : String(period ?? '');
};
/** «10 de enero de 2027» from '2027-01-10'; anything else as it is. */
export const longDate = (ymd) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd ?? ''));
  if (!match) return String(ymd ?? '');
  return `${Number(match[3])} de ${MONTH_NAMES[Number(match[2]) - 1].toLowerCase()} de ${match[1]}`;
};
const MONTH_SHORT = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEPT', 'OCT', 'NOV', 'DIC'];

/** YYYY-MM-DD of an instant in Bogotá. */
export const bogotaYmd = (date = new Date()) => new Date(date).toLocaleDateString('en-CA', { timeZone: TIME_ZONE })
  .replace(/^\d{1,3}(?=-)/, (y) => y.padStart(4, '0')); // a year under 1000 (a wrong imported date) keeps 4 digits

/** Midnight in Bogotá of a YYYY-MM-DD day. */
export const bogotaDayStart = (ymd) => new Date(`${ymd}T00:00:00-05:00`);

/**
 * The Bogotá month `offset` months away from the one `now` falls in: its start, the next month's
 * start (exclusive end), its year, its month (1-12) and its labels.
 */
export const bogotaMonth = (now = new Date(), offset = 0) => {
  const [year, month] = bogotaYmd(now).split('-').map(Number);
  const index = year * 12 + (month - 1) + offset;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const nextIndex = index + 1;
  const ny = Math.floor(nextIndex / 12);
  const nm = (nextIndex % 12) + 1;
  return {
    year: y,
    month: m,
    monthIndex: m - 1,
    start: bogotaDayStart(`${y}-${String(m).padStart(2, '0')}-01`),
    end: bogotaDayStart(`${ny}-${String(nm).padStart(2, '0')}-01`),
    name: MONTH_NAMES[m - 1],
    short: MONTH_SHORT[m - 1],
  };
};

/** The last `count` Bogotá months, oldest first, ending with the current one. */
export const lastBogotaMonths = (count, now = new Date()) => Array.from({ length: count }, (_, i) => bogotaMonth(now, i - (count - 1)));

/** The next `count` Bogotá months, starting with the current one. */
export const nextBogotaMonths = (count, now = new Date()) => Array.from({ length: count }, (_, i) => bogotaMonth(now, i));

const dayOf = (value) => {
  if (!value) return null;
  if (typeof value === 'string' && YMD.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : bogotaYmd(date);
};

/**
 * A period of Bogotá days as [start, end) instants. `from` and `to` are days (YYYY-MM-DD or a date)
 * and both are included; `period` (current_month, previous_month, last_quarter) applies when they
 * are missing. Throws a 400 on an invalid or inverted range.
 */
export const bogotaRange = ({ period, from, to } = {}, now = new Date()) => {
  const fromDay = dayOf(from);
  const toDay = dayOf(to);
  if (fromDay === undefined || toDay === undefined) {
    throw new AppError('Fecha inválida', 400);
  }
  let start;
  let end;
  if (fromDay || toDay) {
    const current = bogotaMonth(now);
    start = fromDay ? bogotaDayStart(fromDay) : current.start;
    // The last day counts whole: the range ends at the next day's midnight
    end = toDay ? new Date(bogotaDayStart(toDay).getTime() + 24 * 60 * 60 * 1000) : current.end;
  } else if (period === 'previous_month') {
    ({ start, end } = bogotaMonth(now, -1));
  } else if (period === 'last_quarter') {
    start = bogotaMonth(now, -3).start;
    end = bogotaMonth(now).end;
  } else {
    ({ start, end } = bogotaMonth(now));
  }
  if (end <= start) {
    throw new AppError('La fecha final no puede ser anterior a la inicial', 400);
  }
  return { start, end, lastInstant: new Date(end.getTime() - 1) };
};
