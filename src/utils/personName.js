import { plain } from './portfolioSheet.js';

/** How many characters have to change to turn one text into the other */
export const distance = (a, b) => {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
};

const SIMILARITY = 0.8;
const wordsOf = (name) => plain(name).split(' ').filter(Boolean).sort();

/**
 * Whether two written names say the same person: the same words, or one with fewer names than the
 * other. A different letter is not enough («Marina» / «María»): for what cannot be undone.
 */
export const isSamePerson = (first, second) => {
  const [short, long] = [wordsOf(first), wordsOf(second)].sort((a, b) => a.length - b.length);
  if (!short.length) return false;
  return (short.length > 1 || long.length === 1) && short.every((word) => long.includes(word));
};

/**
 * Whether two written names can be the same person: a typo («Gomes» / «Gómez») or one with fewer
 * names than the other («Ana Ruiz» / «Ana María Ruiz»). Order, accents and case do not count.
 */
export const couldBeSamePerson = (first, second) => {
  const [a, b] = [wordsOf(first), wordsOf(second)];
  if (!a.length || !b.length) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length > 1 && short.every((word) => long.includes(word))) return true;
  const [x, y] = [a.join(' '), b.join(' ')];
  return 1 - distance(x, y) / Math.max(x.length, y.length) >= SIMILARITY;
};
