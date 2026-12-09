import UsuryRate from '../models/UsuryRate.js';
import { parseBusinessDate } from '../utils/dates.js';

/**
 * The usury rate, taken every day from the open dataset of the Superfinanciera on datos.gov.co
 * (pare-7x5i, modality «CONSUMO Y ORDINARIO»). Spec: planes/2026-12-08-intereses-financiacion-mora.md, 5.1.
 */

const DATASET_URL = 'https://www.datos.gov.co/resource/pare-7x5i.json';
const MODALITY = 'CONSUMO Y ORDINARIO';
const FIRST_LOAD_PERIODS = 24;
const DAILY_PERIODS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15 * 1000;

const round = (value, decimals) => Math.round(value * 10 ** decimals) / 10 ** decimals;

/** «19.51%» or «19,51 %» → 19.51; null when it is not a rate between 0 and 100. */
export const parseRate = (text) => {
  const value = Number(String(text ?? '').replace('%', '').replace(',', '.').trim());
  return String(text ?? '').trim() && Number.isFinite(value) && value > 0 && value < 100 ? value : null;
};

/** Usury is 1.5 × the IBC (Ley 45 de 1990 / Código de Comercio art. 884), with 2 decimals. */
export const usuryOf = (ibcEA) => round(ibcEA * 1.5, 2);

/** Monthly rate equivalent to an effective annual one, in percent: (1 + EA)^(1/12) − 1. */
export const monthlyRate = (ea) => round(((1 + ea / 100) ** (1 / 12) - 1) * 100, 4);

const datasetUrl = (limit) => {
  const params = new URLSearchParams({ modalidad: MODALITY, $order: 'vigencia_desde DESC', $limit: String(limit) });
  return `${DATASET_URL}?${params}`;
};

// "2026-12-01T00:00:00.000" → noon in Bogotá of that day
const periodDay = (value) => (/^\d{4}-\d{2}-\d{2}/.test(String(value || '')) ? parseBusinessDate(String(value).slice(0, 10), null) : null);

/** A dataset row as a UsuryRate, or null when it cannot be read. */
const fromRow = (row) => {
  const ibcEA = parseRate(row?.interes_bancario_corriente);
  const validFrom = periodDay(row?.vigencia_desde);
  const validTo = periodDay(row?.vigencia_hasta);
  if (!ibcEA || !validFrom || !validTo || validTo < validFrom) return null;
  return { validFrom, validTo, ibcEA, usuryEA: usuryOf(ibcEA), resolution: String(row.resolucion || '').trim(), source: 'datos.gov.co' };
};

/**
 * Brings the latest periods and saves the new ones (24 on the first load, then 3). Past periods are
 * never changed. Never throws: returns { added } or { added: 0, error }.
 */
export const syncUsury = async () => {
  try {
    const limit = (await UsuryRate.estimatedDocumentCount()) === 0 ? FIRST_LOAD_PERIODS : DAILY_PERIODS;
    const response = await fetch(datasetUrl(limit), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`datos.gov.co answered ${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('datos.gov.co did not answer a list');
    let added = 0;
    for (const rate of rows.map(fromRow).filter(Boolean)) {
      const result = await UsuryRate.updateOne(
        { validFrom: rate.validFrom },
        { $setOnInsert: { ...rate, fetchedAt: new Date() } },
        { upsert: true },
      );
      added += result.upsertedCount || 0;
    }
    return { added };
  } catch (error) {
    console.error('[USURY] The usury rate could not be updated:', error.message);
    return { added: 0, error: error.message };
  }
};

/** The period that contains a date, or null. */
export const usuryFor = (date = new Date()) => {
  const day = new Date(date);
  // Periods are stored at noon: widen by half a day on each side to cover the whole day
  return UsuryRate.findOne({
    validFrom: { $lte: new Date(day.getTime() + DAY_MS / 2) },
    validTo: { $gte: new Date(day.getTime() - DAY_MS / 2) },
  }).sort({ validFrom: -1 }).lean();
};

/**
 * The rate in force today. Without a period for today (the Superfinanciera has not published it),
 * the last known one with `stale: true` («por confirmar»).
 */
export const currentUsury = async (now = new Date()) => {
  const rate = await usuryFor(now);
  if (rate) return { rate, stale: false };
  const last = await UsuryRate.findOne({ validFrom: { $lte: now } }).sort({ validFrom: -1 }).lean();
  if (last) console.error(`[USURY] No usury rate for ${now.toISOString().slice(0, 10)}; using resolution ${last.resolution || '?'}`);
  return { rate: last, stale: true };
};

/** Updates the rate when the API starts and then once a day. */
export const startUsuryWorker = () => {
  if (process.env.NODE_ENV === 'test') return null;
  syncUsury();
  const timer = setInterval(syncUsury, DAY_MS);
  timer.unref?.();
  return timer;
};
