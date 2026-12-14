import {
  numberToWords,
  pesosInWords,
  clauseOrdinal,
  dateInWords,
  countWithWords,
  percentWithWords,
} from '../src/utils/numberToWords.js';

// Spanish words for amounts, clause numbers and dates written in contracts
describe('numberToWords', () => {
  it.each([
    [0, 'CERO'],
    [1, 'UNO'],
    [15, 'QUINCE'],
    [16, 'DIECISÉIS'],
    [21, 'VEINTIUNO'],
    [22, 'VEINTIDÓS'],
    [30, 'TREINTA'],
    [45, 'CUARENTA Y CINCO'],
    [100, 'CIEN'],
    [101, 'CIENTO UNO'],
    [500, 'QUINIENTOS'],
    [999, 'NOVECIENTOS NOVENTA Y NUEVE'],
    [1000, 'MIL'],
    [1001, 'MIL UNO'],
    [2000, 'DOS MIL'],
    [21000, 'VEINTIÚN MIL'],
    [100000, 'CIEN MIL'],
    [1000000, 'UN MILLÓN'],
    [2500000, 'DOS MILLONES QUINIENTOS MIL'],
    [21000000, 'VEINTIÚN MILLONES'],
    [101000000, 'CIENTO UN MILLONES'],
    [250000000, 'DOSCIENTOS CINCUENTA MILLONES'],
    [1000000000, 'MIL MILLONES'],
    [1234567890, 'MIL DOSCIENTOS TREINTA Y CUATRO MILLONES QUINIENTOS SESENTA Y SIETE MIL OCHOCIENTOS NOVENTA'],
  ])('%i → %s', (n, words) => {
    expect(numberToWords(n)).toBe(words);
  });

  it('rejects what is not a whole, non-negative number', () => {
    expect(() => numberToWords(-1)).toThrow();
    expect(() => numberToWords(1.5)).toThrow();
    expect(() => numberToWords(Number.NaN)).toThrow();
  });
});

describe('pesosInWords', () => {
  it('«DE PESOS» after exact millions, the apocopated «UN» before PESOS', () => {
    expect(pesosInWords(1000000)).toBe('UN MILLÓN DE PESOS M/CTE');
    expect(pesosInWords(250000000)).toBe('DOSCIENTOS CINCUENTA MILLONES DE PESOS M/CTE');
    expect(pesosInWords(2500000)).toBe('DOS MILLONES QUINIENTOS MIL PESOS M/CTE');
    expect(pesosInWords(1)).toBe('UN PESO M/CTE');
    expect(pesosInWords(21)).toBe('VEINTIÚN PESOS M/CTE');
    expect(pesosInWords(0)).toBe('CERO PESOS M/CTE');
  });

  it('rounds to the peso, as the figures shown', () => {
    expect(pesosInWords(4166666.67)).toBe('CUATRO MILLONES CIENTO SESENTA Y SEIS MIL SEISCIENTOS SESENTA Y SIETE PESOS M/CTE');
  });
});

describe('clauseOrdinal', () => {
  it.each([
    [1, 'PRIMERA'], [2, 'SEGUNDA'], [3, 'TERCERA'], [9, 'NOVENA'], [10, 'DÉCIMA'],
    [11, 'DÉCIMA PRIMERA'], [12, 'DÉCIMA SEGUNDA'], [17, 'DÉCIMA SÉPTIMA'], [19, 'DÉCIMA NOVENA'],
    [20, 'VIGÉSIMA'], [21, 'VIGÉSIMA PRIMERA'], [30, 'TRIGÉSIMA'], [34, 'TRIGÉSIMA CUARTA'], [40, 'CUADRAGÉSIMA'],
  ])('%i → %s', (n, word) => {
    expect(clauseOrdinal(n)).toBe(word);
  });
});

describe('dates and counts', () => {
  it('writes the signing date as the Marbella model does', () => {
    expect(dateInWords('2026-12-11')).toBe('a los once (11) días del mes de diciembre de dos mil veintiséis (2.026)');
    expect(dateInWords('2027-03-01')).toBe('al primer (1) día del mes de marzo de dos mil veintisiete (2.027)');
  });

  it('counts and percentages', () => {
    expect(countWithWords(24)).toBe('veinticuatro (24)');
    expect(countWithWords(90)).toBe('noventa (90)');
    expect(percentWithWords(20)).toBe('veinte por ciento (20 %)');
    expect(percentWithWords(6)).toBe('seis por ciento (6 %)');
    expect(percentWithWords(2.5)).toBe('dos coma cinco por ciento (2,5 %)');
  });
});
