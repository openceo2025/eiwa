/**
 * "lex/0": a stand-in for the semantic address of SPEC.md chapter 6.
 *
 * It compares words, not meaning. Two descriptions of one situation in different words do not meet
 * here. It exists so that recall works before a reference embedding model is chosen, and it is
 * derived data: nothing computed here is stored or hashed.
 */

export const LEX_VERSION = "lex/0";

const STOPWORDS = new Set(
  `a an the of to in on at by for from with and or but is are was were be been being it its this that
   these those as so not no into than then when while which who what had has have did do does some any
   all after before again there their also only just very can could would will about over under up down
   out off if because per via each more most other such through during between both same`
    .split(/\s+/)
    .filter((word) => word.length > 0),
);

const VOWEL = /[aeiouy]/;

/**
 * Crude suffix stripping, so that "quotes", "quoted" and "quoting" count as one word.
 * The results are not words ("quot", "pag"); they only have to be the same on both sides.
 */
export function stem(word: string): string {
  if (word.length < 3 || /\d/.test(word)) return word;
  let out = word;
  if (out.endsWith("ies") && out.length > 4) out = `${out.slice(0, -3)}y`;
  else if (/(?:ss|x|ch|sh)es$/.test(out)) out = out.slice(0, -2);
  else if (out.endsWith("s") && !/(?:ss|us|is)$/.test(out)) out = out.slice(0, -1);
  if (out.endsWith("ing") && VOWEL.test(out.slice(0, -3))) out = out.slice(0, -3);
  else if (out.endsWith("ied") && out.length > 4) out = `${out.slice(0, -3)}y`;
  else if (out.endsWith("ed") && !out.endsWith("eed") && VOWEL.test(out.slice(0, -2))) out = out.slice(0, -2);
  if (/([b-df-hjkmnp-rtv-wy])\1$/.test(out)) out = out.slice(0, -1);
  if (out.endsWith("e") && out.length > 2) out = out.slice(0, -1);
  return out;
}

/** Word and word-pair counts of a text. Pairs carry word order; they weigh half. */
export function terms(text: string): Map<string, number> {
  const tokens = (text.toLowerCase().replace(/\{\d+\}/g, " ").match(/[a-z0-9]+(?:\.[0-9]+)*/g) ?? [])
    .filter((token) => !STOPWORDS.has(token))
    .map(stem);
  const out = new Map<string, number>();
  const add = (term: string, weight: number): void => {
    out.set(term, (out.get(term) ?? 0) + weight);
  };
  tokens.forEach((token, i) => {
    add(token, 1);
    const next = tokens[i + 1];
    if (next !== undefined) add(`${token} ${next}`, 0.5);
  });
  return out;
}

/** How rare each term is among the documents; rarer terms count for more. */
export function rarity(documents: Map<string, number>[]): (term: string) => number {
  const seen = new Map<string, number>();
  for (const document of documents) {
    for (const term of document.keys()) seen.set(term, (seen.get(term) ?? 0) + 1);
  }
  const total = documents.length;
  return (term) => Math.log((total + 1) / ((seen.get(term) ?? 0) + 1)) + 1;
}

export function cosine(a: Map<string, number>, b: Map<string, number>, weight: (term: string) => number): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [term, count] of a) {
    const value = count * weight(term);
    normA += value * value;
    const other = b.get(term);
    if (other !== undefined) dot += value * other * weight(term);
  }
  for (const [term, count] of b) {
    const value = count * weight(term);
    normB += value * value;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}
