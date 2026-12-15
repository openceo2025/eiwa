import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cosine, embedEach, loadSession, loadTokenizer, PREFIXES } from "./model.mjs";

/**
 * Where the cosine between a question and a record falls (for the "nothing near" line of recall, M3).
 *
 *   node query-scores.mjs     writes results/query-scores.json and prints a summary
 *
 * The record is the eiwa record of each of the 24 situations with its symbols put back, after
 * "title: none | text: "; the question is the English, Japanese or hard query after
 * "task: search result | query: " (docs/reference-model-candidates.md 9.9). For each query:
 *   own     cosine to the record of its own situation
 *   twin    cosine to the record of the twin situation
 *   other   highest cosine to a record of any other situation that is not the twin
 * Also, as "unrelated", the cosine of questions about things no record is about.
 */

const data = JSON.parse(readFileSync(new URL("./paraphrases.json", import.meta.url), "utf8"));
const S = data.situations;
const index = new Map(S.map((s, i) => [s.id, i]));
const put = (r) => r.text.replace(/\{(\d+)\}/g, (_, n) => r.symbols[Number(n)]);

const UNRELATED = [
  "baking bread at home with a sourdough starter",
  "choosing a name for a new cat",
  "how tall is the tallest mountain in Africa",
  "planning a weekend trip to Kyoto in autumn",
  "家でパンを焼くときの発酵の時間",
  "猫の名前の決め方",
  "writing a birthday card for a colleague",
  "the rules of a card game with vegetables",
];

const tokenizer = loadTokenizer();
const session = await loadSession();
const records = await embedEach(session, tokenizer, S.map((s) => PREFIXES.document + put(s.record)));
const ask = (texts) => embedEach(session, tokenizer, texts.map((t) => PREFIXES.query + t));

const round = (x) => Number(x.toFixed(3));
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return { n: values.length, min: round(sorted[0]), p10: round(at(0.1)), median: round(at(0.5)), p90: round(at(0.9)), max: round(sorted.at(-1)) };
};

const out = {};
for (const lang of ["en", "ja", "hard"]) {
  const vectors = await ask(S.map((s) => s[`query_${lang}`]));
  const own = [];
  const twin = [];
  const other = [];
  vectors.forEach((q, g) => {
    const t = index.get(S[g].twin);
    own.push(cosine(q, records[g]));
    twin.push(cosine(q, records[t]));
    other.push(Math.max(...records.filter((_, j) => j !== g && j !== t).map((r) => cosine(q, r))));
  });
  out[lang] = { own: stats(own), twin: stats(twin), otherBest: stats(other) };
}
const unrelated = (await ask(UNRELATED)).map((q) => Math.max(...records.map((r) => cosine(q, r))));
out.unrelatedBest = stats(unrelated);

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/query-scores.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 1));
