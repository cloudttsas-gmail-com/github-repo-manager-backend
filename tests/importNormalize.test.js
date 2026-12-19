import XLSX from 'xlsx';
import { portfolioFieldCatalog } from '../src/data/portfolioFields.js';
import { PROBLEM_TEXTS, CLEANING_LABELS } from '../src/data/importProblems.js';
import { normalizeFile, normalizedWorkbook, parseNumberText, readDate } from '../src/services/importNormalize.service.js';

// Import wizard, step B: a client's own file turned into the Operix template (importNormalize.service.js).
// Every person, cédula and amount is made up.
const catalog = portfolioFieldCatalog('lotes');
const today = new Date('2026-12-18T17:00:00Z');

const HEAD = ['No.', 'ETAPA', 'MANZANA', 'LOTE', 'ESTADO', 'CONTRATO', 'FECHA CONTRATO', 'VALOR TOTAL', 'PRECIO LISTA', 'CC', 'NOMBRE', 'CELULAR',
  'NUMERO CUOTAS', 'FECHA INICIO', 'VALOR CUOTAS', 'CUOTA INICIAL 1', 'CUOTA #1', 'METODO', 'CUOTA #2', 'METODO', 'ZONA', 'OBSERVACIONES'];
const FIELDS = {
  stage: 'ETAPA', block: 'MANZANA', unit: 'LOTE', unitState: 'ESTADO', signed: 'CONTRATO', contractDate: 'FECHA CONTRATO', totalValue: 'VALOR TOTAL',
  listPrice: 'PRECIO LISTA', buyerId: 'CC', buyerName: 'NOMBRE', phone1: 'CELULAR', quotaCount: 'NUMERO CUOTAS', startDate: 'FECHA INICIO',
  quotaValue: 'VALOR CUOTAS', notes: 'OBSERVACIONES',
};
const at = (header) => ({ header, occurrence: 1, index: HEAD.indexOf(header) });
const profile = (extra = {}) => ({
  template: 'portfolio',
  sheet: { name: 'INVENTARIO', headerRow: 3 },
  fields: Object.fromEntries(Object.entries(FIELDS).map(([key, header]) => [key, at(header)])),
  repeated: {
    initialQuotas: { start: at('CUOTA INICIAL 1'), size: 1, count: 1, parts: { paid: 0 } },
    quotas: { start: at('CUOTA #1'), size: 2, count: 2, parts: { paid: 0, method: 1 } },
  },
  notes: [at('ZONA')],
  ignored: [at('No.')],
  values: {},
  dates: { order: 'dmy' },
  ...extra,
});

// A sale that reads clean: sold, signed, 2 quotas of 1.000.000 paid, plan of 10 quotas after 2.000.000 of initial
const sale = (n, change = {}) => {
  const base = {
    'No.': n, ETAPA: 1, MANZANA: 'A', LOTE: n, ESTADO: 'VENDIDO', CONTRATO: 'SI', 'FECHA CONTRATO': '10/01/2025', 'VALOR TOTAL': 12000000,
    'PRECIO LISTA': 12000000, CC: 52000000 + n * 137, NOMBRE: `Comprador Inventado ${n}`, CELULAR: 3105550000 + n, 'NUMERO CUOTAS': 10,
    'FECHA INICIO': '05/02/2025', 'VALOR CUOTAS': 1000000, 'CUOTA INICIAL 1': 2000000, 'CUOTA #1': 1000000, 'CUOTA #2': 1000000, ZONA: null, OBSERVACIONES: null,
    ...change,
  };
  const line = HEAD.map((header) => base[header] ?? null);
  line[HEAD.indexOf('METODO')] = change.method ?? 'Efectivo';
  return line;
};
const file = (rows, { merges } = {}) => {
  const sheet = XLSX.utils.aoa_to_sheet([['MATRIZ DE PRUEBA'], [], HEAD, ...rows], { cellDates: true });
  if (merges) sheet['!merges'] = merges;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, 'INVENTARIO');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const run = (rows, extra, options) => normalizeFile(file(rows, options), { catalog, profile: profile(extra), today });
const cell = (result, row, header) => result.rows.find((r) => r.row === row).cells[result.headers.indexOf(header)];
const problem = (result, kind) => result.problems.find((p) => p.kind === kind);
const rowsOf = (result, kind) => (problem(result, kind)?.rows || []).map((r) => r.row);

describe('Import wizard: reading a value', () => {
  test('a date in any of its forms becomes day/month/year text', () => {
    expect(readDate(new Date(Date.UTC(2025, 0, 10))).value).toBe('10/01/2025');
    expect(readDate(45667)).toMatchObject({ value: '10/01/2025', cleaned: 'dateSerial' });
    expect(readDate('5/2/25')).toMatchObject({ value: '05/02/2025', text: true, ambiguous: true });
    expect(readDate('2025-03-15')).toEqual({ value: '15/03/2025', cleaned: 'dateText' });
    expect(readDate('25/03/2025')).toMatchObject({ value: '25/03/2025', evidence: 'dmy', ambiguous: false });
  });

  test('month first is read only when the person says so', () => {
    expect(readDate('03/25/2025').issue).toBe('dateInvalid');
    expect(readDate('03/25/2025', 'mdy')).toMatchObject({ value: '25/03/2025', evidence: 'mdy' });
    expect(readDate('02/05/2025', 'mdy').value).toBe('05/02/2025');
  });

  test('what is not a date is never guessed', () => {
    expect(readDate('22/5/0226').issue).toBe('dateYear');
    expect(readDate('30/072025').issue).toBe('dateInvalid');
    expect(readDate('17//07/2025').issue).toBe('dateInvalid');
    expect(readDate('D').issue).toBe('dateInvalid');
    expect(readDate(6620285).issue).toBe('dateInvalid');
    expect(readDate(0).issue).toBe('dateZero');
    expect(readDate(new Date(Date.UTC(1899, 11, 30))).issue).toBe('dateZero');
    expect(readDate('31/02/2025').issue).toBe('dateInvalid');
  });

  test('a number written as text is read as the importer reads it', () => {
    expect(parseNumberText('1.250.000')).toBe(1250000);
    expect(parseNumberText('$ 1,250,000')).toBe(1250000);
    expect(parseNumberText('125,5')).toBe(125.5);
    expect(parseNumberText('1.250.000,50')).toBe(1250000.5);
    expect(parseNumberText('-3000')).toBe(-3000);
    expect(parseNumberText('12 cuotas')).toBeNull();
    expect(parseNumberText('N/A')).toBeNull();
  });

  test('every problem and every cleaning the service reports has its texts', () => {
    Object.values(PROBLEM_TEXTS).forEach((text) => {
      expect(['reject', 'critical', 'confirm', 'complete']).toContain(text.level);
      expect(text.title.length).toBeGreaterThan(5);
      expect(text.what.length).toBeGreaterThan(20);
      expect(text.todo.length).toBeGreaterThan(10);
    });
    Object.values(CLEANING_LABELS).forEach((label) => expect(label.length).toBeGreaterThan(5));
  });
});

describe('Import wizard: a file into the template', () => {
  test('the rows come out in the template, with the row of the file they come from', () => {
    const result = run([sale(1), sale(2)]);
    expect(result.headers.slice(0, 4)).toEqual(['', 'ETAPA', 'MANZANA', 'LOTE']);
    expect(result.headers).toEqual(expect.arrayContaining(['CUOTA INICIAL 1', 'CUOTA #1', 'CUOTA #2', 'METODO DE PAGO', 'OBSERVACIONES']));
    expect(result.headers).not.toContain('CUOTA #3');
    expect(result.headers).not.toContain('RECAUDADO');
    expect(result.rows.map((r) => r.row)).toEqual([4, 5]);
    expect(cell(result, 4, 'ESTADO DEL LOTE')).toBe('Vendido');
    expect(cell(result, 4, 'CONTRATO FIRMADO')).toBe('Si');
    expect(cell(result, 4, 'FECHA CONTRATO (SELECCIONAR)')).toBe('10/01/2025');
    expect(cell(result, 4, 'CEDULA')).toBe('52000137');
    expect(cell(result, 4, 'TELEFONO N1')).toBe('3105550001');
    expect(cell(result, 4, 'CUOTA #2')).toBe(1000000);
    expect(result.result).toMatchObject({ rowsRead: 2, rowsOut: 2, sales: 2, buyers: 2, payments: 6, collected: 8000000 });
    expect(result.cuadre.ok).toBe(true);
    expect(result.problems).toEqual([]);
    const { workbook, rowNumbers } = normalizedWorkbook(result);
    expect(rowNumbers).toEqual([4, 5]);
    expect(XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: null })).toHaveLength(2);
  });

  test('a word without a rule stays empty and is reported; the person\'s rule translates it', () => {
    const rows = [sale(1, { ESTADO: 'LIBRE/VENDIDO' }), sale(2, { ESTADO: 'Disponible', CC: null, NOMBRE: null, 'CUOTA INICIAL 1': null, 'CUOTA #1': null, 'CUOTA #2': null }), sale(3, { ESTADO: 'FIRMADO' })];
    const first = run(rows);
    const states = first.values.lists.find((l) => l.field === 'unitState');
    expect(states).toMatchObject({ header: 'ESTADO DEL LOTE', options: ['Disponible', 'Apartado', 'Vendido'], unresolved: 1 });
    expect(states.values[0]).toMatchObject({ key: 'libre/vendido', value: 'LIBRE/VENDIDO', rows: 1, to: null, source: 'none', firstRows: [4] });
    expect(states.values.find((v) => v.key === 'firmado')).toMatchObject({ to: 'Vendido', source: 'known' });
    expect(cell(first, 4, 'ESTADO DEL LOTE')).toBeNull();
    expect(rowsOf(first, 'valueWithoutRule')).toEqual([4]);

    const second = run(rows, { values: { unitState: { 'libre/vendido': 'Vendido' } } });
    expect(cell(second, 4, 'ESTADO DEL LOTE')).toBe('Vendido');
    expect(second.values.lists.find((l) => l.field === 'unitState').values.find((v) => v.key === 'libre/vendido')).toMatchObject({ to: 'Vendido', source: 'chosen' });
    expect(problem(second, 'valueWithoutRule')).toBeUndefined();
  });

  test('an empty state is a value the person decides: Operix would import the unit as sold', () => {
    const empty = { ESTADO: null, CC: null, NOMBRE: null, 'CUOTA INICIAL 1': null, 'CUOTA #1': null, 'CUOTA #2': null };
    const first = run([sale(1), sale(2, empty)]);
    expect(first.values.lists.find((l) => l.field === 'unitState').values.find((v) => v.key === '')).toMatchObject({ value: '', rows: 1, source: 'none' });
    expect(rowsOf(first, 'stateEmpty')).toEqual([5]);
    const second = run([sale(1), sale(2, empty)], { values: { unitState: { '': 'Disponible' } } });
    expect(cell(second, 5, 'ESTADO DEL LOTE')).toBe('Disponible');
    expect(problem(second, 'stateEmpty')).toBeUndefined();
  });

  test('what it cleans by itself is only counted', () => {
    const result = run([sale(1, { CC: '52.000.137', CELULAR: '310 555 0001', 'VALOR TOTAL': '12.000.000', 'NUMERO CUOTAS': '10 cuotas', 'FECHA INICIO': 45693, NOMBRE: ' Comprador Inventado 1 ' })]);
    expect(cell(result, 4, 'CEDULA')).toBe('52000137');
    expect(cell(result, 4, 'TELEFONO N1')).toBe('3105550001');
    expect(cell(result, 4, 'VALOR TOTAL')).toBe(12000000);
    expect(cell(result, 4, 'NUMERO DE CUOTAS ')).toBe(10);
    expect(cell(result, 4, 'FECHA INICIO CUOTAS')).toBe('05/02/2025');
    expect(cell(result, 4, 'NOMBRE')).toBe('Comprador Inventado 1');
    const kinds = Object.fromEntries(result.values.cleaning.map((c) => [c.kind, c.count]));
    expect(kinds).toMatchObject({ idDots: 1, phoneSpaces: 1, numberText: 1, numberWithText: 1, dateSerial: 1, spaces: 1, dateText: 1 });
    expect(result.problems).toEqual([]);
    expect(result.preview.rows[0].changed[result.headers.indexOf('CEDULA')]).toBe('52.000.137');
    // Text that is not a number stays out, and the sums say that money was not read
    const unread = run([sale(1, { 'VALOR TOTAL': 'doce millones' })]);
    expect(rowsOf(unread, 'textInNumber')).toEqual([4]);
    expect(unread.cuadre).toMatchObject({ ok: true, explained: true });
  });

  test('a date that cannot be read stays empty, with its row and what was written', () => {
    const result = run([sale(1, { 'FECHA CONTRATO': '22/5/0226' }), sale(2, { 'FECHA INICIO': '30/072025' }), sale(3, { 'FECHA CONTRATO': 0 })]);
    expect(cell(result, 4, 'FECHA CONTRATO (SELECCIONAR)')).toBeNull();
    expect(rowsOf(result, 'dateYear')).toEqual([4]);
    expect(rowsOf(result, 'dateInvalid')).toEqual([5]);
    expect(rowsOf(result, 'dateZero')).toEqual([6]);
    expect(result.values.dates).toMatchObject({ order: 'dmy', unreadableCount: 2 });
    expect(result.values.dates.unreadable[0]).toMatchObject({ row: 4, value: '22/5/0226', column: 'G · FECHA CONTRATO' });
  });

  test('the file says whether its dates are day first or month first', () => {
    const monthFirst = [sale(1, { 'FECHA CONTRATO': '01/25/2025', 'FECHA INICIO': '02/05/2025' }), sale(2, { 'FECHA CONTRATO': '01/13/2025' })];
    const asDay = run(monthFirst);
    expect(asDay.values.dates).toMatchObject({ suggested: 'mdy', unreadableCount: 2 });
    const asMonth = run(monthFirst, { dates: { order: 'mdy' } });
    expect(asMonth.values.dates).toMatchObject({ order: 'mdy', unreadableCount: 0 });
    expect(cell(asMonth, 4, 'FECHA CONTRATO (SELECCIONAR)')).toBe('25/01/2025');
    expect(cell(asMonth, 4, 'FECHA INICIO CUOTAS')).toBe('05/02/2025');
    expect(run([sale(1)]).values.dates).toMatchObject({ suggested: null, ambiguous: 2 });
  });

  test('a merged cell repeats the buyer in each row and never the money', () => {
    const rows = [sale(1), sale(2, { CC: null, NOMBRE: null, 'VALOR TOTAL': null, 'CUOTA #1': null, 'CUOTA #2': null, 'CUOTA INICIAL 1': null, 'PRECIO LISTA': 12000000 })];
    const col = (header) => HEAD.indexOf(header);
    const merge = (header) => ({ s: { r: 3, c: col(header) }, e: { r: 4, c: col(header) } });
    const result = run(rows, {}, { merges: [merge('CC'), merge('NOMBRE'), merge('VALOR TOTAL'), merge('CUOTA #1')] });
    expect(cell(result, 5, 'CEDULA')).toBe('52000137');
    expect(cell(result, 5, 'NOMBRE')).toBe('Comprador Inventado 1');
    expect(cell(result, 5, 'VALOR TOTAL')).toBeNull();
    expect(cell(result, 5, 'CUOTA #1')).toBeNull();
    expect(problem(result, 'mergedMoney')).toMatchObject({ level: 'critical', count: 2 });
    expect(result.values.cleaning.find((c) => c.kind === 'mergedRepeated').count).toBe(2);
    expect(result.cuadre.ok).toBe(true);
  });

  test('a repeated unit keeps its first row; a row without unit does not get in; the totals say so', () => {
    const result = run([sale(1), sale(1, { CC: 60000001 }), sale(2, { LOTE: null }), HEAD.map((h) => (h === 'ETAPA' ? 1 : null))]);
    expect(result.rows.map((r) => r.row)).toEqual([4]);
    expect(rowsOf(result, 'duplicateUnit')).toEqual([4, 5]);
    expect(problem(result, 'rowWithoutUnit')).toMatchObject({ level: 'reject', count: 1 });
    expect(result.result.leftOut).toEqual([{ row: 5, why: 'Unidad repetida (fila 4)' }, { row: 6, why: 'No tiene unidad' }]);
    expect(result.values.cleaning.find((c) => c.kind === 'emptyRows').count).toBe(1);
    expect(result.cuadre).toMatchObject({ ok: false, explained: true });
    const total = result.cuadre.checks.find((c) => c.label === 'VALOR TOTAL');
    expect(total).toMatchObject({ original: 36000000, normalized: 12000000, ok: false, note: 'La diferencia está en las filas que no entran' });
    expect(result.cuadre.checks.find((c) => c.label === 'Unidades en estado Vendido')).toMatchObject({ original: 3, normalized: 1, ok: false });
  });

  test('a row of totals is not a unit and its money is not counted twice', () => {
    const blankLine = () => HEAD.map(() => null);
    const labelled = blankLine(); labelled[HEAD.indexOf('NOMBRE')] = 'TOTAL'; labelled[HEAD.indexOf('VALOR TOTAL')] = 24000000;
    const bare = blankLine(); bare[HEAD.indexOf('VALOR TOTAL')] = 36000000; bare[HEAD.indexOf('CUOTA #1')] = 3000000;
    const result = run([sale(1), sale(2), labelled, sale(3), bare]);
    expect(result.rows.map((r) => r.row)).toEqual([4, 5, 7]);
    expect(result.result.leftOut).toEqual([{ row: 6, why: 'Fila de totales' }, { row: 8, why: 'Fila de totales' }]);
    expect(result.values.cleaning.find((c) => c.kind === 'totalRows').count).toBe(2);
    expect(problem(result, 'rowWithoutUnit')).toBeUndefined();
    expect(result.cuadre.ok).toBe(true);
    expect(result.cuadre.checks.find((c) => c.label === 'VALOR TOTAL')).toMatchObject({ original: 36000000, normalized: 36000000 });
    // Money without unit that is not the sum of the rows above is a sale that lost its unit, never a total
    const loose = blankLine(); loose[HEAD.indexOf('VALOR TOTAL')] = 5000000;
    expect(problem(run([sale(1), sale(2), loose]), 'rowWithoutUnit')).toMatchObject({ count: 1 });
    // Nor is a row that repeats the amounts of the only row above it
    const twin = blankLine(); twin[HEAD.indexOf('VALOR TOTAL')] = 12000000;
    expect(problem(run([sale(1), twin]), 'rowWithoutUnit')).toMatchObject({ count: 1 });
  });

  test('a value can add a note to the sale, in the notes or in the legal process, once per row', () => {
    const rows = [
      sale(1, { ESTADO: 'LIBRE/VENDIDO', ZONA: 'Norte', OBSERVACIONES: 'Paga en efectivo' }),
      sale(2, { ESTADO: 'Libre/Vendido', CONTRATO: 'EN FIRMA' }),
      sale(3, { CONTRATO: 'EN FIRMA', OBSERVACIONES: 'Firma pendiente: en firma' }),
      sale(4),
    ];
    const result = run(rows, {
      values: { unitState: { 'libre/vendido': 'Vendido' }, signed: { 'en firma': 'No' } },
      valueNotes: [
        { field: 'unitState', key: 'libre/vendido', target: 'legal', text: 'Terminación pendiente' },
        { field: 'signed', key: 'en firma', target: 'notes', text: 'Firma pendiente: en firma' },
      ],
    });
    expect(cell(result, 4, 'ESTADO DEL LOTE')).toBe('Vendido');
    expect(cell(result, 4, 'Proceso Juridico')).toBe('Terminación pendiente');
    expect(cell(result, 4, 'OBSERVACIONES')).toBe('ZONA: Norte | Paga en efectivo');
    expect(cell(result, 5, 'Proceso Juridico')).toBe('Terminación pendiente');
    expect(cell(result, 5, 'CONTRATO FIRMADO')).toBe('No');
    expect(cell(result, 5, 'OBSERVACIONES')).toBe('Firma pendiente: en firma');
    // What the cell already says is not repeated
    expect(cell(result, 6, 'OBSERVACIONES')).toBe('Firma pendiente: en firma');
    expect(cell(result, 7, 'Proceso Juridico')).toBeNull();
    expect(cell(result, 7, 'OBSERVACIONES')).toBeNull();
    expect(result.rows.find((r) => r.row === 4).original[result.headers.indexOf('Proceso Juridico')]).toBe('');
  });

  test('a column without a place in Operix goes to the notes with its title', () => {
    const result = run([sale(1, { ZONA: 'Norte', OBSERVACIONES: 'Paga en efectivo' }), sale(2, { ZONA: 'Sur' }), sale(3)]);
    expect(cell(result, 4, 'OBSERVACIONES')).toBe('ZONA: Norte | Paga en efectivo');
    expect(cell(result, 5, 'OBSERVACIONES')).toBe('ZONA: Sur');
    expect(cell(result, 6, 'OBSERVACIONES')).toBeNull();
  });

  test('amounts and dates of a sale that contradict each other are reported, never changed', () => {
    const result = run([
      sale(1, { 'VALOR CUOTAS': 10000000 }),
      sale(2, { 'NUMERO CUOTAS': 30 }),
      sale(3, { 'FECHA CONTRATO': '25/12/2026' }),
      sale(4, { 'FECHA INICIO': '05/02/2024' }),
      sale(5, { 'FECHA INICIO': null }),
      sale(6, { 'VALOR TOTAL': 3000000, 'PRECIO LISTA': 33000000 }),
      sale(7, { 'VALOR CUOTAS': null }),
      sale(8, { 'FECHA INICIO': '05/12/2026', 'NUMERO CUOTAS': 3 }),
    ]);
    expect(cell(result, 4, 'VALOR CUOTA')).toBe(10000000);
    expect(rowsOf(result, 'oddQuota')).toEqual([4]);
    expect(rowsOf(result, 'planOverTotal')).toEqual([5]);
    expect(rowsOf(result, 'contractInFuture')).toEqual([6]);
    // Row 6 too: its contract was moved to the future, after its first quota
    expect(rowsOf(result, 'quotasBeforeContract')).toEqual([6, 7]);
    expect(rowsOf(result, 'saleWithoutStart')).toEqual([8]);
    expect(rowsOf(result, 'oddTotal')).toEqual([9]);
    expect(rowsOf(result, 'saleWithoutQuotaValue')).toEqual([10]);
    expect(problem(result, 'paidNotDue')).toBeUndefined();
    expect(problem(result, 'oddQuota')).toMatchObject({ level: 'critical', title: PROBLEM_TEXTS.oddQuota.title });
    expect(problem(result, 'oddQuota').rows[0]).toMatchObject({ unit: 'Etapa 1 · Manzana A · Lote 1', column: 'O · VALOR CUOTAS' });
  });

  test('cédulas dragged down, shared or crossed are reported by row, without names', () => {
    const result = run([
      sale(1, { CC: 52000001, NOMBRE: 'Persona Uno' }), sale(2, { CC: 52000002, NOMBRE: 'Persona Uno' }),
      sale(3, { CC: 70000001, NOMBRE: 'Persona Tres' }), sale(4, { CC: 70000001, NOMBRE: 'Alguien Distinto' }),
      sale(5, { CC: 80000001, NOMBRE: 'Persona Cinco' }), sale(6), sale(7, { CC: 80000099, NOMBRE: 'Persona Cinco' }),
    ]);
    expect(rowsOf(result, 'idDragged')).toEqual([4, 5]);
    expect(rowsOf(result, 'idWithTwoNames')).toEqual([6, 7]);
    expect(rowsOf(result, 'nameWithTwoIds')).toEqual([8, 10]);
    expect(JSON.stringify(result.problems)).not.toMatch(/Persona|Alguien/);
  });

  test('an available unit with payments or with a buyer is reported', () => {
    const result = run([sale(1, { ESTADO: 'Disponible' }), sale(2, { ESTADO: 'Disponible', 'CUOTA INICIAL 1': null, 'CUOTA #1': null, 'CUOTA #2': null })]);
    expect(problem(result, 'availableWithPayments')).toMatchObject({ level: 'critical', count: 1 });
    expect(rowsOf(result, 'availableWithBuyer')).toEqual([5]);
    expect(result.result.sales).toBe(0);
    // A sale is a unit with a buyer's document or payments, as the importer creates its contract
    const empty = { CC: null, NOMBRE: null, 'CUOTA INICIAL 1': null, 'CUOTA #1': null, 'CUOTA #2': null };
    const sold = run([sale(1), sale(2, empty), sale(3, { ...empty, ESTADO: 'Apartado' })]);
    expect(sold.result).toMatchObject({ units: 3, sales: 1 });
    expect(rowsOf(sold, 'soldWithoutBuyer')).toEqual([5]);
  });

  test('a column that is no longer where the profile says is never read by position', () => {
    const moved = profile();
    moved.fields.buyerId = { header: 'CEDULA', occurrence: 1, index: HEAD.indexOf('CC') };
    expect(() => normalizeFile(file([sale(1)]), { catalog, profile: moved, today })).toThrow(/ya no está donde se emparejó/);
    expect(() => normalizeFile(file([sale(1)]), { catalog, profile: profile({ sheet: { name: 'OTRA', headerRow: 3 } }), today })).toThrow(/ya no está en el archivo/);
  });
});
