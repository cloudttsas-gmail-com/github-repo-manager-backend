import {
  cleanDocumentNumber, documentLabel, documentProblem, documentSpellings, documentTypeAfter, inferDocumentType, legalDocumentName, parseDocumentType, readDocument, writtenDocumentType,
} from '../src/utils/identityDocument.js';

describe('Buyer identity document', () => {
  it.each([
    ['52345678', undefined, 'CC', '52345678'],
    [' 52.345.678 ', undefined, 'CC', '52345678'],
    [52345678, undefined, 'CC', '52345678'],
    ['X1234567 PASAPORTE', undefined, 'PASAPORTE', 'X1234567'],
    ['pasaporte: x 1234567', undefined, 'PASAPORTE', 'X1234567'],
    ['123456789 PASAPORTE', undefined, 'PASAPORTE', '123456789'],
    ['PASAPORTE No. X1234567', undefined, 'PASAPORTE', 'X1234567'],
    ['x1234567', undefined, 'PASAPORTE', 'X1234567'],
    ['CE123456', undefined, 'PASAPORTE', 'CE123456'],
    ['CE 123456', undefined, 'CE', '123456'],
    ['C.C. 52.345.678', undefined, 'CC', '52345678'],
    ['Cédula de extranjería 123456', undefined, 'CE', '123456'],
    ['NIT 900123456-7', undefined, 'NIT', '900123456-7'],
    ['123456789', 'Pasaporte', 'PASAPORTE', '123456789'],
    ['123456', 'Cédula de extranjería', 'CE', '123456'],
    ['X1234567', 'CC', 'PASAPORTE', 'X1234567'],
    ['X1234567', 'Documento extranjero', 'DOC_EXTRANJERO', 'X1234567'],
    ['52345678', 'algo', 'CC', '52345678'],
    ['CC52345678', undefined, 'CC', '52345678'],
    ['NIT900123456-7', undefined, 'NIT', '900123456-7'],
    ['CEDULA EXTRANJERIA 123456', undefined, 'CE', '123456'],
    ['V-12.345.678', undefined, 'PASAPORTE', 'V-12345678'],
  ])('reads %s (%s) as %s %s', (number, type, documentType, idNumber) => {
    expect(readDocument(number, type)).toEqual({ documentType, idNumber });
    // Reading it again changes nothing
    expect(readDocument(idNumber, documentType)).toEqual({ documentType, idNumber });
  });

  it('never takes what stands in for a missing document as one', () => {
    ['SIN_CEDULA_1-A-5', 'PENDIENTE', '', null, undefined].forEach((value) => {
      expect(inferDocumentType(value)).toBeNull();
      expect(cleanDocumentNumber(value)).toBe(value || '');
      expect(readDocument(value, 'CC').documentType).toBeNull();
      expect(writtenDocumentType(value, 'Pasaporte')).toBeNull();
    });
    expect(documentLabel({ idNumber: 'SIN_CEDULA_1-A-5' })).toBe('');
  });

  it.each(['52.345.678 de Bogotá', '52345678 y 1020304050', '52345678\n1020304050', 'PASAPORTE VENEZOLANO 123456'])('leaves what is not one number as it was: %s', (value) => {
    expect(readDocument(value)).toEqual({ documentType: null, idNumber: value });
    expect(readDocument(value, 'PASAPORTE').documentType).toBe('PASAPORTE');
  });

  it('knows the names people use for each type', () => {
    expect(['C.C.', 'cedula', 'Cédula de Ciudadanía', 'pasaporte', 'P.P.T.', 'NIT', 'Tarjeta de identidad', 'ce', 'otro raro'].map(parseDocumentType))
      .toEqual(['CC', 'CC', 'CC', 'PASAPORTE', 'PPT', 'NIT', 'TI', 'CE', null]);
  });

  it('tells a written type from one that only comes from the number', () => {
    expect(writtenDocumentType('52345678')).toBeNull();
    expect(writtenDocumentType('X1234567')).toBeNull();
    expect(writtenDocumentType('X1234567 PASAPORTE')).toBe('PASAPORTE');
    expect(writtenDocumentType('123456', 'CE')).toBe('CE');
  });

  it('keeps a type chosen by hand when the number is corrected', () => {
    expect(documentTypeAfter({ documentType: 'CE', idNumber: '123456' }, '123457')).toBe('CE');
    expect(documentTypeAfter({ documentType: 'PASAPORTE', idNumber: '5234567B' }, '52345678')).toBe('CC');
    expect(documentTypeAfter({ documentType: 'CC', idNumber: '52345678' }, 'X1234567')).toBe('PASAPORTE');
    expect(documentTypeAfter({ documentType: 'CE', idNumber: '123456' }, '123456', 'NIT')).toBe('NIT');
  });

  it('refuses a cédula with letters and writes the document for people', () => {
    expect(documentProblem('X1234567', 'CC')).toMatch(/letras/);
    expect(documentProblem('X1234567', 'PASAPORTE')).toBeNull();
    expect(documentProblem('52345678', 'LICENCIA')).toMatch(/lista/);
    expect(documentLabel({ documentType: 'PASAPORTE', idNumber: 'X1234567' })).toBe('Pasaporte X1234567');
    expect(documentLabel({ idNumber: '52345678' })).toBe('CC 52345678');
    expect(legalDocumentName({ documentType: 'CE', idNumber: '1' })).toBe('cédula de extranjería');
    expect(documentSpellings(' x 1234567 ')).toEqual(['x 1234567', 'X1234567']);
  });
});
