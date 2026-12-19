import XLSX from 'xlsx';
import { fileDisposition } from '../services/statementSummary.service.js';
import { longDate } from './dates.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * One sheet: a title line, a blank line, the header, the rows and a total line. The columns listed in
 * `money` are whole pesos, written as numbers with thousands separators.
 */
const sheetOf = ({ title, header, rows, total, money, widths }) => {
  const aoa = [[title], [], header, ...rows, total];
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  sheet['!cols'] = widths.map((wch) => ({ wch }));
  for (let r = 4; r <= aoa.length; r += 1) {
    money.forEach((col) => {
      const cell = sheet[`${XLSX.utils.encode_col(col)}${r}`];
      if (cell && typeof cell.v === 'number') cell.z = '#,##0';
    });
  }
  return sheet;
};

const bookOf = (sheetName, sheet) => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};

/** The overdue debt by age (overdueReport) as an Excel workbook. */
export const buildOverdueWorkbook = (report) => {
  const keys = report.buckets.map((b) => b.key);
  return bookOf('Cartera por edades', sheetOf({
    title: `Cartera vencida por edades al ${longDate(report.asOf)}`,
    header: ['Apartamento', 'Contacto de cobro', ...report.buckets.map((b) => b.label), 'Total vencido'],
    rows: report.rows.map((r) => [r.unitName || r.unitLabel, r.contactName, ...keys.map((k) => r[k]), r.total]),
    total: ['Total', '', ...keys.map((k) => report.totals[k]), report.totals.total],
    money: [2, 3, 4, 5, 6],
    widths: [14, 32, 14, 14, 14, 16, 16],
  }));
};

/** The collections of a range of days (collectionsReport) as an Excel workbook. */
export const buildCollectionsWorkbook = (report) => bookOf('Recaudo', sheetOf({
  title: `Recaudo del ${longDate(report.from)} al ${longDate(report.to)}`,
  header: ['Recibo', 'Fecha de pago', 'Apartamento', 'Persona', 'Forma de pago', 'Valor', 'Cargos', 'Mora', 'Saldo a favor'],
  rows: report.rows.map((r) => [r.receiptNumber, r.paidAt, r.unitName || r.unitLabel, r.personName, r.methodLabel, r.amount, r.capital, r.interest, r.credit]),
  total: ['Total', '', '', '', '', report.totals.amount, report.totals.capital, report.totals.interest, report.totals.credit],
  money: [5, 6, 7, 8],
  widths: [10, 13, 14, 32, 16, 14, 14, 12, 14],
}));

export const sendWorkbook = (res, buffer, title) => {
  res.setHeader('Content-Type', XLSX_TYPE);
  res.setHeader('Content-Disposition', fileDisposition('attachment', title, 'xlsx'));
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
};
