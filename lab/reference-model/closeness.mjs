import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cosine as lexCosine, rarity, terms } from "../../src/lex.ts";
import { cosine, embedEach, loadSession, loadTokenizer, PREFIXES, truncate } from "./model.mjs";

/**
 * Closeness of paraphrases (docs/reference-model-candidates.md 7.8).
 *
 *   node closeness.mjs     writes results/closeness.json and prints a summary
 *
 * Records, two sets:
 *   free   for each of the 24 situations, the eiwa record and three rewordings in free styles (96 texts)
 *   eiwa   the eiwa record and two more rewordings in the eiwa form (72 texts)
 * Queries: per situation one English, one Japanese, and one hard English query without the
 * distinctive words.
 *
 * record to record (what the address needs: one situation, one branch)
 *   nn        the nearest other record is from the same situation
 *   apart     every rewording of the situation is closer than any record of another situation
 *   twin      every rewording is closer than any record of the twin situation
 *   margin    median of (least similar own rewording - most similar other record)
 *   cell8     chance that two records share a cell when the centered space is cut by 8 random
 *             hyperplanes (256 cells, like the first stage of the address): (1 - angle/pi)^8.
 *             A trained codebook does better than random cuts; this only compares the settings.
 * query to record (what recall needs)
 *   r@1, r@3  a record of the right situation is first, or among the first three
 *   mrr       mean reciprocal rank of the first right record
 */

const data = JSON.parse(readFileSync(new URL("./paraphrases.json", import.meta.url), "utf8"));
const S = data.situations;
const index = new Map(S.map((s, i) => [s.id, i]));
const twinOf = S.map((s) => index.get(s.twin));

const FORMS = {
  substitute: (r) => r.text.replace(/\{(\d+)\}/g, (_, n) => r.symbols[Number(n)]),
  keep: (r) => r.text,
  drop: (r) => r.text.replace(/\s*\{\d+\}/g, "").replace(/\s+/g, " ").trim(),
};

function records(set, form) {
  const texts = (s) => (set === "free" ? [FORMS[form](s.record), ...s.paraphrases] : [s.record, ...s.eiwa_style].map(FORMS[form]));
  return S.flatMap((s, g) => texts(s).map((text, writer) => ({ g, writer, text })));
}
const queries = S.flatMap((s, g) => [
  { g, lang: "en", text: s.query_en },
  { g, lang: "ja", text: s.query_ja },
  { g, lang: "hard", text: s.query_hard },
]);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
const round = (x, digits = 3) => Number(x.toFixed(digits));

function centered(vectors) {
  const dims = vectors[0].length;
  const mu = new Float64Array(dims);
  for (const v of vectors) for (let i = 0; i < dims; i += 1) mu[i] += v[i] / vectors.length;
  return vectors.map((v) => v.map((x, i) => x - mu[i]));
}

/** rec: [{g, v}], qs: [{g, lang, v}], sim(a, b). cells: centered vectors for the cell8 proxy, or null. */
function evaluate(rec, qs, sim, cells) {
  const out = { nn: 0, apart: 0, twin: 0, margins: [], within: [], twinSims: [], other: [], cell: { within: [], twin: [], other: [] } };
  rec.forEach((a, i) => {
    let best = -Infinity;
    let bestG = -1;
    let minOwn = Infinity;
    let maxOther = -Infinity;
    let maxTwin = -Infinity;
    rec.forEach((b, j) => {
      if (i === j) return;
      const s = sim(a.v, b.v);
      if (s > best) [best, bestG] = [s, b.g];
      if (b.g === a.g) minOwn = Math.min(minOwn, s);
      else maxOther = Math.max(maxOther, s);
      if (b.g === twinOf[a.g]) maxTwin = Math.max(maxTwin, s);
      if (j > i) {
        const kind = b.g === a.g ? "within" : b.g === twinOf[a.g] ? "twin" : "other";
        (kind === "within" ? out.within : kind === "twin" ? out.twinSims : out.other).push(s);
        if (cells) {
          const angle = Math.acos(Math.max(-1, Math.min(1, cosine(cells[i], cells[j]))));
          out.cell[kind].push((1 - angle / Math.PI) ** 8);
        }
      }
    });
    if (bestG === a.g) out.nn += 1;
    if (minOwn > maxOther) out.apart += 1;
    if (minOwn > maxTwin) out.twin += 1;
    out.margins.push(minOwn - maxOther);
  });
  const result = {
    nn: round(out.nn / rec.length),
    apart: round(out.apart / rec.length),
    twin: round(out.twin / rec.length),
    margin: round(median(out.margins)),
    sim: { within: round(mean(out.within)), twin: round(mean(out.twinSims)), other: round(mean(out.other)) },
  };
  if (cells) result.cell8 = { within: round(mean(out.cell.within)), twin: round(mean(out.cell.twin)), other: round(mean(out.cell.other)) };
  for (const lang of ["en", "ja", "hard"]) {
    const hits = qs
      .filter((q) => q.lang === lang)
      .map((q) => {
        const ranked = rec.map((r) => ({ g: r.g, s: sim(q.v, r.v) })).sort((a, b) => b.s - a.s);
        return ranked.findIndex((r) => r.g === q.g) + 1;
      });
    result[lang] = { "r@1": round(mean(hits.map((h) => (h === 1 ? 1 : 0)))), "r@3": round(mean(hits.map((h) => (h <= 3 ? 1 : 0)))), mrr: round(mean(hits.map((h) => 1 / h))) };
  }
  return result;
}

// lex/0, the stand-in used by the tree today.
function lexBaseline(set, form) {
  const rec = records(set, form).map((r) => ({ ...r, v: terms(r.text) }));
  const weight = rarity(rec.map((r) => r.v));
  const qs = queries.map((q) => ({ ...q, v: terms(q.text) }));
  return evaluate(rec, qs, (a, b) => lexCosine(a, b, weight), null);
}

const tokenizer = loadTokenizer();
const session = await loadSession({ intraOpNumThreads: 4 });
const cache = new Map();
async function vectors(prefix, texts) {
  const missing = [...new Set(texts.map((t) => prefix + t))].filter((t) => !cache.has(t));
  const computed = await embedEach(session, tokenizer, missing);
  missing.forEach((t, i) => cache.set(t, computed[i]));
  return texts.map((t) => cache.get(prefix + t));
}

// Prefix schemes: [prefix for records, prefix for queries].
const SCHEMES = {
  similarity: [PREFIXES.similarity, PREFIXES.similarity],
  clustering: [PREFIXES.clustering, PREFIXES.clustering],
  none: [PREFIXES.none, PREFIXES.none],
  retrieval: [PREFIXES.document, PREFIXES.query],
};

const started = performance.now();
const results = { about: "see the comment at the top of closeness.mjs", lex0: {}, model: {} };
for (const set of ["free", "eiwa"]) for (const form of Object.keys(FORMS)) results.lex0[`${set}/${form}`] = lexBaseline(set, form);
for (const [scheme, [recordPrefix, queryPrefix]] of Object.entries(SCHEMES)) {
  for (const [set, form] of [["free", "substitute"], ["free", "keep"], ["free", "drop"], ["eiwa", "substitute"]]) {
    if (form !== "substitute" && scheme !== "similarity") continue;
    const rec = records(set, form);
    const recVectors = await vectors(recordPrefix, rec.map((r) => r.text));
    const queryVectors = await vectors(queryPrefix, queries.map((q) => q.text));
    for (const dims of [768, 512, 256, 128]) {
      if (dims !== 768 && (form !== "substitute" || set !== "free")) continue;
      const rv = recVectors.map((v) => truncate(v, dims));
      const qv = queryVectors.map((v) => truncate(v, dims));
      const key = `${scheme}/${set}/${form}/${dims}`;
      results.model[key] = evaluate(
        rec.map((r, i) => ({ ...r, v: rv[i] })),
        queries.map((q, i) => ({ ...q, v: qv[i] })),
        cosine,
        centered(rv),
      );
      console.error(`${key} ${JSON.stringify(results.model[key])}`);
    }
  }
}
results.seconds = Math.round((performance.now() - started) / 1000);
results.embedded = cache.size;
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/closeness.json", import.meta.url), `${JSON.stringify(results, null, 2)}\n`);

const row = (name, r) =>
  `${name.padEnd(34)} nn ${r.nn.toFixed(2)}  apart ${r.apart.toFixed(2)}  twin ${r.twin.toFixed(2)}  margin ${r.margin.toFixed(3).padStart(6)}  ` +
  `sim ${r.sim.within.toFixed(2)}/${r.sim.twin.toFixed(2)}/${r.sim.other.toFixed(2)}  ` +
  (r.cell8 ? `cell8 ${r.cell8.within.toFixed(2)}/${r.cell8.twin.toFixed(2)}/${r.cell8.other.toFixed(2)}  ` : " ".repeat(24)) +
  `en ${r.en["r@1"].toFixed(2)}/${r.en["r@3"].toFixed(2)}  ja ${r.ja["r@1"].toFixed(2)}/${r.ja["r@3"].toFixed(2)}  hard ${r.hard["r@1"].toFixed(2)}/${r.hard["r@3"].toFixed(2)}`;
for (const [form, r] of Object.entries(results.lex0)) console.log(row(`lex/0/${form}`, r));
for (const [key, r] of Object.entries(results.model)) console.log(row(key, r));
console.log(`${results.embedded} texts embedded in ${results.seconds} s`);
