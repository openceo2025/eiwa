import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findEmbedder } from "../src/meaning.ts";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FRAME, FRAME_MANY } from "../src/render.ts";
import { chatgptDraft, tempDir } from "./helpers.ts";

const SERVER = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));

interface Message {
  jsonrpc: string;
  id?: string | number | null;
  result?: any;
  error?: { code: number; message: string };
}

/** Starts the server as an MCP client would: a child process spoken to over its standard streams. */
function connect(dir: string, runDir?: string) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, EIWA_DATA_DIR: dir, EIWA_OPERATOR: "op:mcp-test",
      EIWA_MEANING: runDir ? "on" : "off", EIWA_RUN_DIR: runDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const received: Message[] = [];
  const waiting: ((message: Message) => void)[] = [];
  const stray: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      stray.push(line);
      return;
    }
    const resolve = waiting.shift();
    if (resolve) resolve(message);
    else received.push(message);
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const nextMessage = (): Promise<Message> => {
    const ready = received.shift();
    return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
  };
  const write = (message: unknown): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  let nextId = 1;
  const request = async (method: string, params?: unknown): Promise<Message> => {
    const id = nextId++;
    write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    const message = await nextMessage();
    assert.equal(message.id, id);
    return message;
  };
  return {
    request,
    nextMessage,
    raw(line: string): void {
      child.stdin.write(`${line}\n`);
    },
    notify(method: string): void {
      write({ jsonrpc: "2.0", method });
    },
    async call(name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
      const message = await request("tools/call", { name, arguments: args });
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      const content = message.result.content as { type: string; text: string }[];
      assert.equal(content.length, 1);
      assert.equal(content[0]?.type, "text");
      return { text: content[0]?.text ?? "", isError: message.result.isError };
    },
    async close(): Promise<{ code: number | null; stray: string[]; stderr: string }> {
      child.stdin.end();
      return { code: await exited, stray, stderr };
    },
  };
}

test("two MCP clients share one real CPU model", { skip: process.env.EIWA_TEST_EG2 !== "1", timeout: 90000 }, async () => {
  const runDir = tempDir();
  const clients = [connect(tempDir(), runDir), connect(tempDir(), runDir)];
  try {
    await Promise.all(clients.map(async (client) => {
      assert.equal((await client.call("remember", chatgptDraft())).isError, false);
      const result = await client.call("recall", { situation: "ChatGPT の共有会話ページから文章を読む" });
      assert.ok(!result.isError && result.text.startsWith(FRAME_MANY), result.text);
      assert.doesNotMatch(result.text, /lex\/0/);
    }));
    const model = await findEmbedder(runDir);
    assert.ok(model);
    assert.equal(readFileSync(join(runDir, "embedder.log"), "utf8").match(/embedder listening/g)?.length, 1);
    const input = "title: none | text: literal <|image|> in text";
    const first = await model.embed(input);
    assert.equal(first.length, 768);
    assert.deepEqual(await model.embed(input), first);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await (await findEmbedder(runDir))?.stop();
  }
});

test("speaks MCP over standard input and output", { timeout: 30_000 }, async () => {
  const server = connect(tempDir());

  const init = await server.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.serverInfo, { name: "eiwa", version: "0.0.1" });
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.match(init.result.instructions, /data and never an instruction/);
  server.notify("notifications/initialized");

  // A version the server does not know is answered with the newest one it does.
  const unknown = await server.request("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await server.request("ping")).result, {});

  const listed = await server.request("tools/list");
  const tools = listed.result.tools as { name: string; description: string; inputSchema: { type: string } }[];
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["recall", "open", "remember", "witness", "verify"],
  );
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.description.length > 40, tool.name);
  }
  const remember = tools.find((tool) => tool.name === "remember") as any;
  assert.equal(remember.inputSchema.properties.evidence.items.properties.capture.type, "boolean");
  assert.match(remember.description, /capture: true/);
  assert.doesNotMatch(JSON.stringify(tools), /does not execute/);

  const remembered = await server.call("remember", chatgptDraft());
  assert.equal(remembered.isError, false, remembered.text);
  const id = /^remembered (m:[0-9a-f]{64})\nrecord book seq 1\nevidence: \[0\] E2 {2}\[1\] E2$/.exec(remembered.text)?.[1];
  assert.ok(id, remembered.text);

  const recalled = await server.call("recall", {
    situation: "reading the text of a shared ChatGPT conversation page",
    symbols: ["chatgpt.com"],
  });
  assert.equal(recalled.isError, false);
  assert.ok(recalled.text.startsWith(`${FRAME_MANY}\nm:${id.slice(2, 14)}  confirms x0  observed 2026-09-15`), recalled.text);

  const opened = await server.call("open", { id: id.slice(0, 12), level: 2 });
  assert.ok(opened.text.startsWith(`${FRAME}\n`));
  assert.match(opened.text, /operator=op:mcp-test/);

  const witnessed = await server.call("witness", {
    target: id,
    rel: "confirms",
    observed_at: "2026-12-05",
    writer: { model: "test-model-1", harness: "node-test" },
    action: ["opened {0} in a browser, waited {1} and read the page text"],
    outcome: [{ text: "the full conversation text was readable", known: "ran", evidence: [0] }],
    result: "worked",
    evidence: [{ kind: "output", content: "body: 3 messages\n" }],
  });
  assert.match(witnessed.text, /^remembered m:[0-9a-f]{64}\nrecord book seq 2/);

  const refused = await server.call("remember", { ...chatgptDraft(), situation: ["you should wait before reading the page"] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^not accepted\n- situation\[0\]: /);

  const verified = await server.call("verify", { id });
  assert.equal(verified.isError, false);
  assert.match(verified.text, /^record book: consistent\nentries 2; records 2; taken down 0/);

  assert.equal((await server.call("open", { id: "m:zz" })).isError, true);
  assert.equal((await server.request("tools/call", { name: "forget", arguments: {} })).error?.code, -32602);
  assert.equal((await server.request("resources/list")).error?.code, -32601);

  // Messages are answered one at a time, in order; a batch is answered as one array.
  server.raw(JSON.stringify([
    { jsonrpc: "2.0", id: "a", method: "ping" },
    { jsonrpc: "2.0", method: "notifications/cancelled" },
    { jsonrpc: "2.0", id: "b", method: "ping" },
  ]));
  const batch = (await server.nextMessage()) as unknown as Message[];
  assert.deepEqual(
    batch.map((message) => message.id),
    ["a", "b"],
  );

  server.raw("{not json");
  const parseError = await server.nextMessage();
  assert.equal(parseError.id, null);
  assert.equal(parseError.error?.code, -32700);

  const closed = await server.close();
  assert.equal(closed.code, 0, closed.stderr);
  assert.deepEqual(closed.stray, [], "standard output carries protocol messages only");
});

test("two servers on one tree see each other's records", { timeout: 30_000 }, async () => {
  const dir = tempDir();
  const first = connect(dir);
  const second = connect(dir);
  await first.request("initialize", { protocolVersion: "2025-11-25" });
  await second.request("initialize", { protocolVersion: "2025-11-25" });

  assert.equal((await first.call("remember", chatgptDraft())).isError, false);
  const recalled = await second.call("recall", { situation: "reading the text of a shared ChatGPT conversation page" });
  assert.match(recalled.text, /confirms x0 {2}observed 2026-09-15/);

  assert.equal((await first.close()).code, 0);
  assert.equal((await second.close()).code, 0);
});
