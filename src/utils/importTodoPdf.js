import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';

/**
 * «Datos por completar» as a PDF for the inmobiliaria (services/importTodo.service.js). The decisions
 * about its design are Sebastián's (14–16 Dec 2026): Operix's logo and the project on every page, no
 * version number, one section per level with its color, each kind of problem with «Qué pasa» and
 * «Qué hacer» written in full, and long lists split into separate tables side by side.
 */

const PAGE = { width: 612, height: 792, margin: 44 };
const L = PAGE.margin;
const R = PAGE.width - PAGE.margin;
const WIDTH = R - L;
const TOP = 70;
const BOTTOM = 738;
const ROW_H = 14;
const HEAD_H = 16;
const BLOCK_ROWS = 18;
const BLOCK_GAP = 14;
const MIN_ROWS = 4;

// Operix palette (the app's light theme), as in utils/statement.js
const C = { ink: '#0B1B33', text: '#3B4759', muted: '#6B7585', line: '#E3E0D8', surface: '#F7F5F0', white: '#FFFFFF' };
const LEVEL_COLOR = {
  reject: { color: '#9A3A27', bg: '#F7EAE6' },
  critical: { color: '#9A3A27', bg: '#F7EAE6' },
  confirm: { color: '#7A5300', bg: '#F6EEDB' },
  complete: { color: '#44566C', bg: '#EAEEF3' },
};

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pdf');
const asset = (name) => {
  try { return fs.readFileSync(path.join(ASSETS, name)); } catch { return null; }
};

// The standard fonts of a PDF only have the Latin-1 letters: anything else would print as noise
const clean = (value) => String(value ?? '').replace(/→/g, '>').replace(/\s+/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF‘’“”•–—…]/g, '').trim();
const plural = (n, one, many) => `${Number(n).toLocaleString('es-CO')} ${n === 1 ? one : many}`;
// «Etapa 2 · Manzana 146 · Lote 1» → «E2 · Mz 146 · L1»: a unit has to fit in a narrow column
const SHORT = [[/\bEtapa\s+/gi, 'E'], [/\bManzana\s+/gi, 'Mz '], [/\bLote\s+/gi, 'L'], [/\bTorre\s+/gi, 'T'], [/\bPiso\s+/gi, 'P'], [/\bApartamento\s+/gi, 'Apto '], [/\bLocal\s+/gi, 'Loc ']];
const shortUnit = (unit) => SHORT.reduce((text, [pattern, to]) => text.replace(pattern, to), clean(unit)).replace(/\s+-\s+/g, ' · ');

/**
 * @param {object} todo - what todoOf returns
 * @param {{ project, file, sheet, date, compared }} about - `date` already written («18 dic 2026»)
 * @returns {Promise<Buffer>}
 */
export const renderTodoPdf = (todo, about) => new Promise((resolve, reject) => {
  const project = clean(about.project) || 'Proyecto';
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: TOP, bottom: 0, left: L, right: L },
    bufferPages: true,
    info: { Title: `${project} · datos por completar`, Author: 'Operix' },
  });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);

  const font = (name, size, color) => doc.font(name).fontSize(size).fillColor(color);
  // One line: with a width, what does not fit ends in «…» instead of going on to a second line
  const line = (value, x, y, options = {}) => doc.text(clean(value), x, y, options.width
    ? { height: doc.currentLineHeight() + 1, ellipsis: true, ...options }
    : { lineBreak: false, ...options });
  const heightOf = (value, width) => doc.heightOfString(clean(value), { width });
  let y = TOP;
  const newPage = () => { doc.addPage(); y = TOP; };
  const need = (height) => { if (y + height > BOTTOM) newPage(); };
  // A paragraph that may run over to the next page line by line is not needed here: each one is short
  const paragraph = (value, x, width, { gap = 0 } = {}) => {
    const height = heightOf(value, width);
    need(height);
    doc.text(clean(value), x, y, { width });
    y += height + gap;
  };

  // ---------------------------------------------------------------- cover
  font('Helvetica-Bold', 21, C.ink);
  paragraph('Datos por completar en la matriz', L, WIDTH, { gap: 6 });
  font('Helvetica', 10, C.text);
  paragraph(`${project} · archivo «${about.file}» · hoja «${about.sheet}» · ${about.date}`, L, WIDTH, { gap: 18 });

  const figures = [
    { value: todo.points, label: todo.points === 1 ? 'Punto pendiente' : 'Puntos pendientes' },
    ...(about.compared ? [
      { value: about.compared.fixed, label: 'Corregidos desde la revisión anterior' },
      { value: about.compared.added, label: 'Nuevos' },
    ] : []),
    { value: todo.fixedAlone, label: 'Detalles de formato que Operix corrige solo' },
  ];
  const figureW = (WIDTH - (figures.length - 1) * 12) / figures.length;
  figures.forEach(({ value, label }, i) => {
    const x = L + i * (figureW + 12);
    doc.save().roundedRect(x, y, figureW, 62, 6).fill(C.surface).restore();
    font('Helvetica-Bold', 22, C.ink);
    line(Number(value).toLocaleString('es-CO'), x + 12, y + 10, { width: figureW - 24 });
    font('Helvetica', 8.5, C.text);
    doc.text(clean(label), x + 12, y + 37, { width: figureW - 24, height: 22 });
  });
  y += 62 + 10;
  if (about.compared) {
    font('Helvetica', 8.5, C.muted);
    paragraph(`Frente a la revisión anterior (archivo «${about.compared.file}», ${about.compared.date}).`, L, WIDTH);
  }
  y += 12;

  if (todo.points === 0) {
    font('Helvetica-Bold', 12, C.ink);
    paragraph('No hay nada por completar', L, WIDTH, { gap: 4 });
    font('Helvetica', 10, C.text);
    paragraph('Operix leyó el archivo sin encontrar datos por corregir.', L, WIDTH);
  } else {
    font('Helvetica-Bold', 12, C.ink);
    paragraph('Resumen', L, WIDTH, { gap: 8 });
    todo.levels.forEach((level) => {
      const { color } = LEVEL_COLOR[level.level];
      need(18 + ROW_H);
      doc.save().circle(L + 4, y + 5, 3.5).fill(color).restore();
      font('Helvetica-Bold', 10, C.ink);
      line(`${level.number}. ${level.label}`, L + 14, y, { width: WIDTH - 200 });
      font('Helvetica', 8.5, C.muted);
      line(`Prioridad ${level.priority.toLowerCase()} · ${plural(level.count, 'fila', 'filas')}`, R - 190, y + 1, { width: 190, align: 'right' });
      y += 17;
      level.groups.forEach((group) => {
        need(ROW_H);
        font('Helvetica', 9.5, C.text);
        line(`${group.number}  ${group.title}`, L + 14, y, { width: WIDTH - 110 });
        line(plural(group.count, 'fila', 'filas'), R - 90, y, { width: 90, align: 'right' });
        y += ROW_H;
      });
      y += 8;
    });
    y += 4;
    font('Helvetica', 8.5, C.muted);
    paragraph(`«Fila» es la fila de la hoja «${about.sheet}» de tu archivo. «Columna» es la letra de la columna y su título.`, L, WIDTH);
  }

  // ---------------------------------------------------------------- tables
  // A list is split into separate tables, side by side, each with its own heading
  const tableOf = (group) => {
    const withColumn = !group.column && group.rows.some((entry) => entry.column);
    const longest = Math.max(0, ...group.rows.map((entry) => clean(entry.detail).length));
    // Three narrow tables when a row is only its unit, two when it has one more short datum, one when it has to be read
    const across = group.hasDetail ? (longest > 26 || withColumn ? 1 : 2) : (withColumn ? 2 : 3);
    const blockW = (WIDTH - (across - 1) * BLOCK_GAP) / across;
    const fila = 38;
    const unitW = across === 3 ? blockW - fila : across === 2 ? 88 : 118;
    const columnW = !withColumn ? 0 : group.hasDetail ? 150 : blockW - fila - unitW;
    const columns = [
      { title: 'Fila', width: fila, value: (entry) => (entry.row ? String(entry.row) : '') },
      { title: 'Unidad', width: unitW, value: (entry) => shortUnit(entry.unit || '') },
      ...(withColumn ? [{ title: 'Columna', width: columnW, value: (entry) => entry.column || '' }] : []),
      ...(group.hasDetail ? [{ title: 'Qué se ve', width: blockW - fila - unitW - columnW, value: (entry) => entry.detail || '', wraps: across === 1 }] : []),
    ];
    return { across, blockW, columns };
  };
  const tableHead = ({ columns }, x, top, color) => {
    let at = x;
    font('Helvetica-Bold', 8, color);
    columns.forEach((column) => { line(column.title, at + 4, top + 4, { width: column.width - 8 }); at += column.width; });
    doc.save().moveTo(x, top + HEAD_H - 1).lineTo(at, top + HEAD_H - 1).lineWidth(0.8).strokeColor(color).stroke().restore();
  };
  const tableRow = ({ columns }, entry, x, top, height) => {
    let at = x;
    font('Helvetica', 8.5, C.text);
    columns.forEach((column) => {
      const value = clean(column.value(entry));
      if (column.wraps) doc.text(value, at + 4, top + 3, { width: column.width - 8 });
      else line(value, at + 4, top + 3, { width: column.width - 8 });
      at += column.width;
    });
    doc.save().moveTo(x, top + height - 0.5).lineTo(at, top + height - 0.5).lineWidth(0.4).strokeColor(C.line).stroke().restore();
  };
  const table = (group, color) => {
    const layout = tableOf(group);
    const wrapping = layout.columns.find((column) => column.wraps);
    if (wrapping) {
      // One table as wide as the page: a long detail takes the lines it needs
      let open = false;
      group.rows.forEach((entry) => {
        font('Helvetica', 8.5, C.text);
        const height = Math.max(ROW_H, heightOf(wrapping.value(entry), wrapping.width - 8) + 6);
        if (!open || y + height > BOTTOM) {
          if (open || y + HEAD_H + height > BOTTOM) newPage();
          tableHead(layout, L, y, color);
          y += HEAD_H;
          open = true;
        }
        tableRow(layout, entry, L, y, height);
        y += height;
      });
      y += 12;
      return;
    }
    let from = 0;
    while (from < group.rows.length) {
      let fit = Math.floor((BOTTOM - y - HEAD_H) / ROW_H);
      if (fit < Math.min(MIN_ROWS, Math.ceil((group.rows.length - from) / layout.across))) { newPage(); fit = Math.floor((BOTTOM - y - HEAD_H) / ROW_H); }
      const left = group.rows.length - from;
      const perBlock = Math.min(BLOCK_ROWS, fit, Math.ceil(left / layout.across));
      const band = group.rows.slice(from, from + perBlock * layout.across);
      for (let block = 0; block * perBlock < band.length; block += 1) {
        const x = L + block * (layout.blockW + BLOCK_GAP);
        tableHead(layout, x, y, color);
        band.slice(block * perBlock, (block + 1) * perBlock).forEach((entry, i) => tableRow(layout, entry, x, y + HEAD_H + i * ROW_H, ROW_H));
      }
      y += HEAD_H + perBlock * ROW_H + 12;
      from += band.length;
    }
  };

  // ---------------------------------------------------------------- one section per level
  const introOf = (group) => {
    font('Helvetica', 9.5, C.text);
    return 18 + (group.column ? 14 : 0) + heightOf(group.what, WIDTH - 62) + 4 + heightOf(group.todo, WIDTH - 62) + 10;
  };
  todo.levels.forEach((level, index) => {
    const { color, bg } = LEVEL_COLOR[level.level];
    // The cover stands alone; after it a section starts where the one before ends, if its first group fits
    if (index === 0 || y + 60 + introOf(level.groups[0]) + HEAD_H + MIN_ROWS * ROW_H > BOTTOM) newPage();
    else y += 10;
    doc.save().roundedRect(L, y, WIDTH, 44, 6).fill(bg).restore();
    doc.save().rect(L, y, 4, 44).fill(color).restore();
    font('Helvetica-Bold', 14, color);
    line(`${level.number}. ${level.label}`, L + 16, y + 8, { width: WIDTH - 200 });
    font('Helvetica', 9, C.text);
    line(level.hint, L + 16, y + 27, { width: WIDTH - 200 });
    font('Helvetica-Bold', 9, color);
    line(`Prioridad ${level.priority.toLowerCase()}`, R - 180, y + 9, { width: 168, align: 'right' });
    font('Helvetica', 9, C.text);
    line(plural(level.count, 'fila', 'filas'), R - 180, y + 27, { width: 168, align: 'right' });
    y += 44 + 16;

    level.groups.forEach((group) => {
      const textW = WIDTH - 62;
      // The title of a group never stays alone at the foot of a page
      need(introOf(group) + HEAD_H + Math.min(MIN_ROWS, group.rows.length) * ROW_H);
      font('Helvetica-Bold', 11.5, C.ink);
      line(`${group.number}  ${group.title}`, L, y, { width: WIDTH - 100 });
      font('Helvetica', 9, C.muted);
      line(plural(group.count, 'fila', 'filas'), R - 90, y + 2, { width: 90, align: 'right' });
      y += 18;
      const labelled = (label, value) => {
        font('Helvetica-Bold', 9.5, C.ink);
        line(label, L, y, { width: 58 });
        font('Helvetica', 9.5, C.text);
        const height = heightOf(value, textW);
        doc.text(clean(value), L + 62, y, { width: textW });
        y += height + 4;
      };
      if (group.column) {
        font('Helvetica-Bold', 9.5, C.ink);
        line('Columna', L, y, { width: 58 });
        font('Helvetica', 9.5, C.text);
        line(group.column, L + 62, y, { width: textW });
        y += 14;
      }
      labelled('Qué pasa', group.what);
      labelled('Qué hacer', group.todo);
      y += 6;
      table(group, color);
      y += 8;
    });
  });

  // ---------------------------------------------------------------- every page: logo, project and page number
  const icon = asset('operix-icon.png');
  const wordmark = asset('operix-wordmark.png');
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i += 1) {
    doc.switchToPage(pages.start + i);
    if (icon && wordmark) {
      doc.image(icon, L, 30, { height: 18 });
      doc.image(wordmark, L + 24, 33.5, { height: 11 });
    } else {
      font('Helvetica-Bold', 13, C.ink);
      line('Operix', L, 33, { width: 120 });
    }
    font('Helvetica', 8.5, C.muted);
    line(`${project} · datos por completar`, L + 140, 36, { width: WIDTH - 140, align: 'right' });
    doc.save().moveTo(L, 56).lineTo(R, 56).lineWidth(0.6).strokeColor(C.line).stroke().restore();
    line(`Revisada el ${about.date}`, L, 756, { width: 220 });
    line(`Página ${i + 1} de ${pages.count}`, R - 120, 756, { width: 120, align: 'right' });
  }
  doc.end();
});
