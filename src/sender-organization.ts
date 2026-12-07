// ---------------------------------------------------------------------------
// Sender organization comparison — used to veto similarity thread matches between
// different organizations that send through the same platform (e.g. two Meetup groups,
// both from info@email.meetup.com). Pure functions, no I/O.
//
// The veto fails open: it only fires when both names are present and clearly differ.
// A wrong "same" falls back to plain similarity matching (the behaviour before the veto
// existed); a wrong "different" would split a real thread, so comparison leans permissive.
// ---------------------------------------------------------------------------

const FUZZY_MATCH_THRESHOLD = 0.85;

/**
 * Language-independent normalization: lowercase, strip accents/diacritics, replace every
 * non letter/number character (punctuation, emoji, brackets) with a space, collapse whitespace.
 */
export function normalizeSenderOrganization(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * True unless both names are present and clearly name different organizations.
 * - Either side missing/empty → true (nothing to compare; no veto).
 * - One name's tokens are a subset of the other's → true ("Mindstone" vs "Mindstone London").
 * - Otherwise Jaro-Winkler over the sorted token strings ≥ 0.85 → true (typos, word order).
 */
export function isSameSenderOrganization(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return true;
  const na = normalizeSenderOrganization(a);
  const nb = normalizeSenderOrganization(b);
  if (!na || !nb) return true;
  if (na === nb) return true;

  const ta = new Set(na.split(" "));
  const tb = new Set(nb.split(" "));
  if (isSubset(ta, tb) || isSubset(tb, ta)) return true;

  const sortedA = [...ta].sort().join(" ");
  const sortedB = [...tb].sort().join(" ");
  return jaroWinkler(sortedA, sortedB) >= FUZZY_MATCH_THRESHOLD;
}

function isSubset(small: Set<string>, large: Set<string>): boolean {
  for (const t of small) {
    if (!large.has(t)) return false;
  }
  return true;
}

export function jaroWinkler(s1: string, s2: string): number {
  const a = [...s1];
  const b = [...s2];
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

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

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) continue;
    while (!bMatched[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  const jaro = (matches / a.length + matches / b.length + (matches - transpositions / 2) / matches) / 3;

  let prefix = 0;
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}
