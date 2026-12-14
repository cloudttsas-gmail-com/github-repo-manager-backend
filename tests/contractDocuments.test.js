import JSZip from 'jszip';
import { buildAmortization } from '../src/services/contractDocs/amortization.js';
import { composeContract, composeAmortization, composeOtrosi, mergeClauses, checkTemplateFields } from '../src/services/contractDocs/compose.js';
import { renderDocx } from '../src/services/contractDocs/renderDocx.js';
import { renderPdf } from '../src/services/contractDocs/renderPdf.js';
import { renderAmortizationXlsx } from '../src/services/contractDocs/renderXlsx.js';
import { parseMarkup, newReport } from '../src/services/contractDocs/markup.js';
import { MARBELLA_MODEL } from '../src/data/contractModels/marbella.js';
import { CONTRACT_FIELDS, percentField, countField } from '../src/services/contractDocs/fields.js';
import XLSX from 'xlsx';

// Synthetic data only: no buyer, agency or account here is real
const day = (iso) => new Date(`${iso}T12:00:00-05:00`);
const quota = (type, number, value, dueDate, extra = {}) => ({ _id: `${type}-${number}`, type, number, value, dueDate: day(dueDate), status: 'pendiente', amountPaid: 0, ...extra });

// 24 monthly quotas from Nov 2026 to Oct 2028 with cents, like a plan split by Operix
const monthly = Array.from({ length: 24 }, (_, i) => {
  const date = new Date(Date.UTC(2026, 10 + i, 5));
  const iso = date.toISOString().slice(0, 10);
  return quota('normal', i + 1, i === 23 ? 2333333.41 : 2333333.33, iso);
});
const initial = [
  quota('inicial', 0, 1000000, '2026-09-10', { status: 'pagado', amountPaid: 1000000, paymentDate: day('2026-09-10'), paymentMethod: 'Transferencia', paymentBank: 'Davivienda' }),
  quota('inicial', 1, 23000000, '2026-10-10', { amountPaid: 5000000, paymentDate: day('2026-09-25'), paymentMethod: 'Consignación' }),
];
const contract = { totalValue: 80000000, paymentDay: 5, contractDate: day('2026-09-10'), interestPolicy: { late: { rateMode: 'maxLegal' }, default: { afterDays: 90 } } };
const quotas = [...monthly, ...initial];
const sumCents = (values) => values.reduce((s, v) => s + Math.round(v * 100), 0) / 100;

describe('Amortization table from the stored quotas', () => {
  const a = buildAmortization({ contract, quotas });

  it('the total is the exact sum of the stored monthly quotas', () => {
    expect(a.months).toBe(24);
    expect(a.total).toBe(sumCents(monthly.map((q) => q.value)));
    expect(a.total).toBe(56000000);
    expect(a.financed).toBe(a.total);
    expect(a.rows.map((r) => r.value)).toEqual(monthly.map((q) => q.value));
  });

  it('TOTAL AÑO: each calendar year adds up on its last quota', () => {
    const withTotals = a.rows.filter((r) => r.yearTotal !== null);
    expect(withTotals.map((r) => r.label)).toEqual(['CUOTA N°2', 'CUOTA N°14', 'CUOTA N°24']);
    expect(withTotals.map((r) => r.yearTotal)).toEqual([
      sumCents(monthly.slice(0, 2).map((q) => q.value)),
      sumCents(monthly.slice(2, 14).map((q) => q.value)),
      sumCents(monthly.slice(14).map((q) => q.value)),
    ]);
    expect(sumCents(withTotals.map((r) => r.yearTotal))).toBe(a.total);
    expect(a.years.map((y) => y.year)).toEqual(['2026', '2027', '2028']);
  });

  it('running and no year totals', () => {
    const running = buildAmortization({ contract, quotas, yearTotals: 'running' });
    expect(running.rows[23].yearTotal).toBe(running.total);
    expect(running.rows[0].yearTotal).toBe(2333333.33);
    expect(buildAmortization({ contract, quotas, yearTotals: 'none' }).rows.every((r) => r.yearTotal === null)).toBe(true);
  });

  it('the initial quota: paid, part paid and the contract value check', () => {
    expect(a.initial.map((r) => [r.label, r.state, r.paid, r.pending])).toEqual([
      ['Separación', 'pagada', 1000000, 0],
      ['Cuota inicial 1', 'abonada', 5000000, 18000000],
    ]);
    expect(a.initialTotal).toBe(24000000);
    expect(a.grandTotal).toBe(80000000);
    expect(a.matchesContractValue).toBe(true);
    expect(buildAmortization({ contract: { totalValue: 90000000 }, quotas }).matchesContractValue).toBe(false);
  });

  it('interest variant splits each stored quota into capital and interest and ends at 0', () => {
    const financed = { ...contract, interestPolicy: { financing: { method: 'french', rateEA: 12 } } };
    const t = buildAmortization({ contract: financed, quotas, variant: 'interest' });
    expect(t.variant).toBe('interest');
    expect(t.total).toBe(56000000);
    t.rows.forEach((r) => expect(Math.round((r.capital + r.interest) * 100)).toBe(Math.round(r.value * 100)));
    expect(t.rows[23].balance).toBe(0);
    expect(Math.round((t.totalCapital + t.totalInterest) * 100)).toBe(Math.round(t.total * 100));
    expect(t.totalInterest).toBeGreaterThan(0);
    expect(t.rows[0].interest).toBeGreaterThan(t.rows[23].interest);
  });

  it('interest variant without a financing rate falls back to simple', () => {
    const t = buildAmortization({ contract, quotas, variant: 'interest' });
    expect(t.variant).toBe('simple');
    expect(t.variantFallback).toBe(true);
  });
});

const ctx = (overrides = {}) => ({
  contract,
  buyers: [{ name: 'Laura Prueba Ríos', idNumber: '1.000.000.001', expeditionPlace: 'Villavicencio', address: 'Calle 1 # 2-3', phone: '3000000001', email: 'laura@prueba.test' }],
  lot: { lotNumber: '12', manzana: 'B', stage: '2', area: 160, propertyType: 'lotes' },
  company: { name: 'Proyecto Demo', phone: '6010000000' },
  tenant: { name: 'Inmobiliaria Demo S.A.S.', nit: '900.000.000-1', city: 'Bogotá D.C.', address: 'Calle 9 # 9-99', phone: '6010000001', email: 'demo@inmobiliaria.test', legalRepresentative: { name: 'Representante Demo', idNumber: '10.000.000', idIssuedIn: 'Bogotá D.C.' } },
  bankAccounts: [{ banco: 'Davivienda', tipoCuenta: 'Ahorros', numeroCuenta: '000111222333' }, { banco: 'Banco de Bogotá', tipoCuenta: 'Corriente', numeroCuenta: '444555666' }],
  interest: contract.interestPolicy,
  amortization: buildAmortization({ contract, quotas }),
  sellerName: 'Asesor Demo',
  generatedByName: 'Persona Demo',
  overrides,
  now: day('2026-12-11'),
  ...overrides.__ctx,
});

describe('Marbella template composed with a contract', () => {
  const model = composeContract(MARBELLA_MODEL.content, ctx());
  const text = model.blocks.map((b) => [b.runs || [], ...(b.items || [])].map((runs) => runs.map((r) => r.text).join('')).join('\n')).join('\n');

  it('numbers the 19 clauses and their parágrafos', () => {
    expect(model.clauses).toHaveLength(19);
    expect(model.clauses[0].label).toBe('PRIMERA. – OBJETO:');
    expect(model.clauses[9].label).toBe('DÉCIMA. –');
    expect(model.clauses[18].label).toBe('DÉCIMA NOVENA. – NOTIFICACIONES:');
    expect(text).toContain('PARÁGRAFO 1: El proyecto PROYECTO DEMO');
    expect(text).toContain('PARÁGRAFO 3: En el evento de que el pago');
    // A clause with one parágrafo says PARÁGRAFO without a number
    expect(text).toContain('PARÁGRAFO: El presente contrato no podrá ser cedido');
  });

  it('fills the blanks from Operix: price in words, buyer, agency, accounts, terms', () => {
    expect(text).toContain('OCHENTA MILLONES DE PESOS M/CTE ($80.000.000)');
    expect(text).toContain('LAURA PRUEBA RÍOS, mayor de edad, identificado (a) con cédula de ciudadanía No. 1.000.000.001 de Villavicencio');
    expect(text).toContain('INMOBILIARIA DEMO S.A.S., empresa jurídica, identificada con el N.I.T. 900.000.000-1');
    expect(text).toContain('Banco Davivienda – Cuenta de ahorros No. 000111222333');
    expect(text).toContain('CINCUENTA Y SEIS MILLONES DE PESOS M/CTE ($56.000.000), será pagado por el(la) PROMITENTE COMPRADOR(A) en veinticuatro (24) cuotas mensuales, pagaderas dentro de los cinco (5) primeros días');
    expect(text).toContain('liquidados a la tasa máxima legalmente permitida');
    expect(text).toContain('superior a noventa (90) días calendario');
    expect(text).toContain('en la ciudad de Acacías – Meta, a los diez (10) días del mes de septiembre de dos mil veintiséis (2.026)');
    expect(model.missingFields).toEqual([]);
    expect(model.unknownFields).toEqual([]);
  });

  it('writes clause 4 from the initial quotas: what was paid and what is owed', () => {
    const list = model.blocks.find((b) => b.type === 'list' && b.items[0][0].text.startsWith('El día'));
    const items = list.items.map((runs) => runs.map((r) => r.text).join(''));
    expect(items).toEqual([
      'El día 10 de septiembre de 2026, el(la) PROMITENTE COMPRADOR(A) entregó la suma de UN MILLÓN DE PESOS M/CTE ($1.000.000), correspondiente a la separación del inmueble, la cual fue pagada por medio de Transferencia – Davivienda.',
      'El día 25 de septiembre de 2026, el(la) PROMITENTE COMPRADOR(A) entregó la suma de CINCO MILLONES DE PESOS M/CTE ($5.000.000), correspondiente a abono de la cuota inicial, la cual fue pagada por medio de Consignación.',
      'El día 10 de octubre de 2026, el(la) PROMITENTE COMPRADOR(A) pagará la suma de DIECIOCHO MILLONES DE PESOS M/CTE ($18.000.000), correspondiente al saldo de la cuota inicial.',
    ]);
  });

  it('the amortization table block has the Marbella layout', () => {
    const table = model.blocks.find((b) => b.role === 'amortization');
    const cells = (row) => row.cells.map((c) => c.runs.map((r) => r.text).join(''));
    expect(cells(table.rows[0])).toEqual(['VALOR A FINANCIAR $56.000.000 – 24 MESES']);
    expect(cells(table.rows[1])).toEqual(['FECHA', 'VALOR', 'CUBRIMIENTO', 'TOTAL AÑO']);
    expect(cells(table.rows[2])).toEqual(['05/11/2026', '$2.333.333', 'CUOTA N°1', '']);
    expect(cells(table.rows[3])).toEqual(['05/12/2026', '$2.333.333', 'CUOTA N°2', '$4.666.667']);
    expect(cells(table.rows[26])).toEqual(['TOTAL', '$56.000.000']);
    expect(table.rows).toHaveLength(24 + 3);
  });

  it('a missing value prints as a blank and is listed', () => {
    const noRep = composeContract(MARBELLA_MODEL.content, { ...ctx(), tenant: { name: 'Inmobiliaria Demo S.A.S.' } });
    expect(noRep.missingFields.map((f) => f.key)).toEqual(expect.arrayContaining(['representante_nombre', 'representante_documento', 'inmobiliaria_nit']));
  });

  it('a value given for one contract wins over Operix', () => {
    const own = composeContract(MARBELLA_MODEL.content, ctx({ comprador_lugar_expedicion: 'Acacías', ciudad_firma: 'Villavicencio' }));
    expect(own.values.comprador_lugar_expedicion).toEqual({ value: 'Acacías', source: 'contract' });
    expect(own.values.ciudad_firma.value).toBe('Villavicencio');
  });
});

describe('Clauses of one contract', () => {
  const base = [{ id: 'a', title: 'UNO', body: 'x' }, { id: 'b', title: 'DOS', body: 'y' }, { id: 'c', title: 'TRES', body: 'z' }];
  it('edits, removes and inserts clauses; numbering follows the final order', () => {
    const merged = mergeClauses(base, {
      edits: [{ clauseId: 'b', removed: true }, { clauseId: 'c', body: 'z2' }],
      extra: [{ id: 'e1', title: 'ESPECIAL', body: 'e', afterClauseId: 'a' }, { id: 'e2', title: 'FINAL', body: 'f' }],
    });
    expect(merged.map((c) => [c.id, c.source])).toEqual([['a', 'template'], ['e1', 'contract'], ['c', 'edited'], ['e2', 'contract']]);
    const model = composeContract({ title: 'T', clauses: base }, ctx(), { edits: [{ clauseId: 'b', removed: true }], extra: [{ id: 'e1', title: 'Especial', body: 'e', afterClauseId: 'a' }] });
    expect(model.clauses.map((c) => c.label)).toEqual(['PRIMERA. – UNO:', 'SEGUNDA. – ESPECIAL:', 'TERCERA. – TRES:']);
  });
});

describe('Text marks', () => {
  const parse = (text) => parseMarkup(text, { values: { comprador_nombre: 'ANA' }, fieldKeys: new Set(['comprador_nombre', 'tabla_amortizacion']), blockKeys: new Set(['tabla_amortizacion']), resolveBlock: () => [{ type: 'table', rows: [] }], report: newReport() });
  it('bold, italic, lists, tables and fields', () => {
    const blocks = parse('Hola **{{comprador_nombre}}** y *nota*\n\n- uno\n- dos\n\n1. a\n2. b\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n{{tabla_amortizacion}}');
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'list', 'list', 'table', 'table']);
    expect(blocks[0].runs).toEqual([{ text: 'Hola ' }, { text: 'ANA', bold: true, field: 'comprador_nombre' }, { text: ' y ' }, { text: 'nota', italic: true }]);
    expect(blocks[1].ordered).toBe(false);
    expect(blocks[2].ordered).toBe(true);
    expect(blocks[3].rows[0].header).toBe(true);
    expect(blocks[3].rows).toHaveLength(2);
  });
  it('template check: unknown fields and block fields inside a sentence', () => {
    expect(checkTemplateFields({ preamble: '{{no_existe}} y {{tabla_amortizacion}} aquí', clauses: [] })).toEqual({ unknownFields: ['no_existe'], misplacedFields: ['tabla_amortizacion'] });
    expect(checkTemplateFields(MARBELLA_MODEL.content)).toEqual({ unknownFields: [], misplacedFields: [] });
  });
});

describe('Field registry', () => {
  it('keys are unique and a project rule is one line', () => {
    const keys = CONTRACT_FIELDS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    const rule = percentField('penalidad_desistimiento', 'Penalidad', (c) => c.company.contractRules?.withdrawalPenaltyPercent);
    expect(rule.resolve({ company: { contractRules: { withdrawalPenaltyPercent: 20 } } })).toBe('veinte por ciento (20 %)');
    expect(rule.resolve({ company: {} })).toBeNull();
    expect(countField('plazo', 'Plazo', (c) => c.company.months).resolve({ company: { months: 24 } })).toBe('veinticuatro (24)');
  });
});

const unzip = async (buffer) => {
  const zip = await JSZip.loadAsync(buffer);
  return zip.file('word/document.xml').async('string');
};
const tables = (xml) => [...xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)].map((m) => m[1]);
const rowsOf = (tbl) => (tbl.match(/<w:tr[ >]/g) || []).length;

describe('Word and PDF files', () => {
  it('the contract opens as a Word file with the amortization as a real table (N + header + total rows)', async () => {
    const model = composeContract(MARBELLA_MODEL.content, ctx());
    const buffer = await renderDocx(model, { title: 'Contrato' });
    expect(buffer.subarray(0, 2).toString()).toBe('PK');
    const xml = await unzip(buffer);
    const amortization = tables(xml).find((t) => t.includes('VALOR A FINANCIAR'));
    expect(amortization).toBeDefined();
    expect(rowsOf(amortization)).toBe(24 + 3);
    expect(amortization).toContain('CUOTA N°24');
    expect(amortization).toContain('$56.000.000');
    expect(xml).toContain('DÉCIMA NOVENA. – NOTIFICACIONES:');
    expect(xml).toContain('w:numPr');
  });

  it('the PDF has the same document', async () => {
    const model = composeContract(MARBELLA_MODEL.content, ctx());
    const pdf = await renderPdf(model, { title: 'Contrato' });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(10000);
  });

  it('amortization alone: Word, PDF and Excel with SUM totals equal to the quotas', async () => {
    const c = ctx();
    const model = composeAmortization(c);
    const xml = await unzip(await renderDocx(model));
    const monthlyTable = tables(xml).find((t) => t.includes('VALOR A FINANCIAR'));
    expect(rowsOf(monthlyTable)).toBe(24 + 3);
    expect((await renderPdf(model)).subarray(0, 5).toString()).toBe('%PDF-');

    const book = XLSX.read(renderAmortizationXlsx(c.amortization, { values: model.values }), { type: 'buffer' });
    const sheet = book.Sheets[book.SheetNames[0]];
    const cells = Object.entries(sheet).filter(([, cell]) => cell && cell.f);
    const totals = cells.map(([, cell]) => cell.v);
    expect(totals).toEqual(expect.arrayContaining([24000000, 56000000]));
    expect(cells.some(([, cell]) => /^SUM\(B\d+:B\d+\)$/.test(cell.f))).toBe(true);
  });

  it('an otrosí from a registered amendment, with the new table when the quotas changed', async () => {
    const entry = { kind: 'otrosi', reason: 'El comprador pidió cambiar el día de pago.', changes: { paymentDay: { from: 5, to: 15 }, quotas: [{ number: 1 }] }, documentClauses: [{ title: 'Entrega', body: 'La entrega será en **2028**.' }] };
    const model = composeOtrosi(ctx(), entry, { number: 2, content: MARBELLA_MODEL.content });
    const text = model.blocks.map((b) => (b.runs || []).map((r) => r.text).join('')).join('\n');
    expect(model.blocks[0].text).toBe('OTROSÍ No. 2 AL CONTRATO DE PROMESA DE COMPRAVENTA');
    expect(text).toContain('PRIMERA. – MODIFICACIÓN: Las partes modifican el contrato así:');
    expect(text).toContain('SEGUNDA. – ENTREGA: La entrega será en 2028.');
    expect(text).toContain('TERCERA. – VIGENCIA:');
    expect(model.blocks.some((b) => b.role === 'amortization')).toBe(true);
    const xml = await unzip(await renderDocx(model));
    expect(xml).toContain('pasa del día 5 al día 15');
  });
});
