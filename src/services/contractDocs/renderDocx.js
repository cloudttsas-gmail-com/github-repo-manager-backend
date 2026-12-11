import {
  AlignmentType,
  BorderStyle,
  Document,
  Header,
  ImageRun,
  LevelFormat,
  Packer,
  PageNumber,
  Footer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { imageSize } from './imageSize.js';

/**
 * Word (.docx) from the document model: real paragraphs, lists and tables that stay editable in
 * Word, Google Docs and LibreOffice. Letter size, Calibri, justified text, as the Marbella model.
 */

const PAGE = { width: 12240, height: 15840, margin: { top: 1700, right: 1418, bottom: 1500, left: 1418, header: 600, footer: 500 } };
const CONTENT_WIDTH = PAGE.width - PAGE.margin.left - PAGE.margin.right;
const SHADE = 'D9E2F3';
const ALIGN = { justify: AlignmentType.JUSTIFIED, center: AlignmentType.CENTER, left: AlignmentType.LEFT, right: AlignmentType.RIGHT };
const thin = { style: BorderStyle.SINGLE, size: 4, color: '808080' };
const BORDERS = { top: thin, bottom: thin, left: thin, right: thin };

const textRuns = (runs = [], extra = {}) => runs.map((r) => (r.br
  ? new TextRun({ break: 1 })
  : new TextRun({ text: r.text, bold: r.bold || extra.bold, italics: r.italic, size: extra.size })));

const tableOf = (block) => {
  const columns = block.widths.length;
  const columnWidths = block.widths.map((w) => Math.floor((CONTENT_WIDTH * w) / 100));
  const small = block.role === 'amortization' && columns > 4 ? 18 : 20;
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths,
    rows: block.rows.map((row) => new TableRow({
      tableHeader: Boolean(row.header),
      cantSplit: true,
      children: row.cells.map((c, i) => {
        const span = c.colSpan || 1;
        const width = columnWidths.slice(i, i + span).reduce((s, w) => s + w, 0);
        return new TableCell({
          columnSpan: span > 1 ? span : undefined,
          width: { size: width, type: WidthType.DXA },
          borders: BORDERS,
          shading: c.shade ? { type: ShadingType.CLEAR, color: 'auto', fill: SHADE } : undefined,
          margins: { top: 40, bottom: 40, left: 80, right: 80 },
          children: [new Paragraph({ alignment: ALIGN[c.align] || AlignmentType.LEFT, spacing: { after: 0 }, children: textRuns(c.runs, { size: small }) })],
        });
      }),
    })),
  });
};

/**
 * @param {object} model   { blocks } from compose.js
 * @param {object} options { logo: Buffer|null, title }
 * @returns {Promise<Buffer>}
 */
export const renderDocx = async (model, { logo = null, title = 'Contrato' } = {}) => {
  const children = [];
  let listInstance = 0;
  for (const block of model.blocks) {
    if (block.type === 'title') {
      children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 240 }, children: [new TextRun({ text: block.text, bold: true, size: 26 })] }));
    } else if (block.type === 'paragraph') {
      children.push(new Paragraph({ alignment: ALIGN[block.align] || AlignmentType.JUSTIFIED, spacing: { after: 160 }, children: textRuns(block.runs) }));
    } else if (block.type === 'list') {
      listInstance += 1;
      block.items.forEach((runs) => children.push(new Paragraph({
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 100 },
        numbering: { reference: block.ordered ? 'numbered' : 'bullets', level: 0, instance: block.ordered ? listInstance : undefined },
        children: textRuns(runs),
      })));
    } else if (block.type === 'table') {
      children.push(tableOf(block));
      children.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
    } else if (block.type === 'signatures') {
      block.parties.forEach((party) => {
        children.push(new Paragraph({ spacing: { before: 480, after: 0 }, keepNext: true, keepLines: true, children: [new TextRun({ text: party.heading, bold: true })] }));
        children.push(new Paragraph({ spacing: { before: 720, after: 0 }, keepNext: true, children: [new TextRun('_________________________________________')] }));
        party.lines.forEach((line, i) => children.push(new Paragraph({ spacing: { after: 0 }, keepNext: i < party.lines.length - 1, children: [new TextRun({ text: line, bold: i === 0 })] })));
      });
    }
  }

  const headerChildren = [];
  if (logo) {
    const size = imageSize(logo);
    if (size) {
      const height = 60;
      const width = Math.min(220, Math.round((size.width / size.height) * height));
      headerChildren.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({ type: size.type, data: logo, transformation: { width, height: Math.round((width / size.width) * size.height) } })] }));
    }
  }

  const doc = new Document({
    title,
    creator: 'Operix',
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    numbering: {
      config: [
        { reference: 'bullets', levels: [{ level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] },
        { reference: 'numbered', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] },
      ],
    },
    sections: [{
      properties: { page: { size: { width: PAGE.width, height: PAGE.height }, margin: PAGE.margin } },
      headers: headerChildren.length ? { default: new Header({ children: headerChildren }) } : undefined,
      footers: {
        default: new Footer({
          children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ['Página ', PageNumber.CURRENT, ' de ', PageNumber.TOTAL_PAGES], size: 16, color: '808080' })] })],
        }),
      },
      children,
    }],
  });
  return Packer.toBuffer(doc);
};
