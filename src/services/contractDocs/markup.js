import { run } from './blocks.js';

/**
 * The text format of template clauses: plain text with a few marks, easy to edit in a text box
 * and the same in Word and PDF.
 *   blank line            new paragraph (a single line break stays a line break)
 *   **texto**             bold          *texto*  italic
 *   - item  or  • item    bulleted list 1. item  numbered list
 *   | a | b |             table row; a row of dashes (|---|---|) after the first marks it as header
 *   {{clave}}             a field (see fields.js); block fields (tables) go alone in a paragraph
 */

export const BLANK = '____________________';
const FIELD = /\{\{\s*([a-z0-9_]+)\s*\}\}/g;
const INLINE = /(\*\*[^*]+?\*\*|\*[^*\s][^*]*?\*|\{\{\s*[a-z0-9_]+\s*\}\})/g;
const LIST_ITEM = /^\s*(?:([-•])|\*|(\d+)[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*$/;

/** Field keys used in a text, in order of appearance. */
export const fieldsIn = (text = '') => [...String(text).matchAll(FIELD)].map((m) => m[1]);

const blockFieldLine = (line) => line.match(/^\s*\{\{\s*([a-z0-9_]+)\s*\}\}\s*$/)?.[1] || null;

/**
 * Inline marks of one line into runs. `ctx` carries { values, blockKeys, fieldKeys, report }.
 */
const inlineRuns = (text, style, ctx) => {
  const out = [];
  String(text).split(INLINE).forEach((part) => {
    if (!part) return;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      out.push(...inlineRuns(part.slice(2, -2), { ...style, bold: true }, ctx));
    } else if (part.startsWith('{{')) {
      const key = part.replace(/[{}\s]/g, '');
      ctx.report.used.add(key);
      if (!ctx.fieldKeys.has(key)) {
        ctx.report.unknown.add(key);
        out.push(run(part, style));
      } else if (ctx.blockKeys.has(key)) {
        ctx.report.misplaced.add(key);
        out.push(run(BLANK, style));
      } else {
        const value = ctx.values?.[key];
        if (!value) ctx.report.missing.add(key);
        out.push(run(value || BLANK, { ...style, field: key }));
      }
    } else if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      out.push(...inlineRuns(part.slice(1, -1), { ...style, italic: true }, ctx));
    } else {
      out.push(run(part, style));
    }
  });
  return out;
};

const lineRuns = (lines, ctx) => {
  const out = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push({ text: '', br: true });
    out.push(...inlineRuns(line.trim(), {}, ctx));
  });
  return out;
};

const tableCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

/**
 * Parses a clause text into blocks.
 * @param {string} text
 * @param {object} options { values: {key: text|null}, fieldKeys: Set, blockKeys: Set, resolveBlock(key) → blocks, report }
 * `report` collects { used, unknown, missing, misplaced } (Sets) across calls.
 */
export const parseMarkup = (text, options) => {
  const ctx = { ...options };
  ctx.report = ctx.report || newReport();
  const blocks = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let paragraphLines = [];
  let list = null;
  let table = null;

  const flushParagraph = () => {
    if (paragraphLines.length) blocks.push({ type: 'paragraph', runs: lineRuns(paragraphLines, ctx), align: 'justify' });
    paragraphLines = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  const flushTable = () => {
    if (table) {
      const columns = Math.max(...table.rows.map((r) => r.cells.length));
      table.rows.forEach((r) => { while (r.cells.length < columns) r.cells.push({ runs: [run('')], align: 'left' }); });
      table.widths = Array.from({ length: columns }, () => Math.floor(100 / columns));
      blocks.push(table);
    }
    table = null;
  };
  const flushAll = () => { flushParagraph(); flushList(); flushTable(); };

  for (const line of lines) {
    if (!line.trim()) {
      flushAll();
      continue;
    }
    const blockKey = blockFieldLine(line);
    if (blockKey && ctx.blockKeys.has(blockKey)) {
      flushAll();
      ctx.report.used.add(blockKey);
      blocks.push(...(ctx.resolveBlock ? ctx.resolveBlock(blockKey) : []));
      continue;
    }
    if (TABLE_ROW.test(line) || (table && TABLE_RULE.test(line))) {
      flushParagraph();
      flushList();
      table = table || { type: 'table', rows: [] };
      if (TABLE_RULE.test(line)) {
        if (table.rows.length === 1) {
          table.rows[0].header = true;
          table.rows[0].cells.forEach((c) => { c.shade = true; c.runs = c.runs.map((r) => ({ ...r, bold: true })); });
        }
        continue;
      }
      table.rows.push({ cells: tableCells(line).map((c) => ({ runs: inlineRuns(c, {}, ctx), align: 'left' })) });
      continue;
    }
    const item = line.match(LIST_ITEM);
    if (item) {
      flushParagraph();
      flushTable();
      const ordered = Boolean(item[2]);
      if (list && list.ordered !== ordered) flushList();
      list = list || { type: 'list', ordered, items: [] };
      list.items.push(inlineRuns(item[3], {}, ctx));
      continue;
    }
    flushList();
    flushTable();
    paragraphLines.push(line);
  }
  flushAll();
  return blocks;
};

export const newReport = () => ({ used: new Set(), unknown: new Set(), missing: new Set(), misplaced: new Set() });
