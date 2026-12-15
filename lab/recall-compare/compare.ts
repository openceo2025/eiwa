import { cpSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { meaningFromEnv, indexVersion } from "../../src/meaning.ts";
import { defaultDataDir } from "../../src/store.ts";
import { Tree, type RecallChoice } from "../../src/tree.ts";

/**
 * Recall by meaning against recall by words (lex/0) on the records of a tree (M3; SPEC.md 6.2).
 *
 *   node lab/recall-compare/compare.ts [<queries.json>]
 *
 * Works on a copy of the tree (EIWA_DATA_DIR or eiwa/data), so the tree's own recall counts do
 * not move. Needs the reference model (it is started if it is not running).
 *   r@1, r@3   a right record is first, or among the first three
 *   miss       nothing was returned for a question that has a right record
 *   unrelated  share of questions about things no record is about that still returned something
 */

const file = process.argv[2] ?? new URL("./queries.json", import.meta.url);
const data = JSON.parse(readFileSync(file, "utf8")) as {
  questions: ({ right: string[] } & Record<"en" | "ja" | "hard", string>)[];
  unrelated: string[];
};
using workspace = mkdtempDisposableSync(join(tmpdir(), "eiwa-compare-"));
const copy = workspace.path;
// Keep node.key, held drafts, usage logs and caches out of the benchmark.
for (const name of ["log.jsonl", "node.json", "memories", "chains", "blobs"]) {
  cpSync(join(defaultDataDir(), name), join(copy, name), { recursive: true });
}
const meaning = meaningFromEnv();
if (meaning === undefined) throw new Error("EIWA_MEANING is off");
const model = await meaning();
if ("reason" in model) throw new Error(model.reason);
const tree = new Tree({ dir: copy, meaning: async () => model });
const records = tree.records().length;
for (const prefix of new Set(data.questions.flatMap((q) => q.right))) {
  if (tree.records().filter(({ id }) => id.slice(2, 10) === prefix).length !== 1) {
    throw new Error(`Missing or ambiguous reference: ${prefix}`);
  }
}
const indexed = await tree.index();
if (!indexed.ok) throw new Error(JSON.stringify(indexed.issues));
console.log(indexed.text);

const round = (x: number) => Number(x.toFixed(2));
const out: Record<string, unknown> = { records, index: indexVersion(await model.version()), questions: data.questions.length, unrelated: data.unrelated.length };
for (const method of ["lex/0", "meaning"] as RecallChoice[]) {
  const row: Record<string, unknown> = {};
  for (const lang of ["en", "ja", "hard"] as const) {
    let r1 = 0;
    let r3 = 0;
    let miss = 0;
    for (const q of data.questions) {
      const result = await tree.recall({ situation: q[lang], limit: 3 }, method);
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      const ids = result.hits.map((hit) => hit.id.slice(2, 10));
      if (ids.length === 0) miss += 1;
      if (q.right.includes(ids[0] ?? "")) r1 += 1;
      if (ids.some((id) => q.right.includes(id))) r3 += 1;
    }
    const n = data.questions.length;
    row[lang] = { "r@1": round(r1 / n), "r@3": round(r3 / n), miss: round(miss / n) };
  }
  let returned = 0;
  for (const text of data.unrelated) {
    const result = await tree.recall({ situation: text, limit: 3 }, method);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    if (result.hits.length > 0) returned += 1;
  }
  row.unrelated = round(returned / data.unrelated.length);
  out[method] = row;
}
writeFileSync(new URL("./results/compare.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
