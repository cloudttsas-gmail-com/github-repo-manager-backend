import ImportProfile from '../models/ImportProfile.js';
import AppError from '../utils/AppError.js';
import { plain } from '../utils/portfolioSheet.js';

/**
 * The saved way of reading a project's own spreadsheet (models/ImportProfile.js): checking what the
 * wizard sends, saving it as a new version and finding its columns again in the next file.
 */

const MAX_HEADER = 200;
const MAX_COLUMN = 1000;
const MAX_GROUP = 20;
const MAX_GROUPS = 200;
const MAX_EXTRA = 400;
const MAX_VALUES = 300;
const MAX_VALUE_LENGTH = 200;
const LIST_TYPES = ['choice', 'yesno'];
const MAX_NOTE_LENGTH = 200;
/** Where the note of a value goes: columns of the template that take free text about the sale */
export const NOTE_TARGETS = ['notes', 'legal'];

const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

const parseRef = (ref, what) => {
  if (!ref || typeof ref !== 'object' || typeof ref.header !== 'string' || ref.header.length > MAX_HEADER
    || !whole(ref.occurrence ?? 1, 1, MAX_COLUMN) || !whole(ref.index, 0, MAX_COLUMN)) {
    throw new AppError(`La columna de ${what} no es válida`, 400);
  }
  return { header: ref.header.trim(), occurrence: ref.occurrence ?? 1, index: ref.index };
};

const refKey = ({ header, occurrence }) => `${plain(header)}#${occurrence}`;

/**
 * What the wizard sends, checked against the catalog. A profile may be saved half done (the person
 * comes back to it); `missingFields` says what it still lacks to be used.
 */
export const parseProfile = (body = {}, catalog) => {
  if (body.template !== catalog.template) throw new AppError('Esa plantilla no existe', 400);
  const sheet = body.sheet || {};
  if (typeof sheet.name !== 'string' || !sheet.name.trim() || sheet.name.length > 100 || !whole(sheet.headerRow, 1, 100000)) {
    throw new AppError('Falta la hoja o la fila de los títulos', 400);
  }

  const mappable = new Map(catalog.fields.filter((f) => !f.computed).map((f) => [f.key, f]));
  const used = new Map();
  const take = (ref, label) => {
    const key = refKey(ref);
    if (used.has(key)) throw new AppError(`La columna «${ref.header}» está en ${used.get(key)} y en ${label}: una columna de tu archivo va en un solo lugar`, 400);
    used.set(key, label);
    return ref;
  };

  const fields = {};
  Object.entries(body.fields && typeof body.fields === 'object' ? body.fields : {}).forEach(([key, ref]) => {
    const field = mappable.get(key);
    if (!field) throw new AppError('Una de las columnas de Operix no existe', 400);
    fields[key] = take(parseRef(ref, field.header.trim()), field.header.trim());
  });

  const repeated = {};
  Object.entries(body.repeated && typeof body.repeated === 'object' ? body.repeated : {}).forEach(([key, block]) => {
    const known = catalog.repeated.find((r) => r.key === key);
    if (!known) throw new AppError('Uno de los grupos de pagos no existe', 400);
    const { size, count, parts = {} } = block || {};
    if (!whole(size, 1, MAX_GROUP) || !whole(count, 1, MAX_GROUPS) || !whole(parts.paid, 0, size - 1)
      || (parts.method !== undefined && parts.method !== null && (!whole(parts.method, 0, size - 1) || parts.method === parts.paid))) {
      throw new AppError(`Revisa «${known.label}»: cuántas columnas ocupa cada pago y cuál es el valor pagado`, 400);
    }
    repeated[key] = {
      start: parseRef(block.start, known.label), size, count, parts: { paid: parts.paid, ...(whole(parts.method, 0, size - 1) && { method: parts.method }) },
    };
  });

  const extra = (list, label) => {
    if (list !== undefined && (!Array.isArray(list) || list.length > MAX_EXTRA)) throw new AppError('La lista de columnas no es válida', 400);
    return (list || []).map((ref) => take(parseRef(ref, label), label));
  };
  const notes = extra(body.notes, 'observaciones');
  const ignored = extra(body.ignored, 'las que no se usan');


  // What each word of a list column means: only the values its column of Operix accepts, or empty
  // As a list ([{ field, key, to }]) or as field → word → value. The app sends the list: a word of the file
  // may hold a dot, and the API drops the keys of a JSON body that do
  const values = {};
  const sent = Array.isArray(body.values)
    ? body.values.slice(0, MAX_VALUES * 10).reduce((all, item) => ({ ...all, [item?.field]: { ...all[item?.field], [String(item?.key ?? '')]: item?.to } }), {})
    : body.values && typeof body.values === 'object' ? body.values : {};
  Object.entries(sent).forEach(([key, map]) => {
    const field = mappable.get(key);
    if (!field || !LIST_TYPES.includes(field.type) || !map || typeof map !== 'object' || Object.keys(map).length > MAX_VALUES) {
      throw new AppError('La traducción de valores no es válida', 400);
    }
    values[key] = {};
    Object.entries(map).forEach(([word, to]) => {
      if (word.length > MAX_VALUE_LENGTH || (to !== '' && !field.values.includes(to))) {
        throw new AppError(`«${String(to).slice(0, 40)}» no es un valor de ${field.header.trim()}`, 400);
      }
      values[key][plain(word)] = to;
    });
  });
  // A note per value of a list column: a word of the file, the column it goes to and its text
  if (body.valueNotes !== undefined && (!Array.isArray(body.valueNotes) || body.valueNotes.length > MAX_VALUES * 10)) {
    throw new AppError('Las notas de los valores no son válidas', 400);
  }
  const seenNotes = new Set();
  const valueNotes = (body.valueNotes || []).flatMap((item) => {
    const field = mappable.get(item?.field);
    const text = typeof item?.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : null;
    const word = String(item?.key ?? '');
    if (!field || !LIST_TYPES.includes(field.type) || !NOTE_TARGETS.includes(item.target) || text === null || word.length > MAX_VALUE_LENGTH) {
      throw new AppError('Una nota de los valores no es válida', 400);
    }
    if (text.length > MAX_NOTE_LENGTH) throw new AppError(`La nota de «${word.slice(0, 40)}» pasa de ${MAX_NOTE_LENGTH} caracteres`, 400);
    const id = `${field.key}|${plain(word)}`;
    if (!text || seenNotes.has(id)) return [];
    seenNotes.add(id);
    return [{ field: field.key, key: plain(word), target: item.target, text }];
  });
  const order = body.dates?.order ?? 'dmy';
  if (!['dmy', 'mdy'].includes(order)) throw new AppError('El orden de las fechas no es válido', 400);

  return {
    template: catalog.template, sheet: { name: sheet.name.trim(), headerRow: sheet.headerRow }, fields, repeated, notes, ignored, values, valueNotes, dates: { order },
  };
};

/** The translations of a profile as stored (a list) and as used (field → word → value of Operix) */
const valuesList = (values = {}) => Object.entries(values).flatMap(([field, map]) => Object.entries(map).map(([key, to]) => ({ field, key, to })));
export const valuesOf = (profile) => (Array.isArray(profile?.values)
  ? profile.values.reduce((all, { field, key, to }) => ({ ...all, [field]: { ...all[field], [key]: to } }), {})
  : profile?.values || {});

/** The notes of the values of a profile, as a list ({ field, key, target, text }) */
export const valueNotesOf = (profile) => (profile?.valueNotes || []).map(({ field, key, target, text }) => ({ field, key, target, text }));

/** Fields of the template a profile still lacks to read a file: the ones no row gets in right without. */
export const missingFields = (profile, catalog) => {
  const fields = profile.fields instanceof Map ? Object.fromEntries(profile.fields) : profile.fields || {};
  return catalog.fields.filter((f) => !f.computed && ['required', 'sale'].includes(f.requirement) && !fields[f.key]).map((f) => f.key);
};

export const currentProfile = ({ tenantId, companyId }, template = 'portfolio') => (
  ImportProfile.findOne({ tenantId, companyId, template }).sort({ version: -1 }).lean());

/** Saves the profile as the next version of the project. Two saves at once never share a version. */
export const saveProfile = async ({ tenantId, companyId }, profile, actor) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = await currentProfile({ tenantId, companyId }, profile.template);
    try {
      const saved = await ImportProfile.create({
        ...profile, values: valuesList(profile.values), tenantId, companyId, version: (last?.version || 0) + 1, savedBy: actor,
      });
      return saved.toObject({ flattenMaps: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw new AppError('Otra persona está guardando el perfil de este proyecto. Intenta de nuevo.', 409);
};

/** A stored profile as the app reads it. */
export const profileView = (profile, catalog) => (profile ? {
  template: profile.template,
  version: profile.version,
  sheet: profile.sheet,
  fields: profile.fields || {},
  repeated: profile.repeated || {},
  notes: profile.notes || [],
  ignored: profile.ignored || [],
  values: valuesOf(profile),
  valueNotes: valueNotesOf(profile),
  dates: { order: profile.dates?.order || 'dmy' },
  missingFields: missingFields(profile, catalog),
  savedAt: profile.createdAt,
  savedBy: profile.savedBy?.name || '',
} : null);

/**
 * A profile against the columns of a file just read (importInspect.service.js): where each remembered
 * column is now, which ones are gone (`missing`, by title) and which columns with data the profile
 * never saw (`added`). A payments block that kept its shape and grew (more quotas) is extended.
 * @returns {{ matches, missing, added, extended, mapping }}
 */
export const matchProfile = (profile, columns, detected = {}) => {
  const byKey = new Map(columns.map((c) => [refKey(c), c]));
  const missing = [];
  const find = (ref) => {
    const column = byKey.get(refKey(ref));
    if (!column && !missing.includes(ref.header)) missing.push(ref.header);
    return column;
  };
  const covered = new Set();
  const cover = (column) => { if (column) covered.add(column.index); return column?.index; };

  const fields = {};
  Object.entries(profile.fields || {}).forEach(([key, ref]) => {
    const index = cover(find(ref));
    if (index !== undefined) fields[key] = index;
  });

  const repeated = {};
  const extended = [];
  const last = columns.length ? columns[columns.length - 1].index : -1;
  Object.entries(profile.repeated || {}).forEach(([key, block]) => {
    const start = find(block.start)?.index;
    if (start === undefined) return;
    const found = detected[key];
    const grew = found && found.start === start && found.size === block.size && found.count > block.count;
    const count = grew ? found.count : block.count;
    if (grew) extended.push(key);
    if (start + block.size * count - 1 > last && !missing.includes(block.start.header)) missing.push(block.start.header);
    repeated[key] = { start, size: block.size, count, parts: block.parts };
    for (let i = start; i < start + block.size * count; i++) covered.add(i);
  });

  const notes = (profile.notes || []).map((ref) => cover(find(ref))).filter((i) => i !== undefined);
  const ignored = (profile.ignored || []).map((ref) => cover(find(ref))).filter((i) => i !== undefined);
  const added = columns.filter((c) => !covered.has(c.index) && c.filled > 0).map((c) => c.header || `Columna ${c.letter}`);
  return {
    matches: missing.length === 0 && added.length === 0, missing, added, extended, mapping: { fields, repeated, notes, ignored },
  };
};
