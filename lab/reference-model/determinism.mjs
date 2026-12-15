import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cosine, embed, embedEach, loadSession, loadTokenizer } from "./model.mjs";
import { TEXTS } from "./texts.mjs";

/**
 * Determinism of the candidate reference model (docs/reference-model-candidates.md 7.4).
 *
 *   node determinism.mjs          all checks; writes results/determinism.json
 *
 * Each setting runs in its own process. The vectors are compared bit for bit with the baseline
 * (1 thread, full graph optimization, one text at a time), and by their largest difference.
 */

const hash = (vector) => createHash("sha256").update(Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)).digest("hex");

async function child(setting) {
  const tokenizer = loadTokenizer();
  const session = await loadSession({ intraOpNumThreads: setting.threads, graphOptimizationLevel: setting.opt });
  let vectors;
  if (setting.batch === 1) vectors = await embedEach(session, tokenizer, TEXTS);
  else {
    vectors = [];
    for (let i = 0; i < TEXTS.length; i += setting.batch) vectors.push(...(await embed(session, tokenizer, TEXTS.slice(i, i + setting.batch))));
  }
  const repeats = new Set();
  for (let i = 0; i < (setting.repeat ?? 0); i += 1) repeats.add(hash((await embed(session, tokenizer, [TEXTS[setting.repeatText ?? 0]]))[0]));
  const bytes = Buffer.concat(vectors.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength)));
  process.stdout.write(JSON.stringify({ setting, hashes: vectors.map(hash), vectors: bytes.toString("base64"), repeats: [...repeats] }));
  await session.release();
}

function run(setting) {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", JSON.stringify(setting)], {
    encoding: "utf8",
    maxBuffer: 64 * 2 ** 20,
  });
  if (result.status !== 0) throw new Error(`child failed: ${JSON.stringify(setting)}\n${result.stderr}`);
  const out = JSON.parse(result.stdout);
  const raw = Buffer.from(out.vectors, "base64");
  const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  out.vectors = TEXTS.map((_, i) => all.slice(i * 768, (i + 1) * 768));
  return out;
}

function compare(base, other) {
  let identical = 0;
  let maxAbs = 0;
  let minCos = 1;
  other.vectors.forEach((v, i) => {
    if (other.hashes[i] === base.hashes[i]) identical += 1;
    for (let j = 0; j < v.length; j += 1) maxAbs = Math.max(maxAbs, Math.abs(v[j] - base.vectors[i][j]));
    minCos = Math.min(minCos, cosine(v, base.vectors[i]));
  });
  return { identical: `${identical}/${TEXTS.length}`, maxAbsDiff: maxAbs, oneMinusMinCos: 1 - minCos };
}

if (process.argv[2] === "--child") {
  await child(JSON.parse(process.argv[3]));
} else {
  const base = { threads: 1, opt: "all", batch: 1 };
  const settings = [
    { name: "baseline, second process", ...base },
    { name: "baseline, third process", ...base },
    { name: "2 threads", ...base, threads: 2 },
    { name: "4 threads", ...base, threads: 4 },
    { name: "8 threads", ...base, threads: 8 },
    { name: "16 threads", ...base, threads: 16 },
    { name: "graph optimization: disabled", ...base, opt: "disabled" },
    { name: "graph optimization: basic", ...base, opt: "basic" },
    { name: "graph optimization: extended", ...base, opt: "extended" },
    { name: "batches of 8, padded", ...base, batch: 8 },
    { name: "batches of 8, padded, 4 threads", ...base, batch: 8, threads: 4 },
  ];
  const started = performance.now();
  const reference = run({ ...base, repeat: 1000, repeatText: 0 });
  const longRepeat = run({ ...base, repeat: 200, repeatText: TEXTS.length - 1 });
  const results = {
    texts: TEXTS.length,
    baseline: base,
    sameProcessRepeats: {
      shortText: { runs: 1000, distinctOutputs: reference.repeats.length, matchesFirstRun: reference.repeats[0] === reference.hashes[0] },
      longText: { runs: 200, distinctOutputs: longRepeat.repeats.length, matchesFirstRun: longRepeat.repeats[0] === longRepeat.hashes.at(-1) },
    },
    settings: [],
  };
  for (const { name, ...setting } of settings) {
    const out = run(setting);
    results.settings.push({ name, ...compare(reference, out) });
    console.error(`${name}: ${JSON.stringify(results.settings.at(-1))}`);
  }
  // How large the differences are next to the distance between two wordings of one situation.
  const para = cosine(reference.vectors[0], run({ ...base }).vectors[0]);
  results.seconds = Math.round((performance.now() - started) / 1000);
  results.baselineHashes = reference.hashes;
  results.note = `self-check: cos of the baseline with itself in another process = ${para}`;
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(new URL("./results/determinism.json", import.meta.url), `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify({ ...results, baselineHashes: undefined }, null, 2));
}
