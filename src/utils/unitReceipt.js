import PDFDocument from 'pdfkit';
import { loadPdfImage } from './pdfImage.js';
import { MONTH_NAMES } from './dates.js';

/**
 * PDFs of a residential complex: the receipt of a payment of a unit and the unit's account statement
 * (data from services/complex/unitStatement.service.js). Each one is built whole in memory and
 * answered as a Buffer, so an error never leaves half a file on the response. A complex without a logo
 * or a NIT gets the same document without them.
 */

const LEFT = 40;
const WIDTH = 532;
const BOTTOM = 740;
const GREY = '#6b7280';
const INK = '#111827';
const LINE = '#d1d5db';

/** «$ 1.234.567»; a negative value «-$ 5.000». */
export const pesosText = (value) => {
  const n = Math.round(Number(value) || 0);
  const digits = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${n < 0 ? '-' : ''}$ ${digits}`;
};

/** «10 de enero de 2027» from '2027-01-10'; anything else as it is. */
export const longDate = (ymd) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd ?? ''));
  if (!match) return String(ymd ?? '');
  return `${Number(match[3])} de ${MONTH_NAMES[Number(match[2]) - 1].toLowerCase()} de ${match[1]}`;
};

const toBuffer = (doc) => new Promise((resolve, reject) => {
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
});

const newDoc = (title) => new PDFDocument({
  size: 'LETTER', bufferPages: true, margins: { top: 40, bottom: 0, left: LEFT, right: LEFT }, info: { Title: title, Producer: 'Operix' },
});

/** Logo (when it loads), name, NIT and contact of the complex, and the title on the right. Answers the y below. */
const header = async (doc, issuer, logo, title, subtitle) => {
  const image = await loadPdfImage(logo);
  let textLeft = LEFT;
  if (image) {
    try {
      doc.image(image, LEFT, 40, { fit: [70, 50] });
      textLeft = LEFT + 80;
    } catch {
      textLeft = LEFT;
    }
  }
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text((issuer.name || '').toUpperCase(), textLeft, 42, { width: 300 - (textLeft - LEFT), height: 30, ellipsis: true });
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY);
  [issuer.nit ? `NIT ${issuer.nit}` : '', issuer.address, issuer.phone ? `Tel. ${issuer.phone}` : '']
    .filter(Boolean).forEach((line) => doc.text(line, textLeft, undefined, { width: 300 - (textLeft - LEFT) }));
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text(title, 340, 42, { width: LEFT + WIDTH - 340, align: 'right' });
  if (subtitle) doc.font('Helvetica-Bold').fontSize(11).fillColor('#047857').text(subtitle, 340, 62, { width: LEFT + WIDTH - 340, align: 'right' });
  return 105;
};

/** Label and value pairs in two columns. Answers the y below. */
const facts = (doc, y, pairs) => {
  const half = WIDTH / 2;
  pairs.forEach(([label, value], i) => {
    const x = LEFT + (i % 2) * half;
    const rowY = y + Math.floor(i / 2) * 26;
    doc.font('Helvetica').fontSize(7.5).fillColor(GREY).text(label.toUpperCase(), x, rowY, { width: half - 10 });
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(value || '—', x, rowY + 10, { width: half - 10, height: 12, ellipsis: true });
  });
  return y + Math.ceil(pairs.length / 2) * 26 + 6;
};

const rule = (doc, y) => doc.moveTo(LEFT, y).lineTo(LEFT + WIDTH, y).lineWidth(0.5).strokeColor(LINE).stroke();

/**
 * A table: `columns` [{ label, width, align }] and `rows` of texts. Starts a new page (repeating the
 * header row) when it reaches the bottom. Answers the y below.
 */
const table = (doc, y, columns, rows, { boldLast = false } = {}) => {
  const head = (top) => {
    doc.rect(LEFT, top, WIDTH, 18).fill('#f3f4f6');
    let x = LEFT;
    doc.font('Helvetica-Bold').fontSize(8).fillColor(INK);
    columns.forEach((c) => {
      doc.text(c.label, x + 4, top + 5, { width: c.width - 8, align: c.align || 'left' });
      x += c.width;
    });
    return top + 18;
  };
  let top = head(y);
  rows.forEach((cells, index) => {
    const muted = cells.muted;
    const height = 16;
    if (top + height > BOTTOM) {
      doc.addPage();
      top = head(40);
    }
    let x = LEFT;
    const bold = boldLast && index === rows.length - 1;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(muted ? '#9ca3af' : INK);
    columns.forEach((c, i) => {
      doc.text(String(cells[i] ?? ''), x + 4, top + 4, { width: c.width - 8, align: c.align || 'left', height: 10, ellipsis: true });
      x += c.width;
    });
    top += height;
    rule(doc, top);
  });
  return top + 8;
};

/** A big «ANULADO» across the page. */
const voidedStamp = (doc) => {
  doc.save();
  doc.rotate(-30, { origin: [306, 396] });
  doc.font('Helvetica-Bold').fontSize(96).fillColor('#dc2626').opacity(0.18).text('ANULADO', 60, 340, { width: 492, align: 'center' });
  doc.restore();
  doc.opacity(1);
};

const footer = (doc) => {
  doc.font('Helvetica').fontSize(7).fillColor('#9ca3af')
    .text(`Generado con Operix (operix.com.co) el ${new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' })}`, LEFT, BOTTOM + 15, { width: WIDTH, align: 'center', lineBreak: false });
};

/** Runs `draw` on every page of the document (it buffers its pages). */
const everyPage = (doc, draw) => {
  const pages = doc.bufferedPageRange();
  for (let i = pages.start; i < pages.start + pages.count; i += 1) {
    doc.switchToPage(i);
    draw();
  }
};

const lineText = (line) => [line.conceptName, line.periodText].filter(Boolean).join(' · ');

/** The PDF of a payment's receipt (paymentReceipt). */
export const buildUnitReceiptPdf = async (data) => {
  const doc = newDoc(`Recibo de caja ${data.receiptNumber || ''}`.trim());
  const done = toBuffer(doc);
  let y = await header(doc, data.issuer, data.logo, 'Recibo de caja', data.receiptNumber ? `No. ${data.receiptNumber}` : 'Sin número');
  rule(doc, y - 8);
  y = facts(doc, y, [
    ['Recibimos de', data.person?.name || 'Sin contacto de cobro'],
    ['Documento', data.person?.idNumber || ''],
    ['Apartamento', data.unitLabel],
    ['Fecha del pago', longDate(data.paidAt)],
    ['Medio de pago', [data.methodLabel, data.bank].filter(Boolean).join(' · ')],
    ['Referencia', data.reference || ''],
  ]);
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text('VALOR RECIBIDO', LEFT, y);
  doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text(pesosText(data.amount), LEFT, y + 10);
  y += 40;

  const columns = [
    { label: 'Concepto', width: 212 },
    { label: 'Capital', width: 80, align: 'right' },
    { label: 'Intereses de mora', width: 80, align: 'right' },
    { label: 'Descuento', width: 80, align: 'right' },
    { label: 'Total', width: 80, align: 'right' },
  ];
  const rows = data.lines.map((l) => [lineText(l), pesosText(l.capital), pesosText(l.interest), l.discount ? pesosText(l.discount) : '—', pesosText(l.total)]);
  if (data.credit > 0) rows.push(['Saldo a favor', '', '', '', pesosText(data.credit)]);
  rows.push(['Total recibido', '', '', '', pesosText(data.linesTotal + data.credit)]);
  y = table(doc, y, columns, rows, { boldLast: true });

  if (data.creditApplied?.length) {
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text('El saldo a favor se aplicó después a:', LEFT, y);
    y = doc.y + 4;
    data.creditApplied.forEach((l) => {
      if (y > BOTTOM - 20) {
        doc.addPage();
        y = 40;
      }
      doc.font('Helvetica').fontSize(8).fillColor(GREY).text(`${longDate(l.at)} · ${lineText(l)} · ${pesosText(l.total)}${l.discount ? ` (descuento ${pesosText(l.discount)})` : ''}`, LEFT + 10, y, { width: WIDTH - 10 });
      y = doc.y + 2;
    });
    y += 6;
  }
  if (y > BOTTOM - 60) {
    doc.addPage();
    y = 40;
  }
  doc.rect(LEFT, y, WIDTH, 34).fill('#f9fafb');
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text(`Saldo pendiente del apartamento al ${longDate(data.balanceAsOf)}`, LEFT + 10, y + 6);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(pesosText(data.balance), LEFT + 10, y + 17);
  if (data.creditRemaining > 0) {
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text('Saldo a favor disponible', LEFT + 280, y + 6);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(pesosText(data.creditRemaining), LEFT + 280, y + 17);
  }
  y += 44;
  if (data.note) {
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(`Nota: ${data.note}`, LEFT, y, { width: WIDTH });
    y = doc.y + 6;
  }
  if (data.voided) {
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#dc2626')
      .text(`ANULADO${data.reversedAt ? ` el ${longDate(data.reversedAt)}` : ''}${data.reverseReason ? `: ${data.reverseReason}` : ''}`, LEFT, y, { width: WIDTH });
  }
  everyPage(doc, () => {
    if (data.voided) voidedStamp(doc);
    footer(doc);
  });
  doc.end();
  return done;
};

/** The PDF of a unit's account statement (unitStatement). */
export const buildUnitStatementPdf = async (data) => {
  const doc = newDoc(`Estado de cuenta ${data.unitLabel}`);
  const done = toBuffer(doc);
  let y = await header(doc, data.issuer, data.logo, 'Estado de cuenta', data.unitLabel);
  rule(doc, y - 8);
  const range = data.from || data.to
    ? `${data.from ? longDate(data.from) : 'el inicio'} a ${data.to ? longDate(data.to) : longDate(data.asOf)}`
    : `Todo, hasta el ${longDate(data.asOf)}`;
  y = facts(doc, y, [
    ['Apartamento', data.unitLabel],
    ['Contacto de cobro', data.contact?.name || 'Sin contacto de cobro'],
    ['Periodo', range],
    ['Fecha', longDate(data.asOf)],
  ]);

  // Today's figures
  const boxes = [
    ['Saldo pendiente', data.current.balance],
    ['En mora', data.current.overdue],
    ['Intereses de mora', data.current.interestOwed],
    ['Saldo a favor', data.current.credit],
  ];
  const boxWidth = WIDTH / boxes.length;
  doc.rect(LEFT, y, WIDTH, 38).fill('#f9fafb');
  boxes.forEach(([label, value], i) => {
    doc.font('Helvetica').fontSize(7.5).fillColor(GREY).text(label.toUpperCase(), LEFT + i * boxWidth + 10, y + 7, { width: boxWidth - 20 });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(pesosText(value), LEFT + i * boxWidth + 10, y + 19, { width: boxWidth - 20 });
  });
  y += 50;
  if (data.current.missingUsury) {
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#b45309').text('Faltan tasas de usura: la mora puede estar incompleta', LEFT, y - 6, { width: WIDTH });
    y += 10;
  }

  const columns = [
    { label: 'Fecha', width: 110 },
    { label: 'Concepto', width: 182 },
    { label: 'Cargo', width: 80, align: 'right' },
    { label: 'Abono', width: 80, align: 'right' },
    { label: 'Saldo', width: 80, align: 'right' },
  ];
  const rows = [];
  if (data.from) rows.push([longDate(data.from), 'Saldo anterior', '', '', pesosText(data.openingBalance)]);
  data.movements.forEach((m) => {
    let description = m.description;
    if (m.voided) description += ' (anulado)';
    if (m.reversed) description += ' (reversado)';
    if (m.type !== 'charge' && m.interest) description += ` · intereses ${pesosText(m.interest)}`;
    if (m.type !== 'charge' && m.discount) description += ` · descuento ${pesosText(m.discount)}`;
    if (m.type === 'payment' && m.toCredit) description += ` · a favor ${pesosText(m.toCredit)}`;
    const row = [longDate(m.date), description, m.charged ? pesosText(m.charged) : '', m.credited ? pesosText(m.credited) : '', pesosText(m.balance)];
    row.muted = !!(m.voided || m.reversed);
    rows.push(row);
  });
  rows.push(['', 'Saldo final', pesosText(data.totals.charged), pesosText(data.totals.credited), pesosText(data.totals.balance)]);
  y = table(doc, y, columns, rows, { boldLast: true });
  if (y > BOTTOM - 30) {
    doc.addPage();
    y = 40;
  }
  doc.font('Helvetica').fontSize(7.5).fillColor(GREY).text(
    'El saldo es el capital que se debe. Los intereses de mora se calculan a la fecha y se muestran aparte; el saldo a favor se aplica al siguiente cobro.',
    LEFT, y, { width: WIDTH },
  );
  everyPage(doc, () => footer(doc));
  doc.end();
  return done;
};
