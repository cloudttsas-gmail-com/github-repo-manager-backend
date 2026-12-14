import PDFDocument from 'pdfkit';

/**
 * PDF from the same document model as the Word file (renderDocx.js), drawn with pdfkit like the
 * receipts and statements: letter size, justified text, tables with borders and repeated headers.
 */

const MARGIN = { top: 92, bottom: 72, left: 72, right: 72 };
const FONT = { regular: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique', boldItalic: 'Helvetica-BoldOblique' };
const SIZE = 10.5;
const SHADE = '#D9E2F3';
const LINE_GAP = 2;

const fontOf = (r = {}) => (r.bold && r.italic ? FONT.boldItalic : r.bold ? FONT.bold : r.italic ? FONT.italic : FONT.regular);

// The PDF standard fonts are WinAnsi: keep the text in characters they can draw
const clean = (text) => String(text ?? '').replace(/[\u2010-\u2012]/g, '-').replace(/\u00a0/g, ' ');

const segmentsOf = (runs = []) => runs.map((r) => (r.br ? { text: '\n', font: FONT.regular } : { text: clean(r.text), font: fontOf(r) })).filter((s) => s.text !== '');

/** Height of mixed runs at a width (measured with the widest font when styles mix). */
const heightOf = (doc, runs, width, size) => {
  const segments = segmentsOf(runs);
  const text = segments.map((s) => s.text).join('') || ' ';
  const font = segments.some((s) => s.font !== FONT.regular) ? FONT.bold : FONT.regular;
  doc.font(font).fontSize(size);
  return doc.heightOfString(text, { width, lineGap: LINE_GAP });
};

const writeRuns = (doc, runs, { x, y, width, align = 'justify', size = SIZE }) => {
  const segments = segmentsOf(runs);
  if (segments.length === 0) return;
  segments.forEach((s, i) => {
    doc.font(s.font).fontSize(size);
    const options = { width, align, lineGap: LINE_GAP, continued: i < segments.length - 1 };
    if (i === 0) doc.text(s.text, x, y, options);
    else doc.text(s.text, options);
  });
};

const bottomOf = (doc) => doc.page.height - MARGIN.bottom;
const ensureSpace = (doc, height) => {
  if (doc.y + height > bottomOf(doc)) doc.addPage();
};

const drawTable = (doc, block) => {
  const left = MARGIN.left;
  const width = doc.page.width - MARGIN.left - MARGIN.right;
  const columns = block.widths.map((w) => (width * w) / 100);
  const size = block.widths.length > 4 ? 8 : 9;
  const pad = 4;
  const headerRows = block.rows.filter((r) => r.header);

  const rowHeight = (row) => {
    let col = 0;
    let max = 0;
    row.cells.forEach((c) => {
      const span = c.colSpan || 1;
      const w = columns.slice(col, col + span).reduce((s, v) => s + v, 0);
      max = Math.max(max, heightOf(doc, c.runs, w - pad * 2, size));
      col += span;
    });
    return max + pad * 2;
  };

  const drawRow = (row, y) => {
    const h = rowHeight(row);
    let x = left;
    let col = 0;
    row.cells.forEach((c) => {
      const span = c.colSpan || 1;
      const w = columns.slice(col, col + span).reduce((s, v) => s + v, 0);
      if (c.shade) doc.save().rect(x, y, w, h).fill(SHADE).restore();
      doc.save().lineWidth(0.5).strokeColor('#808080').rect(x, y, w, h).stroke().restore();
      doc.fillColor('#000000');
      writeRuns(doc, c.runs, { x: x + pad, y: y + pad, width: w - pad * 2, align: c.align || 'left', size });
      x += w;
      col += span;
    });
    return h;
  };

  let y = doc.y;
  block.rows.forEach((row) => {
    const h = rowHeight(row);
    if (y + h > bottomOf(doc)) {
      doc.addPage();
      y = doc.y;
      // A table that goes on keeps its header rows on top of the new page
      if (!row.header) headerRows.forEach((hr) => { y += drawRow(hr, y); });
    }
    y += drawRow(row, y);
  });
  doc.x = left;
  doc.y = y + 10;
};

/**
 * @param {object} model   { blocks } from compose.js
 * @param {object} options { logo: Buffer|null, title }
 * @returns {Promise<Buffer>}
 */
export const renderPdf = (model, { logo = null, title = 'Contrato' } = {}) => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ size: 'LETTER', margins: MARGIN, bufferPages: true, info: { Title: title, Creator: 'Operix' } });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);

  const left = MARGIN.left;
  const width = doc.page.width - MARGIN.left - MARGIN.right;
  try {
    for (const block of model.blocks) {
      if (block.type === 'title') {
        doc.font(FONT.bold).fontSize(13).text(clean(block.text), left, doc.y, { width, align: 'center' });
        doc.moveDown(1);
      } else if (block.type === 'paragraph') {
        ensureSpace(doc, Math.min(heightOf(doc, block.runs, width, SIZE), 40));
        writeRuns(doc, block.runs, { x: left, y: doc.y, width, align: block.align || 'justify' });
        doc.moveDown(0.6);
      } else if (block.type === 'list') {
        block.items.forEach((runs, i) => {
          ensureSpace(doc, Math.min(heightOf(doc, runs, width - 22, SIZE), 40));
          const y = doc.y;
          doc.font(FONT.regular).fontSize(SIZE).text(block.ordered ? `${i + 1}.` : '•', left + 6, y, { width: 16, lineBreak: false });
          writeRuns(doc, runs, { x: left + 22, y, width: width - 22 });
          doc.moveDown(0.4);
        });
        doc.moveDown(0.3);
      } else if (block.type === 'table') {
        drawTable(doc, block);
      } else if (block.type === 'signatures') {
        block.parties.forEach((party) => {
          ensureSpace(doc, 120);
          doc.moveDown(1.5);
          doc.font(FONT.bold).fontSize(SIZE).text(clean(party.heading), left, doc.y, { width });
          doc.moveDown(2.5);
          doc.font(FONT.regular).text('_________________________________________', left, doc.y, { width });
          party.lines.forEach((line, i) => doc.font(i === 0 ? FONT.bold : FONT.regular).text(clean(line), left, doc.y, { width }));
        });
      }
    }

    // Logo on top and page numbers at the foot of every page
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      if (logo) {
        try {
          doc.image(logo, doc.page.width / 2 - 70, 24, { fit: [140, 52], align: 'center' });
        } catch {
          // An unreadable logo never stops the document
        }
      }
      doc.font(FONT.regular).fontSize(8).fillColor('#808080')
        .text(`Página ${i + 1} de ${range.count}`, left, doc.page.height - 40, { width, align: 'center', lineBreak: false });
      doc.fillColor('#000000');
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  } catch (error) {
    reject(error);
  }
});
