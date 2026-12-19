import crypto from 'crypto';
import ImportState from '../models/ImportState.js';
import AppError from '../utils/AppError.js';

/**
 * The anonymized copy of a normalized file, for development and tests (import wizard, step D,
 * planes/2026-12-18-normalizacion-en-el-importador.md).
 *
 * Buyers and advisors get invented data; lots, amounts, dates, quotas, payments and states stay as they
 * are. Every invented datum comes from the real one and a key of the project (HMAC), so the same person
 * gets the same invented data in every file of the project and a datum that changes in the spreadsheet
 * changes in the copy too: comparing two copies finds the same differences as comparing the real files.
 *
 * Nothing leaves without `verifyAnonymized`: it looks for every real personal datum in the copy, also
 * inside its free text, and names the column and the rows where one is left.
 */

// What can be chosen for each kind of datum. The first option is the default
export const ANONYMIZE_OPTIONS = [
  {
    key: 'names',
    label: 'Nombres de compradores',
    options: [
      { value: 'invented', label: 'Inventados', hint: 'Cada comprador recibe un nombre de prueba, siempre el mismo.' },
      { value: 'initials', label: 'Iniciales', hint: 'Solo las iniciales del nombre real.' },
      { value: 'keep', label: 'Conservar', hint: 'Los nombres reales quedan en la copia.', real: true },
    ],
  },
  {
    key: 'ids',
    label: 'Cédulas',
    options: [
      { value: 'invented', label: 'Inventadas', hint: 'Un número distinto con el mismo largo.' },
      { value: 'keep', label: 'Conservar', hint: 'Las cédulas reales quedan en la copia.', real: true },
    ],
  },
  {
    key: 'phones',
    label: 'Celulares',
    options: [
      { value: 'invented', label: 'Inventados', hint: 'Celulares con formato válido. Pueden existir: no los uses para probar envíos.' },
      { value: 'test', label: 'Un número de pruebas', hint: 'Todos los compradores quedan con el número que escribas: sirve para probar envíos sin escribirle a nadie más.', input: 'testPhone' },
      { value: 'empty', label: 'Vacíos', hint: 'Los contratos quedan con el celular por completar.' },
    ],
  },
  {
    key: 'emails',
    label: 'Correos',
    options: [
      { value: 'invented', label: 'Inventados', hint: 'Correos que no existen (@ejemplo.invalid).' },
      { value: 'test', label: 'Un correo de pruebas', hint: 'Todos los compradores quedan con el correo que escribas.', input: 'testEmail' },
      { value: 'empty', label: 'Vacíos', hint: 'Sin correo.' },
    ],
  },
  {
    key: 'places',
    label: 'Direcciones y lugar de expedición',
    options: [
      { value: 'placeholder', label: 'De prueba', hint: '«Dirección de prueba» con un número y «Ciudad de prueba».' },
      { value: 'empty', label: 'Vacíos', hint: 'Sin dirección ni lugar de expedición.' },
    ],
  },
  {
    key: 'advisors',
    label: 'Asesores (nombre y cédula)',
    options: [
      { value: 'invented', label: 'Inventados', hint: 'Cada asesor recibe un nombre y una cédula de prueba.' },
      { value: 'keep', label: 'Conservar', hint: 'Los asesores reales quedan en la copia.', real: true },
    ],
  },
  {
    key: 'notes',
    label: 'Notas y textos libres',
    options: [
      { value: 'categories', label: 'Solo las categorías', hint: 'Se quitan las notas escritas a mano y se conservan los textos que se repiten en muchas filas.' },
      { value: 'empty', label: 'Vaciar', hint: 'Sin notas ni observaciones.' },
    ],
  },
];

export const DEFAULT_CHOICES = Object.fromEntries(ANONYMIZE_OPTIONS.map((kind) => [kind.key, kind.options[0].value]));

const FIRST_NAMES = [
  'Ana', 'Luis', 'Carmen', 'Jorge', 'Paula', 'Andrés', 'Diana', 'Felipe', 'Laura', 'Mateo', 'Sofía', 'Camilo',
  'Lucía', 'Simón', 'Elena', 'Tomás', 'Marta', 'Julián', 'Irene', 'Samuel', 'Clara', 'Emilio', 'Nora', 'Pablo',
];
const LAST_NAMES = ['Prueba', 'Ejemplo', 'Demo', 'Ficticio', 'Muestra', 'Ensayo'];
const TEST_PLACE = 'Ciudad de prueba';
const TEST_NOTE = 'Nota de prueba';
const TEST_ADDRESS = 'Dirección de prueba';
const EMAIL_DOMAIN = 'ejemplo.invalid';
const MAX_TRIES = 200;
// Tries with the friendly shape of an invented name before the plain one
const PRETTY_TRIES = 40;
const LEAK_ROWS = 50;
const SAMPLE_ROWS = 4;
// A name or an address this long is also looked for inside longer texts
const WHOLE = 8;

// Which kind of datum each field of the template is; any other text outside the identity of the unit is free text
const FIELD_KIND = {
  buyerName: 'names', buyerId: 'ids', phone1: 'phones', phone2: 'phones', email: 'emails', address: 'address', idPlace: 'place',
  advisorName: 'advisorName', advisorId: 'advisorId',
};
const CHOICE_OF = {
  names: 'names', ids: 'ids', phones: 'phones', emails: 'emails', address: 'places', place: 'places', advisorName: 'advisors', advisorId: 'advisors', text: 'notes',
};
// Text a person may have written something in: the only columns a real datum can hide in
const TEXT_TYPES = ['text', 'id', 'phone', 'email'];

const blank = (value) => value === null || value === undefined || String(value).trim() === '';
const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim();
/** Without accents, in capitals and with single spaces: how two writings of a name are the same name */
const plain = (value) => oneLine(String(value).normalize('NFD').replace(/[̀-ͯ]/g, '')).toUpperCase();
const digitsOf = (value) => String(value).replace(/\D/g, '');
const segments = (value) => String(value).split(' | ').map((part) => part.trim()).filter(Boolean);

const columnsOf = ({ headers, columnKeys }, catalog) => {
  const fieldOf = new Map(catalog.fields.map((field) => [field.key, field]));
  return columnKeys.map((key, index) => {
    const field = fieldOf.get(key);
    const kind = FIELD_KIND[key] || (key === 'method' ? 'method' : field?.type === 'text' && field.group !== 'unit' ? 'text' : null);
    return { index, key, header: String(headers[index] || '').trim(), kind, text: key === 'method' || TEXT_TYPES.includes(field?.type) };
  });
};

// ---------------------------------------------------------------- choices

const PHONE = /^3\d{9}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The choices of a request, checked. Whatever is missing takes its default. */
export const parseChoices = (input) => {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { throw new AppError('Las opciones de anonimización no se pueden leer.', 400); }
  }
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('Las opciones de anonimización no se pueden leer.', 400);
  const choices = {};
  ANONYMIZE_OPTIONS.forEach(({ key, label, options }) => {
    const value = raw[key] === undefined ? options[0].value : raw[key];
    if (!options.some((option) => option.value === value)) throw new AppError(`«${label}» no tiene esa opción.`, 400);
    choices[key] = value;
  });
  if (choices.phones === 'test') {
    const phone = digitsOf(raw.testPhone ?? '').replace(/^57(?=3\d{9}$)/, '');
    if (!PHONE.test(phone)) throw new AppError('Escribe el celular de pruebas: 10 dígitos, empezando por 3.', 400);
    choices.testPhone = phone;
  }
  if (choices.emails === 'test') {
    const email = String(raw.testEmail ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) throw new AppError('Escribe el correo de pruebas.', 400);
    choices.testEmail = email;
  }
  return choices;
};

/** The kinds of datum a set of choices leaves real in the copy, by their label */
export const keptReal = (choices) => ANONYMIZE_OPTIONS
  .filter(({ key, options }) => options.find((option) => option.value === choices[key])?.real)
  .map(({ label }) => label);

// ---------------------------------------------------------------- invented data

const digest = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const pick = (hash, slot, size) => hash.readUInt32BE(slot * 4) % size;
/** A whole number of `length` digits that does not start with 0 */
const numberOf = (hash, length) => {
  const size = Math.min(Math.max(length, 6), 18);
  const low = 10n ** BigInt(size - 1);
  return String(low + (BigInt(`0x${hash.toString('hex')}`) % (9n * low)));
};

/**
 * Gives every real value its invented one: the same for the same value and key, never one that reads as
 * real data of the file (`reject`: a real value, or a text the search for real data would find, like a
 * phone that happens to hold someone's ID) and never the one another value got. The values are taken in
 * order, so a file gets the same answers every time; a second try is rare, and only then can the answer
 * depend on who else is in the file.
 */
const allocate = (key, kind, reals, { make, reject, same = (value) => value }) => {
  const taken = new Set();
  const out = new Map();
  [...reals].sort().forEach((real) => {
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const candidate = make(digest(key, `${kind}|${real}|${attempt}`), real, attempt);
      const mark = same(candidate);
      if (!taken.has(mark) && !reject(candidate, mark)) {
        taken.add(mark);
        out.set(real, candidate);
        return;
      }
    }
    throw new AppError('No se pudieron inventar datos de prueba para este archivo.', 500);
  });
  return out;
};

const initialsOf = (name) => oneLine(name).split(' ').map((word) => `${word[0].toUpperCase()}.`).join(' ');

// ---------------------------------------------------------------- the search for real data

/**
 * What to look for in a copy: the real personal data of the file that the choices do not keep.
 * `find(text)` says whether a text still carries one of them — a whole name, two words of one name,
 * an ID or phone number, an e-mail or an address.
 */
const secretsOf = (columns, rows, choices) => {
  const names = new Set();
  const numbers = new Set();
  const emails = new Set();
  const addresses = new Set();
  const placeholders = new Set([choices.testPhone, choices.testEmail].filter(Boolean));
  const add = { names, advisorName: names, ids: numbers, phones: numbers, advisorId: numbers, emails, address: addresses };
  columns.forEach(({ index, kind }) => {
    const set = add[kind];
    if (!set || choices[CHOICE_OF[kind]] === 'keep') return;
    rows.forEach(({ cells }) => {
      const value = cells[index];
      if (blank(value)) return;
      if (set === numbers) {
        const digits = digitsOf(value);
        if (digits.length >= 6 && !placeholders.has(digits)) numbers.add(digits);
        // An ID with letters: looked for as it is written
        else if (digits.length < 6 && plain(value).length >= 6) names.add(plain(value));
      } else if (set === emails) {
        const email = String(value).trim().toLowerCase();
        if (email.length >= 6 && !placeholders.has(email)) emails.add(email);
      } else if (plain(value).length > 3) set.add(plain(value));
    });
  });
  // word of a name → the names that have it: two words of the same name in one text give the person away
  const wordIndex = new Map();
  [...names].forEach((name, id) => {
    const words = new Set(name.split(/[^A-Z]+/).filter((word) => word.length > 3));
    if (words.size >= 2) words.forEach((word) => wordIndex.set(word, [...(wordIndex.get(word) || []), id]));
  });
  // The start of every name and address → the ones that start so: finds them inside a longer text in one pass
  const startIndex = new Map();
  [...names, ...addresses].filter((value) => value.length >= WHOLE).forEach((value) => {
    const start = value.slice(0, WHOLE);
    startIndex.set(start, [...(startIndex.get(start) || []), value]);
  });
  const numberLengths = [...new Set([...numbers].map((n) => n.length))];

  const find = (value) => {
    const text = plain(value);
    if (text.length < 4) return false;
    if (names.has(text) || addresses.has(text)) return true;
    const digits = String(value).replace(/[.\s()-]/g, '').match(/\d{6,}/g) || [];
    if (digits.some((run) => numberLengths.some((length) => {
      // A whole number, or a longer one that holds it (a phone after its country code): never a piece of 6 digits
      if (length === run.length) return numbers.has(run);
      if (length < 7 || length > run.length) return false;
      for (let at = 0; at + length <= run.length; at += 1) if (numbers.has(run.slice(at, at + length))) return true;
      return false;
    }))) return true;
    const addressed = String(value).toLowerCase().match(/[^\s<>,;:()]+@[^\s<>,;:()]+/g) || [];
    if (addressed.some((email) => emails.has(email.replace(/[.]+$/, '')))) return true;
    const hits = new Map();
    for (const word of new Set(text.split(/[^A-Z]+/))) {
      for (const id of wordIndex.get(word) || []) {
        hits.set(id, (hits.get(id) || 0) + 1);
        if (hits.get(id) >= 2) return true;
      }
    }
    for (let at = 0; at + WHOLE <= text.length; at += 1) {
      if (startIndex.get(text.slice(at, at + WHOLE))?.some((secret) => text.startsWith(secret, at))) return true;
    }
    return false;
  };
  return { find, size: names.size + numbers.size + emails.size + addresses.size };
};

/**
 * Looks for the real personal data of `realRows` in `rows`, the copy. Numbers, dates and lists are not
 * read: they are kept on purpose and hold no personal data.
 * @returns {{ ok, checked, found, leaks: [{ column, rows: number[], count }] }} `rows` are rows of the client's file
 */
export const verifyAnonymized = ({ columns, realRows, rows, choices }) => {
  const secrets = secretsOf(columns, realRows, choices);
  const leaks = new Map();
  const kept = (column) => choices[CHOICE_OF[column.kind]] === 'keep';
  rows.forEach((entry, at) => {
    columns.forEach((column) => {
      if (!column.text || kept(column)) return;
      const value = entry.cells[column.index];
      if (blank(value)) return;
      const real = realRows[at]?.cells[column.index];
      // A personal column that still says what the file says, whatever its length
      const untouched = CHOICE_OF[column.kind] && column.kind !== 'text' && !blank(real) && plain(real) === plain(value)
        && ![choices.testPhone, choices.testEmail].includes(String(value).trim().toLowerCase());
      if (untouched || secrets.find(value)) leaks.set(column.header, [...(leaks.get(column.header) || []), entry.row]);
    });
  });
  const list = [...leaks.entries()].map(([column, found]) => ({ column, count: found.length, rows: found.slice(0, LEAK_ROWS) }));
  return { ok: list.length === 0, checked: secrets.size, found: list.reduce((sum, leak) => sum + leak.count, 0), leaks: list };
};

// ---------------------------------------------------------------- the copy

/**
 * The rows of a normalized file with their personal data replaced, checked.
 * @param {object} normalized - what normalizeFile returns
 * @param {{ catalog, key: string, choices }} options - `choices` as parseChoices returns them
 * @returns {{ rows, counts, people, sample, verification, kept }} `rows` in the shape of `normalized.rows`
 */
export const anonymizeNormalized = (normalized, { catalog, key, choices }) => {
  const columns = columnsOf(normalized, catalog);
  const realRows = normalized.rows;
  const choiceOf = (kind) => choices[CHOICE_OF[kind]];
  const secrets = secretsOf(columns, realRows, choices);

  // Every real value of each kind, as it is compared: a name without accents, a number by its digits
  const reals = { names: new Set(), advisorName: new Set(), numbers: new Set(), advisorId: new Set(), ids: new Set(), phones: new Set(), emails: new Set() };
  const refOf = {
    names: plain, advisorName: plain, emails: (value) => String(value).trim().toLowerCase(),
    ids: (value) => digitsOf(value) || plain(value), advisorId: (value) => digitsOf(value) || plain(value), phones: (value) => digitsOf(value) || plain(value),
  };
  columns.forEach(({ index, kind }) => {
    if (!reals[kind]) return;
    realRows.forEach(({ cells }) => {
      if (blank(cells[index])) return;
      const ref = refOf[kind](cells[index]);
      reals[kind].add(ref);
      if (['ids', 'advisorId', 'phones'].includes(kind)) reals.numbers.add(ref);
    });
  });
  const allNames = new Set([...reals.names, ...reals.advisorName]);
  const realName = (candidate, mark) => allNames.has(mark) || secrets.find(candidate);
  const realNumber = (candidate) => reals.numbers.has(candidate) || secrets.find(candidate);
  // A file whose real names look like the invented ones can refuse them all: after a few tries the name
  // is one word and a number, which cannot read as two words of anybody's name
  const personName = (prefix) => (hash, real, attempt) => (attempt < PRETTY_TRIES
    ? `${prefix}${FIRST_NAMES[pick(hash, 0, FIRST_NAMES.length)]} ${LAST_NAMES[pick(hash, 1, LAST_NAMES.length)]} ${String(pick(hash, 2, 1000)).padStart(3, '0')}`
    : `${prefix || 'Comprador '}${String(pick(hash, 0, 100000)).padStart(5, '0')}`);
  const idNumber = (hash, real) => numberOf(hash, digitsOf(real).length || 8);
  const invented = {
    names: choiceOf('names') === 'invented' && allocate(key, 'name', reals.names, { make: personName(''), reject: realName, same: plain }),
    advisorName: choiceOf('advisorName') === 'invented' && allocate(key, 'advisor', reals.advisorName, { make: personName('Asesor '), reject: realName, same: plain }),
    ids: choiceOf('ids') === 'invented' && allocate(key, 'id', reals.ids, { make: idNumber, reject: realNumber }),
    advisorId: choiceOf('advisorId') === 'invented' && allocate(key, 'advisorId', reals.advisorId, { make: idNumber, reject: realNumber }),
    phones: choiceOf('phones') === 'invented' && allocate(key, 'phone', reals.phones, {
      make: (hash) => `3${String(pick(hash, 0, 51)).padStart(2, '0')}${String(pick(hash, 1, 10000000)).padStart(7, '0')}`, reject: realNumber,
    }),
    emails: choiceOf('emails') === 'invented' && allocate(key, 'email', reals.emails, {
      make: (hash) => `comprador${String(pick(hash, 0, 1000000)).padStart(6, '0')}@${EMAIL_DOMAIN}`, reject: (candidate) => reals.emails.has(candidate) || secrets.find(candidate),
    }),
  };

  // A text repeated in many rows is a category of the client («Tipo de venta: contado»), not a note about someone
  const uses = new Map();
  columns.filter(({ kind }) => kind === 'text' || kind === 'method').forEach(({ index }) => {
    realRows.forEach(({ cells }) => {
      if (!blank(cells[index])) new Set(segments(cells[index])).forEach((part) => uses.set(plain(part), (uses.get(plain(part)) || 0) + 1));
    });
  });
  const common = Math.min(20, Math.max(3, Math.ceil(realRows.length / 75)));
  const category = new Map();
  const isCategory = (part) => {
    const mark = plain(part);
    if (!category.has(mark)) category.set(mark, (uses.get(mark) || 0) >= common && !secrets.find(part));
    return category.get(mark);
  };

  const replace = {
    names: (value) => (choiceOf('names') === 'initials' ? initialsOf(value) : invented.names.get(plain(value))),
    advisorName: (value) => invented.advisorName.get(plain(value)),
    ids: (value) => invented.ids.get(refOf.ids(value)),
    advisorId: (value) => invented.advisorId.get(refOf.advisorId(value)),
    phones: (value) => (choiceOf('phones') === 'test' ? choices.testPhone : choiceOf('phones') === 'empty' ? null : invented.phones.get(refOf.phones(value))),
    emails: (value) => (choiceOf('emails') === 'test' ? choices.testEmail : choiceOf('emails') === 'empty' ? null : invented.emails.get(refOf.emails(value))),
    address: (value) => {
      if (choiceOf('address') === 'empty') return null;
      // Never in the shape of a street: an invented «Calle 10 # 20-30» could be where someone of the file lives
      return `${TEST_ADDRESS} ${pick(digest(key, `address|${plain(value)}`), 0, 100000)}`;
    },
    place: () => (choiceOf('place') === 'empty' ? null : TEST_PLACE),
    // A note that changes in the file changes in the copy: its number comes from its text
    text: (value) => (choiceOf('text') === 'empty' ? null
      : segments(value).map((part) => (isCategory(part) ? part : `${TEST_NOTE} ${pick(digest(key, `note|${plain(part)}`), 0, 10000)}`)).join(' | ')),
    // How a payment was made is a short list of words; anything else there is left out
    method: (value) => (isCategory(value) ? value : null),
  };

  const counts = Object.fromEntries(ANONYMIZE_OPTIONS.map(({ key: kind }) => [kind, 0]));
  const rows = realRows.map((entry) => {
    const cells = [...entry.cells];
    const original = { ...entry.original };
    columns.forEach(({ index, kind }) => {
      const value = cells[index];
      if (!kind || blank(value) || choiceOf(kind) === 'keep') return;
      const next = replace[kind](value) ?? null;
      if (next === value) return;
      cells[index] = next;
      // What the cell said in the client's file stays out of the copy too
      delete original[index];
      if (CHOICE_OF[kind]) counts[CHOICE_OF[kind]] += 1;
    });
    return { ...entry, cells, original };
  });

  const personal = columns.filter(({ kind }) => CHOICE_OF[kind] && kind !== 'text');
  const sample = rows.map((entry, at) => ({ entry, real: realRows[at] }))
    .filter(({ real }) => personal.some(({ index, kind }) => kind === 'names' && !blank(real.cells[index])))
    .slice(0, SAMPLE_ROWS)
    .map(({ entry, real }) => ({
      row: entry.row,
      unit: entry.unit,
      items: personal.filter(({ index }) => !blank(real.cells[index])).map(({ index, header }) => ({
        column: header, before: String(real.cells[index]), after: blank(entry.cells[index]) ? '' : String(entry.cells[index]),
      })),
    }));

  return {
    rows,
    counts,
    people: reals.ids.size || reals.names.size,
    sample,
    kept: keptReal(choices),
    verification: verifyAnonymized({ columns, realRows, rows, choices }),
  };
};

// ---------------------------------------------------------------- the project

/** The key the invented data of a project comes from, made the first time it is needed. It never leaves the server. */
export const projectKey = async ({ tenantId, companyId }) => {
  const state = await ImportState.findOneAndUpdate(
    { companyId },
    { $setOnInsert: { tenantId, companyId, key: crypto.randomBytes(32).toString('hex') } },
    { upsert: true, new: true },
  ).select('+key');
  if (state.key) return state.key;
  // A state saved before it had a key
  const key = crypto.randomBytes(32).toString('hex');
  const saved = await ImportState.findOneAndUpdate({ companyId, key: { $exists: false } }, { $set: { key } }, { new: true }).select('+key');
  return saved?.key || (await ImportState.findOne({ companyId }).select('+key')).key;
};

/**
 * Whether anonymized data may go into the project, and with which choices. `mode` is the one of
 * syncModeOf: a project without sales takes either; one loaded only with anonymized files takes
 * anonymized ones, with the choices it already has; any other holds real buyers and takes real data.
 */
export const anonymizeStatus = async ({ companyId }, mode) => {
  const state = await ImportState.findOne({ companyId }).select('data anonymize').lean();
  const anonymized = mode !== 'first' && state?.data === 'anonymized';
  const canUpload = mode === 'first' || anonymized;
  return {
    // What this project holds today
    data: mode === 'first' ? 'empty' : anonymized ? 'anonymized' : 'real',
    canUploadAnonymized: canUpload,
    reason: canUpload ? '' : 'Este proyecto ya tiene compradores reales: subir datos anonimizados los reemplazaría por inventados. Para probar, usa un proyecto vacío.',
    // An anonymized project keeps its choices: with others, every buyer would look changed
    locked: anonymized,
    choices: state?.anonymize ? { ...DEFAULT_CHOICES, ...state.anonymize } : DEFAULT_CHOICES,
  };
};

/** Remembers what went into the project (`data`: real | anonymized) and, when given, the choices of its last copy */
export const rememberProjectData = async ({ tenantId, companyId }, { data, choices } = {}) => {
  const set = { ...(data ? { data } : {}), ...(choices ? { anonymize: choices } : {}) };
  if (Object.keys(set).length === 0) return;
  await ImportState.updateOne({ companyId }, { $set: set, $setOnInsert: { tenantId, companyId } }, { upsert: true });
};
