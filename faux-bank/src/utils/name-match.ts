/**
 * Name Matching for Sanctions Screening
 *
 * Screening cannot rely on exact equality: sanctioned parties appear under
 * transliterations, reversed name orders, and deliberate misspellings. These
 * helpers implement the Jaro-Winkler similarity used across the industry for
 * this purpose, which rewards matching prefixes — the part of a name least
 * likely to be altered.
 */

/**
 * Reduce a name to a comparable form: uppercase, accents folded to ASCII,
 * punctuation removed and whitespace collapsed.
 */
export function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    // Strip combining diacritical marks so "Munoz" and its accented form agree.
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Jaro similarity: the proportion of matching characters, discounted by the
 * number of transpositions between them.
 */
export function jaro(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  // Characters are only considered matching if they fall within this distance.
  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);

  const aMatched = new Array<boolean>(a.length).fill(false);
  const bMatched = new Array<boolean>(b.length).fill(false);

  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, b.length);

    for (let j = start; j < end; j++) {
      if (bMatched[j] || a[i] !== b[j]) continue;
      aMatched[i] = true;
      bMatched[j] = true;
      matches++;
      break;
    }
  }

  if (matches === 0) return 0;

  // Count matched pairs that appear in a different relative order.
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) continue;
    while (!bMatched[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  const halfTranspositions = transpositions / 2;

  return (
    (matches / a.length + matches / b.length + (matches - halfTranspositions) / matches) / 3
  );
}

/** Weight applied to a shared prefix; 0.1 is the conventional value. */
const WINKLER_SCALING = 0.1;

/** Maximum prefix length considered. */
const MAX_PREFIX = 4;

/**
 * Jaro-Winkler similarity, which boosts the Jaro score for names sharing a
 * leading prefix.
 */
export function jaroWinkler(a: string, b: string): number {
  const base = jaro(a, b);

  // The prefix bonus is only applied to reasonably similar names, so that
  // unrelated names sharing a first letter are not inflated.
  if (base < 0.7) return base;

  let prefix = 0;
  const limit = Math.min(MAX_PREFIX, a.length, b.length);
  for (let i = 0; i < limit; i++) {
    if (a[i] !== b[i]) break;
    prefix++;
  }

  return base + prefix * WINKLER_SCALING * (1 - base);
}

/**
 * Compare two names, tolerating a reordered given name and surname.
 *
 * "Kelvane Vantor" screens against a list entry of "Vantor Kelvane" because
 * the token sets are compared in both the given and the sorted order.
 */
export function compareNames(candidate: string, listEntry: string): number {
  const a = normalizeName(candidate);
  const b = normalizeName(listEntry);

  if (a === b) return 1;

  const direct = jaroWinkler(a, b);

  // Sorting tokens makes the comparison insensitive to name order.
  const sortedA = a.split(' ').sort().join(' ');
  const sortedB = b.split(' ').sort().join(' ');
  const reordered = jaroWinkler(sortedA, sortedB);

  return Math.max(direct, reordered);
}
