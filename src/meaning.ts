import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex, type Json } from "./canonical.ts";
import type { Memory } from "./schema.ts";

/**
 * Meaning: the vectors of the reference model (SPEC.md 6.2, 13.2), as an index each node computes
 * for itself.
 *
 * The reference model is EmbeddingGemma 2, adopted on 2026-12-15 and not frozen. It runs in one
 * resident process per machine (embedder/server.mjs); the tree asks it over 127.0.0.1. A vector is
 * derived data (principle 3): it is kept outside the record book and the canonical bodies, under
 * index/<version>/ in the node's folder, and the version names everything that can change a value:
 * the model, its files and runtime, and how the tree builds the input text (RECIPE). When any of
 * them changes, the vectors are computed again into a new folder.
 */

/** How the tree turns a record and a question into the text the model reads (docs/reference-model-candidates.md 9.9). Not frozen. */
export const RECIPE = {
  name: "eiwa-situation/0p",
  record: "title: none | text: ",
  question: "task: search result | query: ",
  input: "the situation sentences with each {n} replaced by the value of symbol n, joined by one space",
} as const;

export interface Embedder {
  /** What runs the model; part of the index version. */
  version(): Promise<Json>;
  /** The 768 values of one text, computed alone (never in a batch). */
  embed(text: string): Promise<Float32Array>;
}

/** Gives the embedder to use now, or why there is none. Called at most once per recall. */
export type MeaningSource = () => Promise<Embedder | { reason: string }>;

/** The situation of a record with its symbols put back, so that writing a string as a symbol or in the sentence does not move the record (9.7). */
export function situationText(memory: Memory): string {
  return memory.situation
    .map((sentence) => sentence.replace(/\{(\d+)\}/g, (whole, n: string) => memory.symbols?.[Number(n)]?.value ?? whole))
    .join(" ");
}

export function recordInput(memory: Memory): string {
  return `${RECIPE.record}${situationText(memory)}`;
}

export function questionInput(situation: string): string {
  return `${RECIPE.question}${situation.trim().replace(/\s+/g, " ")}`;
}

/** The name of the index folder for one model version and the current recipe. */
export function indexVersion(model: Json): string {
  return `eg2-${sha256Hex(canonicalize({ recipe: { ...RECIPE }, model })).slice(0, 16)}`;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

function toBase64(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64");
}

export function fromBase64(text: string): Float32Array {
  const bytes = Buffer.from(text, "base64");
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.length / 4));
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/**
 * The vectors of one node for one version: index/<version>/<hex of the record id>.json, each with the
 * SHA-256 of the input it was computed from. A file is written whole and renamed into place, so
 * several processes can fill the index at once.
 */
export class VectorIndex {
  readonly dir: string;
  readonly version: string;

  constructor(dataDir: string, version: string, model: Json) {
    this.version = version;
    this.dir = join(dataDir, "index", version);
    mkdirSync(this.dir, { recursive: true });
    const about = join(this.dir, "version.json");
    if (!existsSync(about)) writeAtomic(about, `${JSON.stringify({ recipe: RECIPE, model }, null, 2)}\n`);
  }

  private path(id: string): string {
    return join(this.dir, `${id.slice(2)}.json`);
  }

  get(id: string, input: string): Float32Array | null {
    try {
      const saved = JSON.parse(readFileSync(this.path(id), "utf8")) as { input_sha256?: string; vector?: string };
      if (saved.input_sha256 !== sha256Hex(input) || typeof saved.vector !== "string") return null;
      const vector = fromBase64(saved.vector);
      return vector.length > 0 ? vector : null;
    } catch {
      return null;
    }
  }

  put(id: string, input: string, vector: Float32Array): void {
    writeAtomic(this.path(id), `${JSON.stringify({ memory: id, input_sha256: sha256Hex(input), vector: toBase64(vector) })}\n`);
  }
}

// --- The resident process -------------------------------------------------------------------

const PROGRAM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const EMBEDDER_SERVER = join(PROGRAM_DIR, "embedder", "server.mjs");

export function defaultRunDir(): string {
  return resolve(process.env.EIWA_RUN_DIR ?? join(PROGRAM_DIR, "run"));
}

interface Endpoint {
  port: number;
  token: string;
  pid: number;
  version: Json;
}

function readEndpoint(runDir: string): Endpoint | null {
  try {
    const value = JSON.parse(readFileSync(join(runDir, "embedder.json"), "utf8")) as Endpoint;
    return typeof value.port === "number" && typeof value.token === "string" ? value : null;
  } catch {
    return null;
  }
}

/** The resident process, reached over 127.0.0.1 with the token from its run file. */
export class HttpEmbedder implements Embedder {
  private readonly endpoint: Endpoint;

  constructor(endpoint: Endpoint) {
    this.endpoint = endpoint;
  }

  get pid(): number {
    return this.endpoint.pid;
  }

  private async ask(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const response = await fetch(`http://127.0.0.1:${this.endpoint.port}${path}`, {
      method,
      headers: { "x-eiwa-token": this.endpoint.token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const value = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(`the embedder answered ${response.status}: ${String(value.error ?? "")}`);
    return value;
  }

  async health(): Promise<{ version: Json; pid: number }> {
    const value = await this.ask("GET", "/health", undefined, 3_000);
    return { version: value.version as Json, pid: Number(value.pid) };
  }

  async version(): Promise<Json> {
    return this.endpoint.version;
  }

  async embed(text: string): Promise<Float32Array> {
    const value = await this.ask("POST", "/embed", { text });
    if (typeof value.vector !== "string") throw new Error("the embedder sent no vector");
    return fromBase64(value.vector);
  }

  async stop(): Promise<void> {
    await this.ask("POST", "/stop", {}, 3_000);
  }
}

/** The running resident process, if one answers. */
export async function findEmbedder(runDir: string = defaultRunDir()): Promise<HttpEmbedder | null> {
  const endpoint = readEndpoint(runDir);
  if (endpoint === null) return null;
  const embedder = new HttpEmbedder(endpoint);
  try {
    await embedder.health();
    return embedder;
  } catch {
    return null;
  }
}

export interface StartOptions {
  runDir?: string;
  /** How long to wait for the model to load. */
  waitMs?: number;
  server?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * The resident process, started if none answers. Only one caller starts it (a lock file in the run
 * folder); the others wait for it. It stops by itself after a while without requests.
 */
export async function startEmbedder(options: StartOptions = {}): Promise<HttpEmbedder | { reason: string }> {
  const runDir = options.runDir ?? defaultRunDir();
  const waitMs = options.waitMs ?? 30_000;
  const server = options.server ?? EMBEDDER_SERVER;
  const running = await findEmbedder(runDir);
  if (running) return running;
  if (!existsSync(server)) return { reason: `no embedder program at ${server}` };
  if (server === EMBEDDER_SERVER && !existsSync(join(dirname(server), "node_modules", "onnxruntime-node"))) {
    return { reason: "the embedder's packages are not installed (cd embedder; npm install --ignore-scripts)" };
  }
  mkdirSync(runDir, { recursive: true });
  const lock = join(runDir, "embedder.starting");
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 120_000) rmSync(lock, { force: true });
  } catch {
    // Another caller removed it.
  }
  let starter = false;
  try {
    closeSync(openSync(lock, "wx"));
    starter = true;
  } catch {
    // Someone else is starting it; wait for theirs.
  }
  let exited = false;
  let stillLoading = false;
  try {
    if (starter) {
      // A previous starter may have published its endpoint just before we got the lock.
      const existing = await findEmbedder(runDir);
      if (existing) return existing;
      rmSync(join(runDir, "embedder.error"), { force: true });
      const log = openSync(join(runDir, "embedder.log"), "a");
      const child = spawn(process.execPath, [server, "--run-dir", runDir], {
        detached: true,
        stdio: ["ignore", log, log],
        windowsHide: true,
        env: process.env,
      });
      child.on("error", () => { exited = true; });
      child.on("exit", () => {
        exited = true;
      });
      child.unref();
      closeSync(log);
    }
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await sleep(250);
      const found = await findEmbedder(runDir);
      if (found) return found;
      const error = join(runDir, "embedder.error");
      if (existsSync(error)) return { reason: readFileSync(error, "utf8").trim().slice(0, 300) };
      if (exited) return { reason: `the reference model's process ended while loading; see ${join(runDir, "embedder.log")}` };
    }
    // A caller's timeout does not stop the detached loader. Keep the startup
    // lock until it publishes an endpoint or the stale-lock interval expires.
    stillLoading = !exited;
    return { reason: `the reference model did not load within ${Math.round(waitMs / 1000)} s` };
  } finally {
    if (starter && !stillLoading) rmSync(lock, { force: true });
  }
}

/** The source the MCP server and the command line use: the resident process, started when needed; EIWA_MEANING=off turns it off. */
export function meaningFromEnv(): MeaningSource | undefined {
  if ((process.env.EIWA_MEANING ?? "on").toLowerCase() === "off") return undefined;
  const waitSeconds = Number(process.env.EIWA_EMBEDDER_WAIT_SECONDS ?? 30);
  return () => startEmbedder({ waitMs: (Number.isFinite(waitSeconds) ? waitSeconds : 30) * 1000 });
}
