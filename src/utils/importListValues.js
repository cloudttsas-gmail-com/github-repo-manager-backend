import { plain, yesNo, parseBehavior } from './portfolioSheet.js';
import { documentTypeName, parseDocumentType } from './identityDocument.js';

/**
 * The words of a list column of the template that Operix understands by itself (import wizard): the state of
 * the unit, yes or no, the behavior of the buyer. Used to translate a file and to recognize a column by what it holds.
 */

// Older words for the state of a sale, read as the importer reads its CONTRATOS column
const STATE_WORDS = { firmado: 'Vendido', 'firmado solo rl': 'Vendido', 'sin registro': 'Disponible' };

/** What Operix already understands of a list value, as one of the options of its column; undefined when it has no rule */
export const knownValue = (field, raw) => {
  const text = plain(raw);
  if (!text) return undefined;
  const option = field.values.find((value) => plain(value) === text);
  if (option) return option;
  if (field.key === 'unitState') return STATE_WORDS[text];
  if (field.key === 'behavior') {
    const word = parseBehavior(raw);
    return field.values.find((value) => plain(value).startsWith(String(word).toLowerCase()));
  }
  if (field.key === 'documentType') {
    const type = parseDocumentType(raw);
    return type ? documentTypeName({ documentType: type }) : undefined;
  }
  if (field.key === 'clearance' && text.includes('paz y salvo')) return 'Si';
  const answer = yesNo(raw);
  return answer === undefined ? undefined : answer ? 'Si' : 'No';
};
