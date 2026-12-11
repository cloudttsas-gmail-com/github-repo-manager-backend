import { quotaPaidAmount, quotaPendingAmount, quotaLabel } from '../statementSummary.service.js';
import { calendarDay } from '../../utils/numberToWords.js';

/**
 * The contract's amortization table, built only from its stored quotas (never recalculated), so
 * the document always matches cartera.
 *
 * Money: each value is kept as stored; sums are made in cents (no float drift) and every total is
 * the exact sum of the stored values. Documents round each figure to the peso only to show it, so
 * when quotas carry cents a column may differ by a peso from the sum of the rounded rows.
 *
 * Variants:
 * - simple (Marbella): FECHA | VALOR | CUBRIMIENTO | TOTAL AÑO.
 * - interest: the same quotas split into capital, interest and balance at the contract's financing
 *   rate (`contract.interestPolicy.financing`). The financed value is the present value of the
 *   quotas at that rate, so capital + interest = each stored quota and the balance ends at 0.
 *   Without a financing method the table falls back to simple (`variantFallback`).
 *
 * Year totals («TOTAL AÑO»): `year_end` puts the sum of a calendar year (Bogotá) on its last quota;
 * `running` puts the accumulated total on every row; `none` leaves the column out.
 */

export const AMORTIZATION_VARIANTS = ['simple', 'interest'];
export const YEAR_TOTAL_MODES = ['year_end', 'running', 'none'];

const cents = (value) => Math.round((Number(value) || 0) * 100);
const fromCents = (value) => value / 100;
const byNumber = (a, b) => (a.number || 0) - (b.number || 0)
  || (a.dueDate ? new Date(a.dueDate).getTime() : 0) - (b.dueDate ? new Date(b.dueDate).getTime() : 0);

const yearOf = (date) => (date ? calendarDay(date).slice(0, 4) : null);

const monthlyRate = (financing) => {
  if (!financing) return null;
  if (['french', 'german'].includes(financing.method) && Number(financing.rateEA) > 0) {
    return (1 + Number(financing.rateEA) / 100) ** (1 / 12) - 1;
  }
  return null;
};

/** Capital share of each quota (in cents) at the contract's financing terms; null when there are none. */
const capitalShares = (rows, financing) => {
  if (financing?.method === 'flatOnQuota' && Number(financing.ratePerQuota) > 0) {
    const factor = 1 + Number(financing.ratePerQuota) / 100;
    return rows.map((row) => Math.round(row.valueCents / factor));
  }
  const i = monthlyRate(financing);
  if (i === null) return null;
  // Present value of the quotas: what was financed if each quota pays interest on the balance
  const financed = Math.round(rows.reduce((sum, row, k) => sum + row.valueCents / (1 + i) ** (k + 1), 0));
  let balance = financed;
  return rows.map((row, k) => {
    if (k === rows.length - 1) return balance;
    const interest = Math.round(balance * i);
    const capital = row.valueCents - interest;
    balance -= capital;
    return capital;
  });
};

/**
 * @param {object} contract  needs `interestPolicy` for the interest variant and `totalValue` to compare
 * @param {object[]} quotas  the contract's Quota records
 */
export const buildAmortization = ({ contract = {}, quotas = [], variant = 'simple', yearTotals = 'year_end' } = {}) => {
  const initialQuotas = quotas.filter((q) => q.type === 'inicial').sort(byNumber);
  const ordinaryQuotas = quotas.filter((q) => q.type !== 'inicial').sort(byNumber);

  const initial = initialQuotas.map((q) => {
    const paid = quotaPaidAmount(q);
    const pending = quotaPendingAmount(q);
    return {
      id: String(q._id || ''),
      number: q.number,
      label: quotaLabel(q),
      dueDate: q.dueDate || null,
      value: q.value || 0,
      paid,
      pending,
      state: pending === 0 ? 'pagada' : paid > 0 ? 'abonada' : 'pendiente',
      paymentDate: q.paymentDate || null,
      method: [q.paymentMethod, q.paymentBank].filter(Boolean).join(' – ') || null,
    };
  });
  const initialTotalCents = initialQuotas.reduce((sum, q) => sum + cents(q.value), 0);

  const rows = ordinaryQuotas.map((q, index) => ({
    id: String(q._id || ''),
    index: index + 1,
    number: q.number,
    label: `CUOTA N°${q.number ?? index + 1}`,
    dueDate: q.dueDate || null,
    value: q.value || 0,
    valueCents: cents(q.value),
    year: yearOf(q.dueDate),
  }));

  // TOTAL AÑO
  let running = 0;
  const yearSums = new Map();
  rows.forEach((row) => yearSums.set(row.year, (yearSums.get(row.year) || 0) + row.valueCents));
  rows.forEach((row, k) => {
    running += row.valueCents;
    row.runningTotal = fromCents(running);
    const lastOfYear = k === rows.length - 1 || rows[k + 1].year !== row.year;
    if (yearTotals === 'running') row.yearTotal = fromCents(running);
    else if (yearTotals === 'year_end') row.yearTotal = lastOfYear ? fromCents(yearSums.get(row.year)) : null;
    else row.yearTotal = null;
  });

  const totalCents = rows.reduce((sum, row) => sum + row.valueCents, 0);
  const financing = contract.interestPolicy?.financing;
  let effectiveVariant = AMORTIZATION_VARIANTS.includes(variant) ? variant : 'simple';
  let variantFallback = false;
  let financedCents = totalCents;
  if (effectiveVariant === 'interest') {
    const shares = rows.length ? capitalShares(rows, financing) : null;
    if (!shares) {
      effectiveVariant = 'simple';
      variantFallback = true;
    } else {
      financedCents = shares.reduce((sum, c) => sum + c, 0);
      let balance = financedCents;
      rows.forEach((row, k) => {
        balance -= shares[k];
        row.capital = fromCents(shares[k]);
        row.interest = fromCents(row.valueCents - shares[k]);
        row.balance = fromCents(balance);
      });
    }
  }
  rows.forEach((row) => { delete row.valueCents; });

  const totalValue = Number(contract.totalValue) || 0;
  const grandTotalCents = initialTotalCents + totalCents;
  const years = [...yearSums.entries()].map(([year, sum]) => ({ year, total: fromCents(sum) }));

  return {
    variant: effectiveVariant,
    variantFallback,
    yearTotals: YEAR_TOTAL_MODES.includes(yearTotals) ? yearTotals : 'year_end',
    months: rows.length,
    financed: fromCents(financedCents),
    rows,
    total: fromCents(totalCents),
    totalCapital: effectiveVariant === 'interest' ? fromCents(financedCents) : undefined,
    totalInterest: effectiveVariant === 'interest' ? fromCents(totalCents - financedCents) : undefined,
    years,
    initial,
    initialTotal: fromCents(initialTotalCents),
    grandTotal: fromCents(grandTotalCents),
    // The quotas must add up to the contract value; a document is still produced, with a warning
    matchesContractValue: totalValue === 0 || Math.abs(grandTotalCents - cents(totalValue)) < 100,
    financing: effectiveVariant === 'interest' ? { method: financing.method, rateEA: financing.rateEA ?? null, ratePerQuota: financing.ratePerQuota ?? null } : null,
  };
};
