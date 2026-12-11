import XLSX from 'xlsx';
import { shortDate } from '../../utils/numberToWords.js';

/**
 * The amortization table as an Excel workbook. Values are the stored ones (shown rounded to the
 * peso by the cell format) and the totals are SUM formulas over them, so Excel adds exactly what
 * cartera has.
 */
export const renderAmortizationXlsx = (amortization, { values = {} } = {}) => {
  const a = amortization;
  const v = (key) => values[key]?.value || '';
  const rows = [
    ['TABLA DE AMORTIZACIÓN'],
    ['Comprador', v('compradores_nombres')],
    ['Inmueble', v('lote_nombre')],
    ['Proyecto', v('proyecto_nombre')],
    ['Valor del contrato', v('precio_numero')],
    [],
  ];
  const moneyCells = [];
  const sumOf = (fromRow, toRow, col) => ({ t: 'n', f: `SUM(${col}${fromRow}:${col}${toRow})` });

  if (a.initial.length) {
    rows.push(['CUOTA INICIAL']);
    rows.push(['Fecha', 'Concepto', 'Valor', 'Pagado', 'Estado']);
    const first = rows.length + 1;
    a.initial.forEach((r) => {
      rows.push([shortDate(r.dueDate), r.label, r.value, r.paid, r.state === 'pagada' ? 'Pagada' : r.state === 'abonada' ? 'Abonada' : 'Pendiente']);
      moneyCells.push(`C${rows.length}`, `D${rows.length}`);
    });
    const last = rows.length;
    rows.push(['TOTAL', '', { ...sumOf(first, last, 'C'), v: a.initialTotal }, { ...sumOf(first, last, 'D'), v: a.initial.reduce((s, r) => s + r.paid, 0) }]);
    moneyCells.push(`C${rows.length}`, `D${rows.length}`);
    rows.push([]);
  }

  const months = `${a.months} ${a.months === 1 ? 'MES' : 'MESES'}`;
  rows.push([`VALOR A FINANCIAR $${Math.round(a.financed).toLocaleString('es-CO')} – ${months}`]);
  const interest = a.variant === 'interest';
  rows.push(interest ? ['Fecha', 'Cubrimiento', 'Valor cuota', 'Capital', 'Interés', 'Saldo'] : ['Fecha', 'Valor', 'Cubrimiento', 'Total año']);
  const first = rows.length + 1;
  a.rows.forEach((r) => {
    if (interest) {
      rows.push([shortDate(r.dueDate), r.label, r.value, r.capital, r.interest, r.balance]);
      ['C', 'D', 'E', 'F'].forEach((c) => moneyCells.push(`${c}${rows.length}`));
    } else {
      rows.push([shortDate(r.dueDate), r.value, r.label, r.yearTotal ?? '']);
      moneyCells.push(`B${rows.length}`, `D${rows.length}`);
    }
  });
  const last = rows.length;
  if (a.rows.length) {
    if (interest) {
      rows.push(['TOTAL', '', { ...sumOf(first, last, 'C'), v: a.total }, { ...sumOf(first, last, 'D'), v: a.totalCapital }, { ...sumOf(first, last, 'E'), v: a.totalInterest }]);
      ['C', 'D', 'E'].forEach((c) => moneyCells.push(`${c}${rows.length}`));
    } else {
      rows.push(['TOTAL', { ...sumOf(first, last, 'B'), v: a.total }]);
      moneyCells.push(`B${rows.length}`);
    }
  }

  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [{ wch: 20 }, { wch: 22 }, { wch: 18 }, { wch: 18 }, { wch: 16 }, { wch: 16 }];
  moneyCells.forEach((ref) => {
    if (sheet[ref] && sheet[ref].t === 'n') sheet[ref].z = '$#,##0';
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Tabla de amortización');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};
