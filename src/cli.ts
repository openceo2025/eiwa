import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isMain } from "./main.ts";
import { findEmbedder, meaningFromEnv, startEmbedder } from "./meaning.ts";
import { isRecord } from "./schema.ts";
import { describeRemember, formatIssues, Tree, type RecallChoice, type TextResult } from "./tree.ts";

const USAGE = `eiwa: a shared memory tree for AI agents

  eiwa remember <draft.json>              record a draft; an evidence item may name a file with "file",
                                          or ask the tree to fetch its url source with "capture": true
  eiwa witness <id> <confirms|contradicts> <report.json>
  eiwa recall <situation> [--symbol <text>]... [--scope <key=value>]... [--limit <n>]
                                          [--method meaning|lex/0]   default: by meaning when the
                                          reference model answers, else by words (lex/0)
  eiwa open <id> [--level <0|1|2>]
  eiwa list                               every record, one line each, newest first
  eiwa verify [<id>]                      recompute the hash chain and every hash
  eiwa recheck [<id>]                     run the checks of a record, or of every record, again;
                                          a check runs at most once in 24 hours. Without an id,
                                          drafts held because a check could not run are tried
                                          again: let in if their checks pass, dropped if one fails
  eiwa stats
  eiwa held                               drafts waiting for a person
  eiwa release <id>                       let a held draft into the tree
  eiwa discard <id>                       drop a held draft
  eiwa takedown <full id> --note <why>    remove a record's body and evidence; its hash stays, and
                                          the line with the reason travels to every node met later
  eiwa node                               this node's id
  eiwa merge <folder of another node>     meet another node on this machine: take the chains and
                                          records this node lacks, checking each again
  eiwa index                              compute the reference model's vectors of every record
                                          not yet in this node's meaning index
  eiwa model [status|start|stop]          the resident process of the reference model (one per
                                          machine; it stops by itself after 30 minutes unused)

EIWA_MEANING=off turns recall by meaning off.

The tree lives in ./data next to this program, or in the directory named by EIWA_DATA_DIR.`;

interface Parsed {
  positional: string[];
  options: Map<string, string[]>;
}

function parse(args: string[]): Parsed {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    options.set(arg.slice(2), [...(options.get(arg.slice(2)) ?? []), value]);
    i += 1;
  }
  return { positional, options };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
}

/** Replaces "file" entries in the evidence of a draft by the bytes of the files they name. */
function attach(draft: unknown, baseDir: string): Map<number, Uint8Array> {
  const attachments = new Map<number, Uint8Array>();
  if (!isRecord(draft) || !Array.isArray(draft.evidence)) return attachments;
  draft.evidence = draft.evidence.map((item: unknown, i: number) => {
    if (!isRecord(item) || typeof item.file !== "string") return item;
    const { file, ...rest } = item;
    attachments.set(i, readFileSync(resolve(baseDir, file)));
    return rest;
  });
  return attachments;
}

function show(result: TextResult): number {
  if (result.ok) {
    console.log(result.text);
    return 0;
  }
  console.error(formatIssues(result.issues));
  return 1;
}

function need(value: string | undefined, what: string): string {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}

export async function run(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help") {
    console.log(USAGE);
    return 0;
  }
  const { positional, options } = parse(rest);
  if (command === "model") return model(positional[0] ?? "status");
  const meaning = meaningFromEnv();
  const tree = new Tree(meaning === undefined ? {} : { meaning });
  switch (command) {
    case "remember": {
      const path = resolve(need(positional[0], "the draft file"));
      const draft = readJson(path);
      const told = describeRemember(await tree.remember(draft, attach(draft, dirname(path))));
      (told.isError ? console.error : console.log)(told.text);
      return told.isError ? 1 : 0;
    }
    case "witness": {
      const target = need(positional[0], "the id of the record");
      const rel = need(positional[1], "confirms or contradicts");
      const path = resolve(need(positional[2], "the report file"));
      const report = readJson(path);
      if (!isRecord(report)) throw new Error("the report file must hold a JSON object");
      const attachments = attach(report, dirname(path));
      const told = describeRemember(await tree.witness({ ...report, target, rel }, attachments));
      (told.isError ? console.error : console.log)(told.text);
      return told.isError ? 1 : 0;
    }
    case "recall": {
      const scope: Record<string, string> = {};
      for (const pair of options.get("scope") ?? []) {
        const at = pair.indexOf("=");
        if (at < 1) throw new Error("--scope takes key=value");
        scope[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const limit = options.get("limit")?.[0];
      const method = options.get("method")?.[0] ?? "auto";
      if (!["auto", "meaning", "lex/0"].includes(method)) throw new Error("--method is meaning or lex/0");
      return show(
        await tree.recall({
          situation: positional.join(" "),
          symbols: options.get("symbol") ?? [],
          scope,
          ...(limit === undefined ? {} : { limit: Number(limit) }),
        }, method as RecallChoice),
      );
    }
    case "open": {
      const level = options.get("level")?.[0];
      return show(tree.open(need(positional[0], "the id"), level === undefined ? 1 : Number(level)));
    }
    case "list":
      console.log(tree.list());
      return 0;
    case "verify": {
      const result = tree.verify(positional[0]);
      const code = show(result);
      return code === 0 && result.ok && /PROBLEM/.test(result.text) ? 1 : code;
    }
    case "recheck":
      return show(await tree.recheck(positional[0]));
    case "stats":
      console.log(tree.stats());
      return 0;
    case "held":
      console.log(tree.heldList());
      return 0;
    case "release": {
      const told = describeRemember(await tree.release(need(positional[0], "the id")));
      (told.isError ? console.error : console.log)(told.text);
      return told.isError ? 1 : 0;
    }
    case "discard":
      return show(tree.discard(need(positional[0], "the id")));
    case "takedown":
      return show(tree.takedown(need(positional[0], "the full id"), options.get("note")?.[0]));
    case "node":
      console.log(tree.store.node.id);
      return 0;
    case "merge":
      return show(tree.merge(resolve(need(positional[0], "the folder of the other node"))));
    case "index":
      return show(await tree.index());
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

async function model(action: string): Promise<number> {
  if (action === "status") {
    const running = await findEmbedder();
    if (running === null) {
      console.log("reference model: not running (it starts on the first recall by meaning)");
      return 0;
    }
    console.log(`reference model: running, pid ${running.pid}\n${JSON.stringify(await running.version(), null, 2)}`);
    return 0;
  }
  if (action === "start") {
    const started = await startEmbedder({ waitMs: 120_000 });
    if ("reason" in started) {
      console.error(`reference model: ${started.reason}`);
      return 1;
    }
    console.log(`reference model: running, pid ${started.pid}`);
    return 0;
  }
  if (action === "stop") {
    const running = await findEmbedder();
    if (running !== null) await running.stop();
    console.log(running === null ? "reference model: not running" : "reference model: stopped");
    return 0;
  }
  throw new Error("eiwa model takes status, start or stop");
}

if (isMain(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
