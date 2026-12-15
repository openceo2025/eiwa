import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chatgptDraft, tempDir } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function eiwa(dir: string, ...args: string[]): { code: number | null; stdout: string; stderr: string } {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, EIWA_DATA_DIR: dir, EIWA_OPERATOR: "op:cli-test", EIWA_MEANING: "off" },
    encoding: "utf8",
  });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

test("the command line records a draft whose evidence is in files, and reads it back", { timeout: 60_000 }, () => {
  const dir = tempDir();
  const work = tempDir();
  writeFileSync(join(work, "empty.txt"), "title: ChatGPT\nbody: (empty)\n");
  writeFileSync(join(work, "full.txt"), "title: ChatGPT\nbody: 5 messages\n");
  const draft = chatgptDraft();
  draft.evidence = [
    { kind: "output", file: "empty.txt" },
    { kind: "output", file: "full.txt" },
  ];
  writeFileSync(join(work, "draft.json"), JSON.stringify(draft, null, 2));

  const remembered = eiwa(dir, "remember", join(work, "draft.json"));
  assert.equal(remembered.code, 0, remembered.stderr);
  const id = /^remembered (m:[0-9a-f]{64})\nrecord book seq 1\nevidence: \[0\] E2 {2}\[1\] E2\n$/.exec(remembered.stdout)?.[1];
  assert.ok(id, remembered.stdout);

  // The same evidence given as text inside the draft gives the same record.
  const inline = join(work, "inline.json");
  writeFileSync(inline, JSON.stringify(chatgptDraft()));
  assert.match(eiwa(dir, "remember", inline).stdout, new RegExp(`^already in the tree ${id}`));

  const opened = eiwa(dir, "open", id.slice(0, 12));
  assert.equal(opened.code, 0);
  assert.match(opened.stdout, /\n {2}-> \(ran, E2\) the page title was present but the body text was empty\n/);

  const recalled = eiwa(dir, "recall", "reading a shared ChatGPT conversation page", "--symbol", "https://chatgpt.com/share/abc", "--limit", "3");
  assert.equal(recalled.code, 0);
  assert.match(recalled.stdout, new RegExp(`^\\[eiwa records: .*\\]\\nm:${id.slice(2, 14)} `));

  assert.match(eiwa(dir, "list").stdout, /surprise 1 {2}situation: reading the conversation text/);
  const rechecked = eiwa(dir, "recheck");
  assert.equal(rechecked.code, 0, rechecked.stderr);
  assert.equal(rechecked.stdout, "no record in this tree has checks.\n");
  assert.equal(eiwa(dir, "recheck", id.slice(0, 12)).stdout, `${id.slice(0, 14)} has no checks.\n`);
  assert.match(eiwa(dir, "stats").stdout, /^records 1 \(of which witness reports 0\)\n[\s\S]*recalls 1; with nothing near 0/);

  const verified = eiwa(dir, "verify", id.slice(0, 12));
  assert.equal(verified.code, 0);
  assert.match(verified.stdout, /^record book: consistent\n/);

  const refused = join(work, "refused.json");
  writeFileSync(refused, JSON.stringify({ ...chatgptDraft(), situation: ["open the page and wait"] }));
  const rejected = eiwa(dir, "remember", refused);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /^not accepted\n- situation\[0\]: "open" opens a clause the way a command does/);

  assert.equal(eiwa(dir, "remember", join(work, "missing.json")).code, 1);
  assert.equal(eiwa(dir, "unknown").code, 1);
  assert.match(eiwa(dir, "help").stdout, /^eiwa: a shared memory tree for AI agents[\s\S]*eiwa recheck \[<id>\]/);
});
