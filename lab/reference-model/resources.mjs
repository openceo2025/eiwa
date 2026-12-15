import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { embed, loadSession, loadTokenizer, percentile, PREFIXES } from "./model.mjs";
import { TEXTS } from "./texts.mjs";

/**
 * Memory and speed of the candidate reference model (docs/reference-model-candidates.md 7.6, 7.7).
 *
 *   node resources.mjs     one process per thread count; writes results/resources.json
 *
 * Measured on the development PC, not on the VPS. Times are for one text at a time.
 */

const mb = (bytes) => Math.round(bytes / 2 ** 20);

async function child(threads) {
  const t0 = performance.now();
  const tokenizer = loadTokenizer();
  const tokenizerMs = performance.now() - t0;
  const rssTokenizer = process.memoryUsage().rss;
  const t1 = performance.now();
  const session = await loadSession({ intraOpNumThreads: threads });
  const sessionMs = performance.now() - t1;
  const rssLoaded = process.memoryUsage().rss;
  const short = TEXTS[0];
  const long = TEXTS.at(-1);
  const latency = {};
  for (const [name, text] of [["short", short], ["long", long]]) {
    for (let i = 0; i < 5; i += 1) await embed(session, tokenizer, [text]);
    const times = [];
    for (let i = 0; i < 60; i += 1) {
      const s = performance.now();
      await embed(session, tokenizer, [text]);
      times.push(performance.now() - s);
    }
    latency[name] = { tokens: tokenizer.encode(text).ids.length, p50: +percentile(times, 50).toFixed(1), p95: +percentile(times, 95).toFixed(1) };
  }
  const t2 = performance.now();
  for (let i = 0; i < 200; i += 1) tokenizer.encode(long);
  const tokenizeMs = (performance.now() - t2) / 200;
  process.stdout.write(
    JSON.stringify({
      threads,
      loadMs: { tokenizer: Math.round(tokenizerMs), session: Math.round(sessionMs) },
      rssMB: { afterTokenizer: mb(rssTokenizer), afterSession: mb(rssLoaded), max: Math.round(process.resourceUsage().maxRSS / 1024) },
      latencyMs: latency,
      tokenizeLongMs: +tokenizeMs.toFixed(2),
    }),
  );
  await session.release();
}

if (process.argv[2] === "--child") {
  await child(Number(process.argv[3]));
} else {
  const results = [];
  for (const threads of [1, 2, 4, 8]) {
    const out = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", String(threads)], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(out.stderr);
    results.push(JSON.parse(out.stdout));
    console.error(out.stdout);
  }
  const prefixTokens = loadTokenizer().encode(PREFIXES.similarity).ids.length - 2;
  const report = { machine: "development PC (Windows 11, 24 logical CPUs)", prefixTokens, results };
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(new URL("./results/resources.json", import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
}
