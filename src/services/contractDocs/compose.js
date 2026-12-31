import { clauseOrdinal, longDate, shortDate } from '../../utils/numberToWords.js';
import { CONTRACT_FIELDS, FIELDS_BY_KEY, BLOCK_FIELD_KEYS, resolveFieldValues, money } from './fields.js';
import { parseMarkup, newReport, BLANK } from './markup.js';
import { run, bold, paragraph, amortizationTable, initialQuotasTable } from './blocks.js';
import { signatureDocumentName } from '../../utils/identityDocument.js';

/**
 * Turns a template version (or the built-in otrosí and amortization layouts) plus one contract's
 * context into the document model the Word and PDF renderers draw.
 */

export const DEFAULT_SETTINGS = Object.freeze({
  sellerLabel: 'EL PROMITENTE VENDEDOR',
  buyerLabel: 'EL (LA) PROMITENTE (S) COMPRADOR (A) (ES)',
  buyerShort: 'el(la) PROMITENTE COMPRADOR(A)',
  signingCity: '',
  amortization: Object.freeze({ variant: 'simple', yearTotals: 'year_end' }),
  showLogo: true,
});

export const settingsOf = (content) => ({
  ...DEFAULT_SETTINGS,
  ...(content?.settings || {}),
  amortization: { ...DEFAULT_SETTINGS.amortization, ...(content?.settings?.amortization || {}) },
});

const fieldKeys = new Set(CONTRACT_FIELDS.map((f) => f.key));

const parserFor = (ctx, values, report) => ({
  values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.value])),
  fieldKeys,
  blockKeys: BLOCK_FIELD_KEYS,
  resolveBlock: (key) => FIELDS_BY_KEY.get(key).resolve(ctx),
  report,
});

/** «PRIMERA. – OBJETO:» or «DÉCIMA. –» for a clause without a title. */
export const clauseLabel = (number, title) => {
  const head = `${clauseOrdinal(number)}.`;
  const name = String(title || '').trim().replace(/[:.]+$/, '');
  return name ? `${head} – ${name.toLocaleUpperCase('es-CO')}:` : `${head} –`;
};

const withLead = (blocks, label) => {
  const [first, ...rest] = blocks;
  if (first?.type === 'paragraph') return [{ ...first, runs: [bold(label), run(' '), ...first.runs] }, ...rest];
  return [paragraph([bold(label)]), ...blocks];
};

/**
 * The clauses of a contract: the template's, with this contract's edits and extra clauses.
 * `edits` [{ clauseId, title, body, paragraphs, removed }]; `extra` [{ id, title, body, paragraphs, afterClauseId }].
 */
export const mergeClauses = (templateClauses = [], { edits = [], extra = [] } = {}) => {
  const editOf = new Map(edits.map((e) => [String(e.clauseId), e]));
  const merged = [];
  for (const clause of templateClauses) {
    const edit = editOf.get(String(clause.id));
    if (edit?.removed) continue;
    merged.push({
      id: String(clause.id),
      title: edit?.title ?? clause.title,
      body: edit?.body ?? clause.body,
      paragraphs: edit?.paragraphs ?? clause.paragraphs ?? [],
      source: edit ? 'edited' : 'template',
    });
  }
  for (const clause of extra) {
    const item = { id: String(clause.id), title: clause.title, body: clause.body, paragraphs: clause.paragraphs || [], source: 'contract' };
    const at = clause.afterClauseId ? merged.findIndex((c) => c.id === String(clause.afterClauseId)) : -1;
    if (at >= 0) {
      // After the anchor and any extra clauses already placed after it
      let index = at + 1;
      while (merged[index]?.source === 'contract' && merged[index].after === String(clause.afterClauseId)) index += 1;
      merged.splice(index, 0, { ...item, after: String(clause.afterClauseId) });
    } else {
      merged.push(item);
    }
  }
  return merged;
};

const clauseBlocks = (clause, number, parse) => {
  const blocks = withLead(parse(clause.body), clauseLabel(number, clause.title));
  const paragraphs = (clause.paragraphs || []).filter((p) => String(p || '').trim());
  paragraphs.forEach((text, i) => {
    const label = paragraphs.length === 1 ? 'PARÁGRAFO:' : `PARÁGRAFO ${i + 1}:`;
    blocks.push(...withLead(parse(text), label));
  });
  return blocks;
};

const signatureParties = (ctx, values, settings) => {
  const v = (key) => values[key]?.value || BLANK;
  const seller = {
    heading: settings.sellerLabel,
    lines: [v('inmobiliaria_nombre'), `N.I.T. ${v('inmobiliaria_nit')}`, `Representante legal: ${v('representante_nombre')}`, `C.C. No. ${v('representante_documento')}`],
  };
  const buyers = (ctx.buyers?.length ? ctx.buyers : [{}]).map((b) => ({
    heading: settings.buyerLabel,
    lines: [String(b.name || BLANK).toLocaleUpperCase('es-CO'), `${signatureDocumentName(b)} No. ${b.idNumber || '______________'}${b.expeditionPlace ? ` de ${b.expeditionPlace}` : ' de _________'}`],
  }));
  return { type: 'signatures', parties: [seller, ...buyers] };
};

const finishReport = (report) => ({
  unknownFields: [...report.unknown],
  misplacedFields: [...report.misplaced],
  missingFields: [...report.missing].map((key) => ({ key, label: FIELDS_BY_KEY.get(key)?.label || key })),
  usedFields: [...report.used],
});

/**
 * A contract from a template version.
 * @param {object} content  { title, preamble, clausesHeading, clauses, closing, afterSignatures, settings }
 * @param {object} ctx      document context (fields.js)
 * @param {object} options  { edits, extra } of this contract
 */
export const composeContract = (content, ctx, { edits = [], extra = [] } = {}) => {
  const settings = settingsOf(content);
  const fullCtx = { ...ctx, settings };
  const values = resolveFieldValues(fullCtx);
  const report = newReport();
  const parse = (text) => parseMarkup(text, parserFor(fullCtx, values, report));

  const blocks = [{ type: 'title', text: content.title || 'CONTRATO' }];
  blocks.push(...parse(content.preamble));
  if (content.clausesHeading) blocks.push(paragraph([bold(content.clausesHeading)], { align: 'left' }));
  const clauses = mergeClauses(content.clauses, { edits, extra });
  clauses.forEach((clause, i) => blocks.push(...clauseBlocks(clause, i + 1, parse)));
  blocks.push(...parse(content.closing));
  blocks.push(signatureParties(fullCtx, values, settings));
  blocks.push(...parse(content.afterSignatures));

  return {
    blocks,
    values,
    clauses: clauses.map((c, i) => ({ id: c.id, number: i + 1, label: clauseLabel(i + 1, c.title), title: c.title || '', source: c.source })),
    ...finishReport(report),
  };
};

/** Validates a template's texts: only known fields, block fields alone in their paragraph. */
export const checkTemplateFields = (content) => {
  const report = newReport();
  const options = { values: {}, fieldKeys, blockKeys: BLOCK_FIELD_KEYS, resolveBlock: () => [], report };
  const texts = [content.preamble, content.closing, content.afterSignatures,
    ...(content.clauses || []).flatMap((c) => [c.body, ...(c.paragraphs || [])])];
  texts.forEach((text) => parseMarkup(text, options));
  return { unknownFields: [...report.unknown], misplacedFields: [...report.misplaced] };
};

const CHANGE_LINES = {
  paymentDay: (c) => `El día de pago de las cuotas mensuales pasa del día ${c.from ?? '-'} al día ${c.to} de cada mes.`,
  initialDeadline: (c) => `La fecha límite para pagar la cuota inicial pasa del ${longDate(c.from) || '-'} al ${longDate(c.to)}.`,
  installmentsCount: (c) => `El número de cuotas mensuales pasa de ${c.from ?? '-'} a ${c.to}.`,
  totalValue: (c) => `El precio del contrato pasa de ${money(c.from)} a ${money(c.to)}.`,
};

/**
 * An otrosí to a signed contract, from a registered amendment (planHistory kind 'otrosi'): who
 * signs, the reason, each change, the new amortization table when the quotas changed, the
 * clauses written for it and the clause that keeps the rest of the contract.
 */
export const composeOtrosi = (ctx, entry, { number = 1, content } = {}) => {
  const settings = settingsOf(content);
  const fullCtx = { ...ctx, settings };
  const values = resolveFieldValues(fullCtx);
  const report = newReport();
  const parse = (text) => parseMarkup(text, parserFor(fullCtx, values, report));
  const v = (key) => values[key]?.value || BLANK;
  const contractDate = ctx.contract?.signedAt || ctx.contract?.contractDate;

  const blocks = [{ type: 'title', text: `OTROSÍ No. ${number} AL ${String(content?.title || 'CONTRATO DE PROMESA DE COMPRAVENTA').toLocaleUpperCase('es-CO')}` }];
  blocks.push(paragraph([run(`Entre los suscritos a saber, ${v('inmobiliaria_nombre')}, identificada con el N.I.T. ${v('inmobiliaria_nit')}, representada legalmente por ${v('representante_nombre')}, identificado con ${v('representante_tipo_documento')} No. ${v('representante_documento')}, en adelante ${settings.sellerLabel}, por una parte y, por la otra, ${v('compradores_identificacion')}, en adelante ${settings.buyerLabel}, acuerdan suscribir el presente otrosí al contrato firmado ${contractDate ? `el ${longDate(contractDate)}` : ''} sobre el inmueble ${v('lote_nombre')} del proyecto ${v('proyecto_nombre')}, que se rige por las siguientes:`)]));
  if (entry.reason) {
    blocks.push(paragraph([bold('CONSIDERACIONES:')], { align: 'left' }));
    blocks.push(paragraph([run(entry.reason)]));
  }
  blocks.push(paragraph([bold('CLÁUSULAS:')], { align: 'left' }));

  const clauses = [];
  const changes = entry.changes || {};
  const lines = Object.entries(CHANGE_LINES).filter(([key]) => changes[key]).map(([key, line]) => line(changes[key]));
  if (lines.length) {
    const body = [paragraph([run('Las partes modifican el contrato así:')]), { type: 'list', ordered: false, items: lines.map((l) => [run(l)]) }];
    if (Array.isArray(changes.quotas) && changes.quotas.length) {
      body.push(paragraph([run('En consecuencia, el saldo se pagará según la siguiente tabla, que reemplaza la anterior:')]));
      body.push(...amortizationTable(fullCtx));
    }
    clauses.push({ title: 'MODIFICACIÓN', blocks: body });
  }
  (entry.documentClauses || []).forEach((c) => clauses.push({ title: c.title, blocks: parse(c.body) }));
  clauses.push({ title: 'VIGENCIA', blocks: [paragraph([run('Las demás cláusulas del contrato que no se modifican expresamente en este otrosí continúan vigentes y sin cambios.')])] });
  clauses.forEach((c, i) => blocks.push(...withLead(c.blocks, clauseLabel(i + 1, c.title))));

  blocks.push(paragraph([run(`Para constancia se firma en ${v('ciudad_firma')}, ${v('fecha_firma')}, en dos ejemplares del mismo tenor.`)]));
  blocks.push(signatureParties(fullCtx, values, settings));
  return { blocks, values, ...finishReport(report) };
};

/** The amortization table alone (contract detail download), with or without a template. */
export const composeAmortization = (ctx, { settings: own } = {}) => {
  const settings = settingsOf({ settings: own });
  const fullCtx = { ...ctx, settings };
  const values = resolveFieldValues(fullCtx);
  const v = (key) => values[key]?.value || '—';
  const a = ctx.amortization;
  const blocks = [
    { type: 'title', text: 'TABLA DE AMORTIZACIÓN' },
    {
      type: 'table',
      role: 'facts',
      widths: [30, 70],
      rows: [
        ['Comprador', v('compradores_nombres')],
        ['Cédula', v('comprador_documento')],
        ['Inmueble', v('lote_nombre')],
        ['Proyecto', v('proyecto_nombre')],
        ['Valor del contrato', `${v('precio_numero')} (${v('precio_letras')})`],
        ['Cuota inicial', a.initial.length ? money(a.initialTotal) : '—'],
        ['Valor a financiar', a.months ? `${money(a.total)} en ${a.months} ${a.months === 1 ? 'cuota' : 'cuotas'}` : '—'],
      ].map(([label, value]) => ({ cells: [{ runs: [bold(label)], align: 'left' }, { runs: [run(value)], align: 'left' }] })),
    },
  ];
  if (a.initial.length) {
    blocks.push(paragraph([bold('CUOTA INICIAL')], { align: 'left' }));
    blocks.push(...initialQuotasTable(fullCtx));
  }
  blocks.push(paragraph([bold('CUOTAS MENSUALES')], { align: 'left' }));
  blocks.push(...amortizationTable(fullCtx));
  if (!a.matchesContractValue) {
    blocks.push(paragraph([run(`Atención: las cuotas suman ${money(a.grandTotal)} y el valor del contrato es ${money(ctx.contract?.totalValue)}.`, { italic: true })]));
  }
  blocks.push(paragraph([run(`Generada el ${shortDate(ctx.now || new Date())} con las cuotas registradas en Operix.`, { italic: true })], { align: 'left' }));
  return { blocks, values };
};
