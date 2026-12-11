import { pesosInWords, shortDate, longDate } from '../../utils/numberToWords.js';

/**
 * Document blocks shared by the Word and PDF renderers. One model, two outputs, so both files
 * always say the same:
 *   { type: 'title', text }
 *   { type: 'paragraph', runs: [{ text, bold, italic }], align: 'justify' | 'center' | 'left' }
 *   { type: 'list', ordered, items: [runs] }
 *   { type: 'table', widths: [percent], rows: [{ header, cells: [{ runs, colSpan, align, shade }] }] }
 *   { type: 'signatures', parties: [{ heading, lines: [text] }] }
 */

export const run = (text, style = {}) => ({ text: String(text ?? ''), ...style });
export const bold = (text) => run(text, { bold: true });
export const paragraph = (runs, extra = {}) => ({ type: 'paragraph', runs: Array.isArray(runs) ? runs : [run(runs)], align: 'justify', ...extra });
const cell = (text, extra = {}) => ({ runs: [run(text, extra.bold ? { bold: true } : {})], align: extra.align || 'center', colSpan: extra.colSpan, shade: extra.shade });

const money = (value) => `$${Math.round(Number(value) || 0).toLocaleString('es-CO')}`;
const monthsLabel = (n) => `${n} ${n === 1 ? 'MES' : 'MESES'}`;
const rate = (financing) => {
  if (!financing) return '';
  if (financing.method === 'flatOnQuota') return ` · ${String(financing.ratePerQuota).replace('.', ',')} % SOBRE CADA CUOTA`;
  return ` · TASA ${String(financing.rateEA).replace('.', ',')} % E.A.`;
};

/** The Marbella table: «VALOR A FINANCIAR $X – N MESES», FECHA | VALOR | CUBRIMIENTO | TOTAL AÑO, TOTAL. */
export const amortizationTable = (ctx) => {
  const a = ctx.amortization;
  if (!a || a.months === 0) return [paragraph([run('El contrato todavía no tiene cuotas mensuales en Operix.', { italic: true })])];
  const title = `VALOR A FINANCIAR ${money(a.financed)} – ${monthsLabel(a.months)}${rate(a.financing)}`;

  if (a.variant === 'interest') {
    const head = ['FECHA', 'CUBRIMIENTO', 'VALOR CUOTA', 'CAPITAL', 'INTERÉS', 'SALDO'];
    return [{
      type: 'table',
      role: 'amortization',
      widths: [15, 17, 17, 17, 17, 17],
      rows: [
        { header: true, cells: [cell(title, { bold: true, colSpan: 6, shade: true })] },
        { header: true, cells: head.map((h) => cell(h, { bold: true, shade: true })) },
        ...a.rows.map((r) => ({ cells: [cell(shortDate(r.dueDate)), cell(r.label), cell(money(r.value), { align: 'right' }), cell(money(r.capital), { align: 'right' }), cell(money(r.interest), { align: 'right' }), cell(money(r.balance), { align: 'right' })] })),
        { cells: [cell('TOTAL', { bold: true, colSpan: 2 }), cell(money(a.total), { bold: true, align: 'right' }), cell(money(a.totalCapital), { bold: true, align: 'right' }), cell(money(a.totalInterest), { bold: true, align: 'right' }), cell('')] },
      ],
    }];
  }

  const withYear = a.yearTotals !== 'none';
  const columns = withYear ? 4 : 3;
  const head = ['FECHA', 'VALOR', 'CUBRIMIENTO', ...(withYear ? ['TOTAL AÑO'] : [])];
  return [{
    type: 'table',
    role: 'amortization',
    widths: withYear ? [21, 23, 30, 26] : [30, 30, 40],
    rows: [
      { header: true, cells: [cell(title, { bold: true, colSpan: columns, shade: true })] },
      { header: true, cells: head.map((h) => cell(h, { bold: true, shade: true })) },
      ...a.rows.map((r) => ({
        cells: [
          cell(shortDate(r.dueDate)),
          cell(money(r.value)),
          cell(r.label),
          ...(withYear ? [cell(r.yearTotal === null || r.yearTotal === undefined ? '' : money(r.yearTotal), { bold: a.yearTotals === 'year_end' })] : []),
        ],
      })),
      { cells: [cell('TOTAL', { bold: true, colSpan: columns - 1 }), cell(money(a.total), { bold: true })] },
    ],
  }];
};

/** The initial quota as a table: FECHA | CONCEPTO | VALOR | ESTADO. */
export const initialQuotasTable = (ctx) => {
  const rows = ctx.amortization?.initial || [];
  if (rows.length === 0) return [paragraph([run('El contrato no tiene cuota inicial en Operix.', { italic: true })])];
  const state = (r) => (r.state === 'pagada' ? `Pagada${r.method ? ` (${r.method})` : ''}` : r.state === 'abonada' ? `Abonada ${money(r.paid)}` : 'Pendiente');
  return [{
    type: 'table',
    role: 'initial',
    widths: [20, 30, 22, 28],
    rows: [
      { header: true, cells: ['FECHA', 'CONCEPTO', 'VALOR', 'ESTADO'].map((h) => cell(h, { bold: true, shade: true })) },
      ...rows.map((r) => ({ cells: [cell(shortDate(r.paymentDate && r.state === 'pagada' ? r.paymentDate : r.dueDate)), cell(r.label), cell(money(r.value)), cell(state(r))] })),
      { cells: [cell('TOTAL CUOTA INICIAL', { bold: true, colSpan: 2 }), cell(money(ctx.amortization.initialTotal), { bold: true }), cell('')] },
    ],
  }];
};

/**
 * Clause 4 of the Marbella model, written from the initial quotas: what was paid («entregó …») and
 * what is still owed («pagará …»), each amount in words and figures.
 */
export const initialQuotasDetail = (ctx) => {
  const rows = ctx.amortization?.initial || [];
  if (rows.length === 0) return [paragraph([run('El contrato no tiene cuota inicial en Operix.', { italic: true })])];
  const buyer = ctx.settings?.buyerShort || 'el(la) PROMITENTE COMPRADOR(A)';
  const sum = (value) => `${pesosInWords(value)} (${money(value)})`;
  const items = [];
  const lastPending = [...rows].reverse().find((r) => r.pending > 0);
  rows.forEach((r) => {
    const concept = Number(r.number) === 0 ? 'la separación del inmueble' : 'abono de la cuota inicial';
    if (r.paid > 0) {
      const when = longDate(r.paymentDate || r.dueDate);
      items.push([run(`El día ${when}, ${buyer} entregó la suma de ${sum(r.paid)}, correspondiente a ${concept}${r.method ? `, la cual fue pagada por medio de ${r.method}` : ''}.`)]);
    }
    if (r.pending > 0) {
      const concept2 = r === lastPending ? 'al saldo de la cuota inicial' : `a ${r.label.toLocaleLowerCase('es-CO')}`;
      items.push([run(`El día ${longDate(r.dueDate)}, ${buyer} pagará la suma de ${sum(r.pending)}, correspondiente ${concept2}.`)]);
    }
  });
  return [{ type: 'list', ordered: false, items }];
};

/** One paragraph per authorized account. */
export const bankAccountsList = (lines) => (lines.length
  ? lines.map((line) => paragraph([run(line)], { align: 'left' }))
  : [paragraph([run('__________________ (el proyecto no tiene cuentas autorizadas en Operix)', { italic: true })])]);
