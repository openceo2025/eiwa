import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex, type Json } from "../src/canonical.ts";
import { entryHash, GENESIS, Store, StoreError, type LogEntry } from "../src/store.ts";
import { NOW, tempDir } from "./helpers.ts";

function record(value: Record<string, string | number | string[] | { sha256: string }[]>): { id: string; body: string } {
  const body = canonicalize(value);
  return { id: `m:${sha256Hex(body)}`, body };
}

function fill(store: Store, count: number): { id: string; body: string }[] {
  const out = [];
  for (let n = 0; n < count; n += 1) {
    const item = record({ n });
    store.append(item.id, item.body, new Map(), NOW);
    out.push(item);
  }
  return out;
}

function logLines(dir: string): string[] {
  return readFileSync(join(dir, "log.jsonl"), "utf8").split("\n").filter((line) => line !== "");
}

test("an empty tree verifies and its head is the genesis hash", () => {
  const report = new Store(tempDir()).verify();
  assert.equal(report.ok, true);
  assert.equal(report.entries, 0);
  assert.equal(report.head, GENESIS);
});

test("each line carries the hash of the one before", () => {
  const dir = tempDir();
  const store = new Store(dir);
  fill(store, 3);
  const entries = logLines(dir).map((line) => JSON.parse(line) as { seq: number; prev: string; hash: string });
  assert.deepEqual(entries.map((entry) => entry.seq), [1, 2, 3]);
  assert.equal(entries[0]?.prev, GENESIS);
  assert.equal(entries[1]?.prev, entries[0]?.hash);
  assert.equal(entries[2]?.prev, entries[1]?.hash);

  const report = store.verify();
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.entries, 3);
  assert.equal(report.memories, 3);
  assert.equal(report.head, entries[2]?.hash);
  assert.equal(store.head(), entries[2]?.hash);
});

test("the stored body is the canonical text, so any SHA-256 tool reproduces the id", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const [item] = fill(store, 1);
  assert.ok(item);
  const file = readFileSync(join(dir, "memories", `${item.id.slice(2)}.json`));
  assert.equal(`m:${sha256Hex(file)}`, item.id);
});

test("the same body twice is one record", () => {
  const store = new Store(tempDir());
  const item = record({ n: 1 });
  const first = store.append(item.id, item.body, new Map(), NOW);
  const second = store.append(item.id, item.body, new Map(), NOW);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.entry.seq, 1);
  assert.equal(store.count(), 1);
});

test("an id that does not match the body is refused", () => {
  const store = new Store(tempDir());
  assert.throws(() => store.append(`m:${"0".repeat(64)}`, "{}", new Map(), NOW), StoreError);
});

test("a changed body is noticed", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const [item] = fill(store, 2);
  assert.ok(item);
  writeFileSync(join(dir, "memories", `${item.id.slice(2)}.json`), '{"n":7}');
  const report = store.verify();
  assert.equal(report.ok, false);
  assert.match(report.problems.join("\n"), /body does not match its id/);
  assert.throws(() => new Store(dir).body(item.id), StoreError);
});

test("a changed line breaks the chain from there on", () => {
  const dir = tempDir();
  const store = new Store(dir);
  fill(store, 3);
  const lines = logLines(dir);
  writeFileSync(join(dir, "log.jsonl"), `${[lines[0], (lines[1] ?? "").replace("2026-12-07", "2026-12-06"), lines[2]].join("\n")}\n`);
  const report = store.verify();
  assert.equal(report.ok, false);
  assert.match(report.problems.join("\n"), /line 2: hash does not match its content/);
});

test("a removed line is noticed", () => {
  const dir = tempDir();
  const store = new Store(dir);
  fill(store, 3);
  const lines = logLines(dir);
  writeFileSync(join(dir, "log.jsonl"), `${[lines[0], lines[2]].join("\n")}\n`);
  const problems = store.verify().problems.join("\n");
  assert.match(problems, /line 2: seq is 3, expected 2/);
  assert.match(problems, /line 2: prev does not match/);
  assert.match(problems, /not in the record book/);
});

test("a rewritten history with recomputed hashes still changes the head", () => {
  const dir = tempDir();
  const store = new Store(dir);
  fill(store, 2);
  const head = store.head();
  const other = tempDir();
  const rewritten = new Store(other);
  const changed = record({ n: 0, forged: "yes" });
  rewritten.append(changed.id, changed.body, new Map(), NOW);
  const kept = record({ n: 1 });
  rewritten.append(kept.id, kept.body, new Map(), NOW);
  assert.equal(rewritten.verify().ok, true);
  assert.notEqual(rewritten.head(), head);
});

test("evidence bodies are kept by hash and checked", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const bytes = Buffer.from("exit code 1\n");
  const sha256 = sha256Hex(bytes);
  const item = record({ evidence: [{ sha256 }, { sha256: "f".repeat(64) }] });
  store.append(item.id, item.body, new Map([[sha256, bytes]]), NOW);
  assert.deepEqual(store.blob(sha256), bytes);
  assert.equal(store.hasBlob("f".repeat(64)), false);
  assert.deepEqual(store.verify().evidence, { held: 1, hashOnly: 1 });

  writeFileSync(join(dir, "blobs", sha256), "exit code 0\n");
  assert.match(store.verify().problems.join("\n"), /content does not match its name/);
});

test("a takedown removes the body and its evidence and keeps the chain whole", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const shared = Buffer.from("shared output\n");
  const own = Buffer.from("own output\n");
  const first = record({ n: 1, evidence: [{ sha256: sha256Hex(shared) }, { sha256: sha256Hex(own) }] });
  const second = record({ n: 2, evidence: [{ sha256: sha256Hex(shared) }] });
  store.append(first.id, first.body, new Map([[sha256Hex(shared), shared], [sha256Hex(own), own]]), NOW);
  store.append(second.id, second.body, new Map([[sha256Hex(shared), shared]]), NOW);

  const entry = store.takedown(first.id, NOW, "contained a private path");
  assert.equal(entry.kind, "takedown");
  assert.equal(entry.seq, 3);
  assert.equal(store.has(first.id), false);
  assert.equal(store.isTakenDown(first.id), true);
  assert.equal(store.body(first.id), null);
  assert.equal(existsSync(join(dir, "memories", `${first.id.slice(2)}.json`)), false);
  assert.equal(store.hasBlob(sha256Hex(own)), false);
  assert.equal(store.hasBlob(sha256Hex(shared)), true);
  assert.deepEqual(store.liveIds(), [second.id]);

  const report = store.verify();
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.takenDown, 1);
  assert.throws(() => store.append(first.id, first.body, new Map(), NOW), /taken down/);
  assert.equal(store.takedown(first.id, NOW, "asked again").seq, 3);
});

test("a write that never finished is dropped by the next one", () => {
  const dir = tempDir();
  fill(new Store(dir), 2);
  appendFileSync(join(dir, "log.jsonl"), '{"seq":3,"kind":"memory","mem');
  assert.match(new Store(dir).verify().problems.join("\n"), /unfinished line/);

  const store = new Store(dir);
  const item = record({ n: 99 });
  assert.equal(store.append(item.id, item.body, new Map(), NOW).entry.seq, 3);
  const report = store.verify();
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.entries, 3);
});

test("two handles on one tree see each other's lines", () => {
  const dir = tempDir();
  const one = new Store(dir);
  const two = new Store(dir);
  const a = record({ who: "one", n: 1 });
  const b = record({ who: "two", n: 1 });
  const c = record({ who: "one", n: 2 });
  assert.equal(one.append(a.id, a.body, new Map(), NOW).entry.seq, 1);
  assert.equal(two.append(b.id, b.body, new Map(), NOW).entry.seq, 2);
  assert.equal(one.append(c.id, c.body, new Map(), NOW).entry.seq, 3);
  assert.equal(two.append(a.id, a.body, new Map(), NOW).duplicate, true);
  two.refresh();
  assert.deepEqual(two.liveIds(), [a.id, b.id, c.id]);
  assert.equal(one.verify().ok, true);
});

test("ids can be given by their first hex characters", () => {
  const store = new Store(tempDir());
  const [item] = fill(store, 1);
  assert.ok(item);
  assert.deepEqual(store.resolveId(item.id), { id: item.id });
  assert.deepEqual(store.resolveId(item.id.slice(0, 10)), { id: item.id });
  assert.deepEqual(store.resolveId(item.id.slice(2, 14).toUpperCase()), { id: item.id });
  assert.ok("error" in store.resolveId("m:abc"));
  assert.ok("error" in store.resolveId(`m:${"0".repeat(12)}`));
});

test("recalls are counted without keeping what was asked", () => {
  const dir = tempDir();
  const store = new Store(dir);
  store.noteRecall(3, NOW);
  store.noteRecall(0, NOW);
  assert.deepEqual(store.recallCounts(), { recalls: 2, empty: 1 });
  assert.equal(readFileSync(join(dir, "recalls.jsonl"), "utf8"), '{"at":"2026-12-07T09","returned":3}\n{"at":"2026-12-07T09","returned":0}\n');
});

test("several processes can write to one record book at once", async () => {
  const dir = tempDir();
  const script = fileURLToPath(new URL("./fixtures/append-many.ts", import.meta.url));
  const writers = ["a", "b", "c", "d"].map(
    (label) =>
      new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [script, dir, label, "12"], { stdio: ["ignore", "ignore", "inherit"] });
        child.on("error", reject);
        child.on("exit", resolve);
      }),
  );
  assert.deepEqual(await Promise.all(writers), [0, 0, 0, 0]);
  const report = new Store(dir).verify();
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.entries, 48);
  assert.equal(report.memories, 48);
});

/** Writes a record book with correct hashes, so that only the rules about the lines are tested. */
function writeChain(dir: string, lines: Record<string, unknown>[]): void {
  let prev = GENESIS;
  const out = lines.map((line, i) => {
    const base = { seq: i + 1, received_at: "2026-12-07T09:30:00Z", ...line, prev };
    const hash = entryHash(base as unknown as Omit<LogEntry, "hash">);
    prev = hash;
    return canonicalize({ ...base, hash } as Json);
  });
  writeFileSync(join(dir, "log.jsonl"), `${out.join("\n")}\n`);
}

test("a recheck line carries what a run of a check found", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const item = record({ n: 1 });
  store.append(item.id, item.body, new Map(), NOW, [{ check: 0, outcome: "pass", status: 200 }]);
  store.appendRechecks(item.id, [{ check: 0, outcome: "fail", status: 200, failed: ["contains[0]"] }], NOW);
  assert.deepEqual(
    logLines(dir).map((line) => JSON.parse(line).kind),
    ["memory", "recheck", "recheck"],
  );
  assert.deepEqual(
    store.rechecksOf(item.id).map((entry) => entry.result?.outcome),
    ["pass", "fail"],
  );
  const again = new Store(dir);
  again.refresh();
  assert.equal(again.rechecksOf(item.id).length, 2);
  // A duplicate body adds no lines, and so no second baseline.
  assert.equal(store.append(item.id, item.body, new Map(), NOW, [{ check: 0, outcome: "pass" }]).duplicate, true);
  assert.equal(store.count(), 3);
  const report = store.verify();
  assert.equal(report.ok, true, report.problems.join("; "));

  assert.throws(() => store.appendRechecks(`m:${"1".repeat(64)}`, [{ check: 0, outcome: "pass" }], NOW), /no such record/);
  store.takedown(item.id, NOW, "no longer true");
  assert.throws(() => store.appendRechecks(item.id, [{ check: 0, outcome: "pass" }], NOW), /taken down/);
  assert.equal(store.verify().ok, true);
});

test("verify knows which lines carry a result", () => {
  const dir = tempDir();
  new Store(dir);
  const item = record({ n: 1 });
  writeChain(dir, [
    { kind: "memory", memory: item.id, result: { check: 0, outcome: "pass" } },
    { kind: "recheck", memory: item.id },
    { kind: "takedown", memory: item.id },
    { kind: "recheck", memory: item.id, result: { check: 0, outcome: "pass" } },
  ]);
  assert.deepEqual(new Store(dir).verify().problems, [
    "line 1: only a recheck line carries a result",
    "line 2: a recheck line needs a result",
    "line 4: a check was run after the record was taken down",
  ]);
  writeChain(dir, [{ kind: "recheck", memory: item.id, result: "pass" }]);
  assert.deepEqual(new Store(dir).verify().problems, ["line 1: not a record book entry"]);
});
