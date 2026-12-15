import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  findEmbedder,
  indexVersion,
  questionInput,
  recordInput,
  situationText,
  startEmbedder,
  type Embedder,
  type MeaningSource,
} from "../src/meaning.ts";
import { MEANING_NEAR } from "../src/recall.ts";
import { Tree, type RememberResult } from "../src/tree.ts";
import { asMemory, chatgptDraft, NOW, sshDraft, tempDir } from "./helpers.ts";

const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fake-embedder.mjs", import.meta.url));

function stored(result: RememberResult): Extract<RememberResult, { status: "stored" }> {
  assert.equal(result.status, "stored", JSON.stringify(result));
  return result as Extract<RememberResult, { status: "stored" }>;
}

/**
 * A stand-in for the reference model: each text is a point on one of a few topics, found by words
 * of either language, so that a Japanese question with no word of the record still lands near it.
 */
class TopicEmbedder implements Embedder {
  calls: string[] = [];
  private readonly name: string;
  private readonly fail: (text: string) => boolean;

  constructor(name = "topics/1", fail: (text: string) => boolean = () => false) {
    this.name = name;
    this.fail = fail;
  }

  async version() {
    return { model: this.name };
  }

  async embed(text: string): Promise<Float32Array> {
    this.calls.push(text);
    if (this.fail(text)) throw new Error("cannot embed this text");
    const topics = [/chatgpt|shared-conversation|会話/i, /ssh|remote linux|リモート/i, /bread|パン/i];
    const vector = new Float32Array(topics.length + 1).fill(0.05);
    topics.forEach((pattern, i) => {
      if (pattern.test(text)) vector[i] = 1;
    });
    vector[topics.length] = 0.6; // what every text about tools shares
    return vector;
  }
}

const source = (embedder: Embedder): MeaningSource => async () => embedder;

function meaningTree(embedder: Embedder | MeaningSource, dir = tempDir(), budget?: number): Tree {
  const meaning = typeof embedder === "function" ? embedder : source(embedder);
  return new Tree({ dir, operator: "op:test", now: () => NOW, meaning, ...(budget === undefined ? {} : { indexBudgetMs: budget }) });
}

test("the model reads the situation with its symbols put back, after the prefixes of 9.9", () => {
  const memory = asMemory({ ...chatgptDraft(), v: "eiwa/0", lang: "en", writer: { model: "m", harness: "h", operator: "op:x" } });
  assert.equal(situationText(memory), "reading the conversation text of a ChatGPT shared-conversation page https://chatgpt.com/share/");
  assert.equal(recordInput(memory), `title: none | text: ${situationText(memory)}`);
  assert.equal(questionInput("  reading   a page "), "task: search result | query: reading a page");
  assert.match(indexVersion({ model: "a" }), /^eg2-[0-9a-f]{16}$/);
  assert.notEqual(indexVersion({ model: "a" }), indexVersion({ model: "b" }));
});

test("recall by meaning finds a record that shares no word with the question", async () => {
  const embedder = new TopicEmbedder();
  const tree = meaningTree(embedder);
  const chatgpt = stored(await tree.remember(chatgptDraft()));
  const ssh = stored(await tree.remember(sshDraft()));

  const asked = { situation: "共有された会話のページの本文を読む" };
  const byWords = await tree.recall(asked, "lex/0");
  assert.ok(byWords.ok && byWords.method === "lex/0");
  assert.equal(byWords.hits.length, 0);

  const byMeaning = await tree.recall(asked);
  assert.ok(byMeaning.ok);
  assert.equal(byMeaning.method, "meaning");
  assert.deepEqual(byMeaning.hits.map((hit) => hit.id), [chatgpt.id]);
  assert.ok((byMeaning.hits[0]?.similarity ?? 0) >= MEANING_NEAR);
  assert.doesNotMatch(byMeaning.text, /lex\/0/);

  // Exact keys still count: an error message finds its record even from a question about something else.
  const byKey = await tree.recall({ situation: "パンを焼く", symbols: ["syntax error near unexpected token `('"] });
  assert.ok(byKey.ok);
  assert.deepEqual(byKey.hits.map((hit) => hit.id), [ssh.id]);

  const nothing = await tree.recall({ situation: "パンを焼く" });
  assert.ok(nothing.ok);
  assert.equal(nothing.text, "[eiwa] no record near this situation.");

  const counts = readFileSync(join(tree.store.dir, "recalls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).method);
  assert.deepEqual(counts, ["lex/0", "meaning", "meaning", "meaning"]);
  assert.match(tree.stats(), /recalls 4; with nothing near 2\n {2}by lex\/0: 1; with nothing near 1\n {2}by meaning: 3; with nothing near 1\n/);
});

test("the vectors are an index outside the record book, kept per model version and computed once", async () => {
  const dir = tempDir();
  const first = new TopicEmbedder("topics/1");
  const tree = meaningTree(first, dir);
  const { id } = stored(await tree.remember(chatgptDraft()));
  stored(await tree.remember(sshDraft()));

  assert.ok((await tree.recall({ situation: "reading a shared ChatGPT page" })).ok);
  assert.equal(first.calls.length, 3); // two records and the question
  assert.ok((await tree.recall({ situation: "running commands over ssh" })).ok);
  assert.equal(first.calls.length, 4); // the question only

  const version = indexVersion({ model: "topics/1" });
  const files = readdirSync(join(dir, "index", version)).sort();
  assert.equal(files.length, 3); // two records and version.json
  assert.ok(files.includes(`${id.slice(2)}.json`));
  assert.match(readFileSync(join(dir, "index", version, "version.json"), "utf8"), /"name": "eiwa-situation\/0p"/);
  // Nothing about vectors in the record book.
  assert.doesNotMatch(readFileSync(join(dir, "log.jsonl"), "utf8"), /index|vector|eg2/);
  const verified = tree.verify();
  assert.ok(verified.ok && /^record book: consistent/.test(verified.text));

  // Another model version is a new index, computed again; the old one stays as it was.
  const second = new TopicEmbedder("topics/2");
  const again = meaningTree(second, dir);
  assert.ok((await again.recall({ situation: "reading a shared ChatGPT page" })).ok);
  assert.equal(second.calls.length, 3);
  assert.equal(readdirSync(join(dir, "index")).length, 2);
});

test("without the model, recall goes by words and says why; asked for meaning only, it refuses", async () => {
  const tree = meaningTree(async () => ({ reason: "the reference model did not load within 30 s" }));
  const { id } = stored(await tree.remember(chatgptDraft()));
  const recalled = await tree.recall({ situation: "reading the text of a shared ChatGPT conversation page" });
  assert.ok(recalled.ok);
  assert.equal(recalled.method, "lex/0");
  assert.deepEqual(recalled.hits.map((hit) => hit.id), [id]);
  assert.match(recalled.text, /\n\[eiwa\] matched by words \(lex\/0\), not by meaning: the reference model did not load within 30 s$/);

  const strict = await tree.recall({ situation: "reading a page" }, "meaning");
  assert.equal(strict.ok, false);

  const thrown = meaningTree(async () => {
    throw new Error("connection refused");
  });
  stored(await thrown.remember(chatgptDraft()));
  const fallback = await thrown.recall({ situation: "reading the text of a shared ChatGPT conversation page" });
  assert.ok(fallback.ok && fallback.method === "lex/0" && /connection refused/.test(fallback.text));
});

test("a record the model cannot read stays out of the meaning, and the rest are still found", async () => {
  const embedder = new TopicEmbedder("topics/1", (text) => text.includes("ssh"));
  const tree = meaningTree(embedder);
  const chatgpt = stored(await tree.remember(chatgptDraft()));
  stored(await tree.remember(sshDraft()));
  const recalled = await tree.recall({ situation: "共有された会話のページ" });
  assert.ok(recalled.ok && recalled.method === "meaning");
  assert.deepEqual(recalled.hits.map((hit) => hit.id), [chatgpt.id]);
});

test("past the time budget, recall goes by words and the index fills on later calls", async () => {
  const dir = tempDir();
  const embedder = new TopicEmbedder();
  const slow = meaningTree(embedder, dir, -1);
  stored(await slow.remember(chatgptDraft()));
  const first = await slow.recall({ situation: "reading the text of a shared ChatGPT conversation page" });
  assert.ok(first.ok && first.method === "lex/0" && /not in the meaning index yet/.test(first.text));
  assert.equal(embedder.calls.length, 0);

  const filled = await meaningTree(embedder, dir).index();
  assert.ok(filled.ok && /1 records, 1 computed now/.test(filled.text));
  const later = await meaningTree(embedder, dir, -1).recall({ situation: "共有された会話のページ" });
  assert.ok(later.ok && later.method === "meaning" && later.hits.length === 1);
});

test("a caller timing out does not let the next caller start another loader", async () => {
  const runDir = tempDir();
  const options = { runDir, server: FAKE_SERVER };
  assert.ok("reason" in await startEmbedder({ ...options, waitMs: 0 }));
  assert.ok(existsSync(join(runDir, "embedder.starting")));
  const ready = await startEmbedder(options);
  assert.ok(!("reason" in ready));
  await ready.stop();
});

test("the resident process is started once for several callers, answers with its token, and stops when asked", async () => {
  const runDir = tempDir();
  const [a, b] = await Promise.all([
    startEmbedder({ runDir, server: FAKE_SERVER, waitMs: 20_000 }),
    startEmbedder({ runDir, server: FAKE_SERVER, waitMs: 20_000 }),
  ]);
  assert.ok(!("reason" in a) && !("reason" in b), JSON.stringify([a, b]));
  if ("reason" in a || "reason" in b) return;
  assert.equal(a.pid, b.pid);
  assert.deepEqual(await a.version(), { model: "fake", revision: "1" });
  assert.deepEqual([...(await a.embed("abba"))], [2, 2, 0, 0, 0, 0, 0, 0]);
  assert.equal(existsSync(join(runDir, "embedder.starting")), false);

  const found = await findEmbedder(runDir);
  assert.equal(found?.pid, a.pid);
  await a.stop();
  for (let i = 0; i < 40 && existsSync(join(runDir, "embedder.json")); i += 1) await new Promise((done) => setTimeout(done, 50));
  assert.equal(await findEmbedder(runDir), null);

  const missing = await startEmbedder({ runDir, server: join(runDir, "no-such-server.mjs"), waitMs: 1_000 });
  assert.ok("reason" in missing);
});
