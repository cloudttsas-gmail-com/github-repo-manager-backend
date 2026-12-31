/**
 * The identity document of a buyer: its type and its number. Every place that writes, looks up or
 * prints a buyer's document goes through here, so a passport is written the same way everywhere.
 */

// `digits`: the number only has digits. `legal`: how a contract names it
export const DOCUMENT_TYPES = [
  { value: 'CC', short: 'CC', label: 'Cédula de ciudadanía', legal: 'cédula de ciudadanía', digits: true },
  { value: 'CE', short: 'CE', label: 'Cédula de extranjería', legal: 'cédula de extranjería' },
  { value: 'PASAPORTE', short: 'Pasaporte', label: 'Pasaporte', legal: 'pasaporte' },
  { value: 'PPT', short: 'PPT', label: 'Permiso por Protección Temporal', legal: 'Permiso por Protección Temporal', digits: true },
  { value: 'NIT', short: 'NIT', label: 'NIT', legal: 'NIT', digits: true },
  { value: 'TI', short: 'TI', label: 'Tarjeta de identidad', legal: 'tarjeta de identidad', digits: true },
  { value: 'DOC_EXTRANJERO', short: 'Doc. extranjero', label: 'Documento extranjero', legal: 'documento de identidad extranjero' },
];
export const DOCUMENT_TYPE_VALUES = DOCUMENT_TYPES.map(({ value }) => value);
export const DEFAULT_DOCUMENT_TYPE = 'CC';
const typeOf = (value) => DOCUMENT_TYPES.find((type) => type.value === value);

// What the importer writes when a row has no document. Not a document: it never gets a type
const PLACEHOLDER = /^SIN_CEDULA/i;
export const isPlaceholderId = (idNumber) => PLACEHOLDER.test(String(idNumber ?? '').trim());

const plainWords = (value) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

// The type written next to the number («A1234567 PASAPORTE», «C.C. 52.345.678»). A short name needs a
// separator: «CE123456» can be the number of a passport
const WORDS = [
  ['PASAPORTE', 'PASAPORTE|PASSPORT', ''],
  ['CE', 'CEDULA (?:DE )?EXTRANJERIA', ''],
  ['CC', 'CEDULA (?:DE )?CIUDADANIA|CEDULA', ''],
  ['TI', 'TARJETA DE IDENTIDAD', ''],
  ['PPT', 'PERMISO (?:POR|DE) PROTECCION TEMPORAL', ''],
  ['DOC_EXTRANJERO', 'DOCUMENTO EXTRANJERO|DOC\\.? EXTRANJERO', ''],
  ['CC', 'C\\.C\\.?|C\\. C\\.|CC', '+'],
  ['CE', 'C\\.E\\.?|C\\. E\\.|CE', '+'],
  ['TI', 'T\\.I\\.?|T\\. I\\.|TI', '+'],
  ['PPT', 'P\\.P\\.T\\.?|PPT', '+'],
  ['NIT', 'N\\.I\\.T\\.?|NIT', '+'],
];
const SEPARATOR = '[\\s.:#()/-]';
const NUMBER_WORD = '(?:(?:NO|NRO|NUM|NUMERO|N°|Nº)[\\s.:]+)?';
const AFFIXES = WORDS.flatMap(([type, words, times]) => {
  const gap = `${SEPARATOR}${times || '*'}`;
  return [
    [type, new RegExp(`^\\(?(?:${words})${gap}${NUMBER_WORD}`)],
    [type, new RegExp(`${gap}(?:${words})\\)?\\.?$`)],
  ];
}).concat([
  // Written together, only when it cannot be the number of a passport («CC123456» can)
  ['NIT', /^NIT(?=\d)/],
  ['CC', /^CC(?=\d{7,10}$)/],
]);

/** The text without the type written in it: { text, type } */
const splitType = (raw) => {
  const text = plainWords(raw);
  for (const [type, pattern] of AFFIXES) {
    const rest = text.replace(pattern, '').trim();
    if (rest !== text && /\d/.test(rest)) return { text: rest, type };
  }
  return { text, type: null };
};

const hasLetters = (text) => /[A-Z]/i.test(text);
const compact = (text) => text.replace(/[\s.,]/g, '');
/** Whether the text is the number of one document, and not two of them or a note («52345678 de Bogotá») */
const isOneNumber = (text) => {
  const number = compact(text);
  return hasLetters(number) ? /^[A-Z0-9/-]{2,15}$/.test(number) && !/[A-Z]{4}/.test(number) : /^\d{1,12}(-\d)?$/.test(number);
};

/** The number as it is kept: without the type, dots or spaces, in capitals. What is not one number stays as it was written */
export const cleanDocumentNumber = (raw) => {
  const original = String(raw ?? '').trim();
  if (!original || isPlaceholderId(original) || !/\d/.test(original)) return original;
  const { text } = splitType(original);
  return isOneNumber(text) ? compact(text) : original;
};

/** The type a number has when nobody says it: with letters, a passport; otherwise, a cédula. null when it is not one number */
export const inferDocumentType = (raw) => {
  const original = String(raw ?? '').trim();
  if (!/\d/.test(original) || isPlaceholderId(original)) return null;
  const { text, type } = splitType(original);
  if (!isOneNumber(text)) return null;
  const letters = hasLetters(text);
  if (type && !(letters && typeOf(type).digits)) return type;
  return letters ? 'PASAPORTE' : DEFAULT_DOCUMENT_TYPE;
};

const TYPE_NAMES = new Map([
  ...DOCUMENT_TYPES.flatMap(({ value, short, label }) => [value, short, label].map((name) => [name, value])),
  ['C.C.', 'CC'], ['Cédula', 'CC'], ['C.E.', 'CE'], ['Extranjería', 'CE'], ['Passport', 'PASAPORTE'], ['PA', 'PASAPORTE'], ['P.P.T.', 'PPT'],
  ['N.I.T.', 'NIT'], ['T.I.', 'TI'], ['DE', 'DOC_EXTRANJERO'], ['Otro', 'DOC_EXTRANJERO'],
].map(([name, value]) => [plainWords(name).replace(/[.\s_]/g, ''), value]));

/** The type somebody wrote («Cédula de extranjería», «C.E.», «PASAPORTE»), or null */
export const parseDocumentType = (raw) => TYPE_NAMES.get(plainWords(raw).replace(/[.\s_]/g, '')) || null;

/**
 * The document of a buyer from what was written.
 * @returns {{ documentType: string|null, idNumber: string }} a given type is kept unless the number
 * cannot be of that type (a cédula with letters)
 */
export const readDocument = (rawNumber, rawType) => {
  const idNumber = cleanDocumentNumber(rawNumber);
  const inferred = inferDocumentType(rawNumber);
  const given = parseDocumentType(rawType);
  const possible = given && /\d/.test(idNumber) && !isPlaceholderId(idNumber) && !(typeOf(given).digits && hasLetters(idNumber));
  return { documentType: possible ? given : inferred, idNumber };
};

/** The type somebody wrote, in its own cell or next to the number; null when it only comes from the number */
export const writtenDocumentType = (rawNumber, rawType) => {
  if (isPlaceholderId(rawNumber) || !(parseDocumentType(rawType) || splitType(rawNumber).type)) return null;
  return readDocument(rawNumber, rawType).documentType;
};

/** The type of a buyer whose number changes: the chosen one; without it, the one they had if somebody chose it */
export const documentTypeAfter = (previous, rawNumber, chosen) => {
  const byHand = previous?.documentType && previous.documentType !== inferDocumentType(previous.idNumber);
  return readDocument(rawNumber, chosen || (byHand ? previous.documentType : null)).documentType || undefined;
};

/** Why a number cannot be of the type somebody chose, in words, or null */
export const documentProblem = (rawNumber, type) => {
  if (type && !typeOf(type)) return 'Elige un tipo de documento de la lista.';
  const number = cleanDocumentNumber(rawNumber);
  if (type && typeOf(type).digits && !isPlaceholderId(number) && hasLetters(number)) {
    return `Este documento tiene letras y ${typeOf(type).label} solo lleva números. Revisa el tipo o el número.`;
  }
  return null;
};

/** The type of a stored buyer: a record older than the types has the one its number says */
export const documentTypeOf = (person) => person?.documentType || inferDocumentType(person?.idNumber);

/** The name of the type for the column of the matrix; '' without a document */
export const documentTypeName = (person) => typeOf(documentTypeOf(person))?.label || '';

/** «CC 52345678», «Pasaporte A1234567»; '' without a document */
export const documentLabel = (person) => {
  const number = String(person?.idNumber ?? '').trim();
  if (!number || isPlaceholderId(number)) return '';
  const type = typeOf(documentTypeOf(person));
  return type ? `${type.short} ${number}` : number;
};

/** How a contract names the document: «cédula de ciudadanía» */
export const legalDocumentName = (person) => (typeOf(documentTypeOf(person)) || typeOf(DEFAULT_DOCUMENT_TYPE)).legal;

/** The same under a signature: «C.C.», «Pasaporte» */
export const signatureDocumentName = (person) => {
  const type = typeOf(documentTypeOf(person)) || typeOf(DEFAULT_DOCUMENT_TYPE);
  return { CC: 'C.C.', CE: 'C.E.', TI: 'T.I.', PPT: 'P.P.T.', NIT: 'N.I.T.' }[type.value] || type.label;
};

/** Of the records found with documentSpellings, the one written exactly as the person typed it, or the first */
export const exactFirst = (records, raw, field = 'idNumber') => {
  const typed = String(raw ?? '').trim();
  return records.find((record) => record[field] === typed) || records[0] || null;
};

/** What a person may type for the same document: as it is and as it is kept */
export const documentSpellings = (raw) => [...new Set([String(raw ?? '').trim(), cleanDocumentNumber(raw)])].filter(Boolean);
