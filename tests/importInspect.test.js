import XLSX from 'xlsx';
import { portfolioFieldCatalog, templateHeadersOf } from '../src/data/portfolioFields.js';
import { columnKind, findHeaderRow, inspectWorkbook, showCell, suggestFields } from '../src/services/importInspect.service.js';

// First look at a client's spreadsheet in the import wizard (planes/2026-12-18-normalizacion-en-el-importador.md).
// The sheet below has the shape of a real client matrix (titles repeated, four columns per quota);
// every person and number in it is made up.
const catalog = portfolioFieldCatalog('lotes');

const CLIENT_HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'CONTRATOS', 'VALOR TOTAL', 'ASESOR', 'CEDULA', 'NOMBRE', 'CEDULA',
  'CORREO ELECTRONICO', 'TELEFONO N1', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', '# CUOTA INICIAL'];
for (let j = 1; j <= 2; j++) CLIENT_HEAD.push('FECHA DE PAGO', `CUOTA INICIAL ${j}`, 'METODO DE PAGO');
CLIENT_HEAD.push('CUOTA INICIAL CONSOLIDADA');
for (let j = 1; j <= 3; j++) CLIENT_HEAD.push(`$ CUOTA #${j}`, 'FECHA DE PAGO', `CUOTA #${j}`, 'METODO DE PAGO');
CLIENT_HEAD.push('NOTA INTERNA');

const clientRow = (n) => {
  const row = [1, 'A', n, new Date(Date.UTC(2025, 0, 10 + n)), 120, n % 2 ? 'FIRMADO' : 'DISPONIBLE', 25000000 + n * 1000000, `Asesor ${n}`, 1020304050 + n, `Comprador Prueba ${n}`,
    52345670 + n * 37, `comprador${n}@ejemplo.com`, 3105550000 + n, 24, new Date(Date.UTC(2025, 1, 5)), 850000, 2];
  for (let j = 1; j <= 2; j++) row.push(new Date(Date.UTC(2025, 0, 10)), 3000000, 'Transferencia');
  row.push(6000000);
  for (let j = 1; j <= 3; j++) row.push(850000, new Date(Date.UTC(2025, j, 5)), j < 3 ? 850000 : null, j < 3 ? 'Efectivo' : null);
  row.push('nota');
  return row;
};

const fileOf = (sheets, bookType = 'xlsx') => {
  const workbook = XLSX.utils.book_new();
  Object.entries(sheets).forEach(([name, rows]) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows, { cellDates: true }), name));
  return XLSX.write(workbook, { type: 'buffer', bookType });
};

const clientFile = () => fileOf({
  'MATRIZ DEL CLIENTE': [['MATRIZ DE CARTERA 2026'], [], CLIENT_HEAD, ...[1, 2, 3, 4, 5, 6].map(clientRow)],
  'Hoja 1': [['suelto', 'x'], [1, 2]],
  DESISTIMIENTOS: [CLIENT_HEAD, clientRow(9)],
});

const columnOf = (result, key) => result.columns.find((c) => c.index === result.suggestion.fields[key]?.index);

describe('reading a client file', () => {
  const result = inspectWorkbook(clientFile(), { catalog });

  test('proposes the sheet with the data, never the terminated contracts', () => {
    expect(result.sheet).toBe('MATRIZ DEL CLIENTE');
    expect(result.sheets.map((s) => [s.name, s.suggested, Boolean(s.skipped)])).toEqual([
      ['MATRIZ DEL CLIENTE', true, false], ['Hoja 1', false, false], ['DESISTIMIENTOS', false, true],
    ]);
  });

  test('finds the row of the titles under a title line and counts the data rows', () => {
    expect(result.headerRow).toBe(3);
    expect(result.rowsCount).toBe(6);
    expect(result.preview[0][0]).toBe('MATRIZ DE CARTERA 2026');
    expect(result.isOperixTemplate).toBe(false);
  });

  test('describes each column: letter, repeated titles, samples and what it holds', () => {
    const ids = result.columns.filter((c) => c.header === 'CEDULA');
    expect(ids.map((c) => [c.letter, c.occurrence, c.kind])).toEqual([['I', 1, 'id'], ['K', 2, 'id']]);
    const byHeader = (header) => result.columns.find((c) => c.header === header);
    expect(byHeader('TELEFONO N1').kind).toBe('phone');
    expect(byHeader('CORREO ELECTRONICO').kind).toBe('email');
    expect(byHeader('VALOR TOTAL').kind).toBe('money');
    expect(byHeader('FECHA INICIO CUOTAS')).toMatchObject({ kind: 'date', samples: ['05/02/2025'] });
    expect(byHeader('LOTE').samples).toEqual(['1', '2', '3']);
    expect(byHeader('NUMERO DE CUOTAS')).toMatchObject({ kind: 'number', filled: 6 });
  });

  test('suggests the columns whose title is the template’s, and marks the doubtful ones', () => {
    const { fields } = result.suggestion;
    expect(columnOf(result, 'unit').header).toBe('LOTE');
    expect(fields.unit.confidence).toBe('high');
    expect(fields.totalValue.confidence).toBe('high');
    expect(columnOf(result, 'unitState').header).toBe('CONTRATOS');
    expect(fields.unitState.confidence).toBe('medium');
    // «VALOR CUOTA» is the plan's quota, not a payment
    expect(columnOf(result, 'quotaValue').header).toBe('VALOR CUOTA');
  });

  test('two columns titled CEDULA: the one after the advisor is the advisor’s, and neither is sure', () => {
    const { fields } = result.suggestion;
    expect(columnOf(result, 'advisorId').letter).toBe('I');
    expect(columnOf(result, 'buyerId').letter).toBe('K');
    expect([fields.advisorId.confidence, fields.buyerId.confidence]).toEqual(['medium', 'medium']);
  });

  test('finds the group of columns that repeats for each quota', () => {
    const at = (header, nth = 0) => result.columns.filter((c) => c.header === header)[nth].index;
    expect(result.suggestion.repeated.quotas).toEqual({ start: at('$ CUOTA #1'), size: 4, count: 3, parts: { paid: 2, method: 3 } });
    expect(result.suggestion.repeated.initialQuotas).toEqual({ start: at('FECHA DE PAGO'), size: 3, count: 2, parts: { paid: 1, method: 2 } });
  });

  test('a column inside a payment group is never suggested for a field', () => {
    const { quotas, initialQuotas } = result.suggestion.repeated;
    const inside = (index) => [quotas, initialQuotas].some((b) => index >= b.start && index < b.start + b.size * b.count);
    Object.values(result.suggestion.fields).forEach(({ index }) => expect(inside(index)).toBe(false));
  });

  test('the columns Operix works out by itself are suggested as not used', () => {
    const header = ({ index }) => result.columns.find((c) => c.index === index).header;
    expect(result.suggestion.ignored.map((c) => [header(c), c.reason])).toEqual([['CUOTA INICIAL CONSOLIDADA', 'computed']]);
    const numbered = inspectWorkbook(fileOf({ M: [['No.', 'ETAPA', 'MANZANA', 'LOTE', 'RECAUDADO'], [1, 1, 'A', 1, 5000000], [2, 1, 'A', 2, 0]] }), { catalog });
    expect(numbered.suggestion.ignored).toEqual([{ index: 0, reason: 'rowNumber' }, { index: 4, reason: 'computed' }]);
  });

  test('reads the sheet and the title row the person chooses', () => {
    const other = inspectWorkbook(clientFile(), { catalog, sheet: 'Hoja 1', headerRow: 1 });
    expect(other.sheet).toBe('Hoja 1');
    expect(other.columns.map((c) => c.header)).toEqual(['suelto', 'x']);
    expect(() => inspectWorkbook(clientFile(), { catalog, sheet: 'No existe' })).toThrow('Esa hoja no está en el archivo.');
  });
});

describe('reading other files', () => {
  test('a file in the Operix template is recognized, with every match sure', () => {
    const head = templateHeadersOf(catalog);
    const row = head.map(() => null);
    const set = (header, value) => { row[head.indexOf(header)] = value; };
    set('ETAPA', 1); set('MANZANA', 'B'); set('LOTE', 7); set('ESTADO DEL LOTE', 'Vendido'); set('CEDULA', 52345678); set('NOMBRE', 'Ana Prueba');
    set('VALOR TOTAL', 25000000); set('CUOTA #1', 850000);
    const result = inspectWorkbook(fileOf({ 'Plantilla Importación': [head, row] }), { catalog });
    expect(result.isOperixTemplate).toBe(true);
    expect(result.headerRow).toBe(1);
    expect(result.suggestion.fields.advisorId.confidence).toBe('high');
    expect(result.suggestion.repeated.quotas).toMatchObject({ size: 2, count: 30, parts: { paid: 0, method: 1 } });
    expect(result.suggestion.repeated.initialQuotas).toMatchObject({ size: 2, count: 5, parts: { paid: 0, method: 1 } });
  });

  test('a CSV is read like a sheet', () => {
    const csv = Buffer.from('Etapa;Manzana;Lote;Cliente;Celular\n1;A;1;Ana Prueba;3105551234\n1;A;2;Luis Ejemplo;3115554321\n');
    const result = inspectWorkbook(csv, { catalog });
    expect(result.columns.map((c) => c.header)).toEqual(['Etapa', 'Manzana', 'Lote', 'Cliente', 'Celular']);
    expect(columnOf(result, 'buyerName').header).toBe('Cliente');
    expect(columnOf(result, 'phone1').header).toBe('Celular');
  });

  test('an empty or unreadable file says so', () => {
    expect(() => inspectWorkbook(fileOf({ Vacía: [] }), { catalog })).toThrow('El archivo no tiene datos.');
  });
});

describe('small rules', () => {
  test('what a column holds', () => {
    expect(columnKind([3105551234, '311 555 4321', 3125550000])).toBe('phone');
    expect(columnKind([52345678, 1020304051, '79.456.123'])).toBe('id');
    expect(columnKind([25000000, 850000, 791666.67])).toBe('money');
    expect(columnKind(['10/01/2025', new Date(), '5-2-25'])).toBe('date');
    expect(columnKind([24, 36, 12])).toBe('number');
    expect(columnKind(['Vendido', 'Disponible'])).toBe('text');
    expect(columnKind([null, '', undefined])).toBe('empty');
  });

  test('the title row is the one with the most titles', () => {
    expect(findHeaderRow([['Informe'], [null], ['A', 'B', 'C', 'D'], [1, 2, 3, 4]])).toBe(2);
    expect(findHeaderRow([[1, 2], [3, 4]])).toBe(0);
  });

  test('a cell is shown as the person reads it', () => {
    expect(showCell(new Date(Date.UTC(2025, 1, 5)))).toBe('05/02/2025');
    expect(showCell(791666.666)).toBe('791666.67');
    expect(showCell('  dos   espacios ')).toBe('dos espacios');
    expect(showCell('x'.repeat(60))).toHaveLength(40);
  });

  test('a title found by a known word is a doubtful match, by what it holds too', () => {
    const columns = [
      { index: 0, header: 'Nro Lote', kind: 'number' }, { index: 1, header: 'Contacto', kind: 'phone' }, { index: 2, header: 'Valor de venta', kind: 'money' },
    ];
    const fields = suggestFields(columns, catalog);
    expect(fields.unit).toEqual({ index: 0, confidence: 'medium', reason: 'header' });
    expect(fields.phone1).toEqual({ index: 1, confidence: 'medium', reason: 'content' });
    expect(fields.totalValue).toEqual({ index: 2, confidence: 'medium', reason: 'header' });
  });

  // Any client writes its titles its own way: these are made-up titles, not the ones of one project
  const list = (pairs) => pairs.map(([value, rows]) => ({ value, rows }));
  const column = (index, header, kind, more = {}) => ({ index, header, kind, filled: 10, ...more });

  test('a title with linking words, a number written N° 2 or a missing letter is still recognized', () => {
    const fields = suggestFields([
      column(0, 'Valor del Bono', 'money'), column(1, 'Teléfono N° 2', 'phone'), column(2, 'Numero de Cutoas', 'number'), column(3, 'CEL 2', 'phone'),
    ], catalog);
    expect(fields.bonusValue).toMatchObject({ index: 0, confidence: 'high' });
    expect(fields.phone2).toMatchObject({ index: 1, confidence: 'high' });
    expect(fields.quotaCount).toEqual({ index: 2, confidence: 'medium', reason: 'header' });
    // A second phone column is not the first phone
    expect(fields.phone1).toMatchObject({ index: 3, reason: 'content' });
  });

  test('an amount that is not round is money when its title says so', () => {
    expect(suggestFields([column(0, 'Valor de las cuotas', 'id')], catalog).quotaValue).toMatchObject({ index: 0, confidence: 'medium' });
    expect(suggestFields([column(0, 'Documento', 'id')], catalog).quotaValue).toBeUndefined();
  });

  test('the states of the unit are recognized by what the column holds, whatever its title', () => {
    const states = list([['Vendido', 6], ['Disponible', 3], ['LIBRE/VENDIDO', 1]]);
    const delays = list([['Al día', 7], ['En mora', 3]]);
    const fields = suggestFields([column(0, 'Estado de cartera', 'text', { words: delays }), column(1, 'Situación', 'text', { words: states })], catalog);
    expect(fields.unitState).toEqual({ index: 1, confidence: 'medium', reason: 'content' });
    // Without a column of states, the word of the title still proposes it, to confirm
    expect(suggestFields([column(0, 'Estado', 'text', { words: list([['Libre', 4], ['Ocupado', 6]]) })], catalog).unitState).toMatchObject({ index: 0, reason: 'header' });
  });

  test('a word that is only a whole title, and a yes-or-no column that holds yes or no', () => {
    const yesNo = list([['SI', 8], ['NO', 1], ['EN FIRMA', 1]]);
    const fields = suggestFields([column(0, 'Fecha', 'date'), column(1, 'Contrato', 'text', { words: yesNo }), column(2, 'Fecha último pago', 'date')], catalog);
    expect(fields.contractDate).toMatchObject({ index: 0, confidence: 'medium' });
    expect(fields.signed).toMatchObject({ index: 1, confidence: 'medium' });
    expect(Object.values(fields).map((f) => f.index)).not.toContain(2);
    // A column of contract numbers is not «Contrato firmado»
    expect(suggestFields([column(0, 'Contrato', 'text', { words: list([['C-001', 5], ['C-002', 5]]) })], catalog).signed).toBeUndefined();
  });

  test('the values of each column are used to recognize it and are not sent back', () => {
    const result = inspectWorkbook(clientFile(), { catalog });
    expect(result.columns.every((c) => !('words' in c))).toBe(true);
  });
});
