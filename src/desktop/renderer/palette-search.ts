// Pure, deterministic fuzzy matching for the command palette. No DOM or Node
// APIs so the renderer and unit tests share the exact same implementation.

export interface PaletteSearchFields {
  title: string;
  subtitle?: string;
  search?: string;
}

export interface RankedPaletteItem<T> {
  item: T;
  score: number;
  index: number;
}

const TITLE_WEIGHT = 1;
const SUBTITLE_WEIGHT = 0.6;
const SEARCH_WEIGHT = 0.45;
const BOUNDARY_PATTERN = /[\s\-_/(),.:;|&+]/;

function fold(text: string): string {
  return text.toLocaleLowerCase("tr");
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  return BOUNDARY_PATTERN.test(text.charAt(index - 1));
}

// Returns 0..1 for one query token inside one normalized field, or null.
export function fuzzyTokenScore(token: string, text: string): number | null {
  const needle = fold(token.trim());
  if (!needle) return 0;
  const haystack = fold(text);
  if (!haystack) return null;
  if (haystack === needle) return 1;
  if (haystack.startsWith(needle)) return 0.92;

  const at = haystack.indexOf(needle);
  if (at >= 0) {
    if (isWordBoundary(haystack, at)) return 0.84;
    const positionPenalty = Math.min(0.08, (at / haystack.length) * 0.08);
    return 0.7 - positionPenalty;
  }

  // Scattered subsequence match: every needle character appears in order.
  let cursor = 0;
  let first = -1;
  let last = -1;
  let previous = -2;
  for (let i = 0; i < needle.length; i += 1) {
    const ch = needle.charAt(i);
    const found = haystack.indexOf(ch, cursor);
    if (found < 0) return null;
    if (first < 0) first = found;
    if (found === previous + 1) last = found;
    else last = Math.max(last, found);
    previous = found;
    cursor = found + 1;
  }
  const span = Math.max(1, last - first + 1);
  const density = needle.length / span;
  const boundaryBonus = isWordBoundary(haystack, first) ? 0.05 : 0;
  return Math.min(0.55, 0.22 + 0.28 * density + boundaryBonus);
}

// Multi-token AND match with title > subtitle > hidden search text weighting.
// Returns null when at least one token cannot be found; 0 for an empty query.
export function paletteMatchScore(query: string, fields: PaletteSearchFields): number | null {
  const trimmed = query.trim();
  if (!trimmed) return 0;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;

  const weightedFields: Array<[string, number]> = [
    [fields.title ?? "", TITLE_WEIGHT],
    [fields.subtitle ?? "", SUBTITLE_WEIGHT],
    [fields.search ?? "", SEARCH_WEIGHT],
  ];

  let total = 0;
  for (const token of tokens) {
    let best: number | null = null;
    for (const [text, weight] of weightedFields) {
      const tokenScore = fuzzyTokenScore(token, text);
      if (tokenScore === null) continue;
      const weighted = tokenScore * weight;
      if (best === null || weighted > best) best = weighted;
    }
    if (best === null) return null;
    total += best;
  }

  let score = total / tokens.length;
  if (tokens.length > 1) {
    const title = fold(fields.title ?? "");
    if (title.includes(fold(trimmed))) score = Math.min(1.5, score + 0.15);
  }
  return score;
}

// Filters matching items and sorts by score descending, keeping original
// order on ties. A blank query returns every item unchanged.
export function rankPaletteItems<T>(
  query: string,
  items: readonly T[],
  fieldsOf: (item: T) => PaletteSearchFields,
): RankedPaletteItem<T>[] {
  const indexed = items.map((item, index) => ({ item, index, score: 0 }));
  if (!query.trim()) return indexed;
  const ranked: RankedPaletteItem<T>[] = [];
  for (const entry of indexed) {
    const score = paletteMatchScore(query, fieldsOf(entry.item));
    if (score !== null) ranked.push({ item: entry.item, score, index: entry.index });
  }
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked;
}
