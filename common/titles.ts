// Title normalisation shared by the catalogue (title_keys) and upload
// matching: "Sousou no Frieren", "SOUSOU NO FRIEREN" and "Sousou_no.Frieren"
// all become "sousou no frieren".
export function normalizeTitle(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    // Recompose so Japanese voiced marks (ビ = ヒ + ゛) survive.
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Distinct, non-empty normalised keys for a set of titles. */
export function titleKeys(titles: (string | null | undefined)[]): string[] {
  const keys = new Set<string>();
  for (const t of titles) {
    const k = t ? normalizeTitle(t) : '';
    if (k) keys.add(k);
  }
  return [...keys].slice(0, 50);
}

/** Token-set similarity in [0, 1] (Sørensen–Dice over words). */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeTitle(a).split(' ').filter(Boolean));
  const tb = new Set(normalizeTitle(b).split(' ').filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return (2 * shared) / (ta.size + tb.size);
}
