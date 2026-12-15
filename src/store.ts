import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex, type Json } from "./canonical.ts";
import { newNode, NODE_PATTERN, parseNodeInfo, shortNode, type NodeInfo } from "./node.ts";
import { ID_PATTERN, isRecord, type Memory } from "./schema.ts";

/**
 * The files of a node (SPEC.md chapter 7 and 17):
 *
 *   node.json            this node's id and public key
 *   node.key             this node's private key; never leaves the machine
 *   log.jsonl            this node's chain of the record book: one line per event, each line carrying
 *                        the hash of the one before; a recheck line also carries what one run of a
 *                        check found, a meet line the head of the other node's chain
 *   chains/<hex>.jsonl   copies of other nodes' chains, as they were met; never edited
 *   chains/<hex>.json    the node.json of each of those nodes
 *   forks/<hex>.jsonl    two different histories seen for one node: the evidence that it rewrote its past
 *   memories/<hex>.json  canonical body of a record; the SHA-256 of the file is the record's id
 *   blobs/<hex>          evidence bodies, named by their SHA-256
 *   held/<hex>.json      drafts waiting for a person to look at them; they never leave this node
 *   recalls.jsonl        how often the tree was asked and how much it returned; never what was asked
 *
 * Lines written before nodes existed carry no `node`. They stay as they are, because their hashes
 * are chained: they are the start of the chain of the node whose log.jsonl holds them.
 */

export const GENESIS = `sha256:${"0".repeat(64)}`;
export const ENTRY_KINDS = ["memory", "recheck", "retire", "takedown", "meet"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
/** A takedown reason, and any note on a line: printable ASCII, so that it cannot carry hidden text. */
export const NOTE_PATTERN = /^[\u0020-\u007e]{1,200}$/;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** What one run of a check found, as it is written on a recheck line. */
export type RecheckResult = { [key: string]: Json };

export interface LogEntry {
  seq: number;
  kind: EntryKind;
  /** The node whose chain this line is in. Absent on lines written before nodes existed. */
  node?: string;
  /** The record the line is about. Absent on a meet line. */
  memory?: string;
  received_at: string;
  note?: string;
  /** Only on a recheck line. */
  result?: RecheckResult;
  /** Only on a meet line: the other node, and the head of its chain as it was seen. */
  peer?: string;
  peer_seq?: number;
  peer_hash?: string;
  prev: string;
  hash: string;
}

/** A line, and the node whose chain it is in. */
export interface Placed {
  node: string;
  entry: LogEntry;
}

export interface HeldDraft {
  id: string;
  held_at: string;
  reasons: { path: string; rule: string; message: string }[];
  /** Canonical body, exactly as it will be stored if released. */
  body: string;
  /** Evidence bodies by SHA-256, base64. */
  blobs: Record<string, string>;
}

export interface VerifyReport {
  ok: boolean;
  /** Lines of this node's own chain. */
  entries: number;
  memories: number;
  takenDown: number;
  head: string;
  node: string;
  /** Copies of other nodes' chains, and their lines. */
  copies: { chains: number; entries: number };
  /** Records known from other chains whose body this node does not hold. */
  withoutBody: number;
  evidence: { held: number; hashOnly: number };
  /** Nodes seen with two different histories. */
  forked: string[];
  problems: string[];
}

/** Decides whether a body that came from another node is taken in: null, or the reason it is not. */
export type AcceptBody = (canonical: string, known: ReadonlySet<string>) => string | null;

export type ChainStatus = "new" | "extended" | "same" | "behind" | "forked" | "refused";

export interface MergeReport {
  peer: string;
  chains: { node: string; status: ChainStatus; lines: number; reason?: string }[];
  taken: string[];
  refused: { id: string; reason: string }[];
  /** Records whose body neither node holds. */
  missing: string[];
  meet: LogEntry | null;
}

export class StoreError extends Error {}

export function defaultDataDir(): string {
  const fromEnv = process.env.EIWA_DATA_DIR;
  if (fromEnv) return resolve(fromEnv);
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "data");
}

export function entryHash(entry: Omit<LogEntry, "hash">): string {
  return `sha256:${sha256Hex(canonicalize(entry as unknown as Json))}`;
}

export function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}

function writeIfAbsent(path: string, data: string | Uint8Array): void {
  if (existsSync(path)) return;
  writeAtomic(path, data);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** The complete lines of a chain file; a line still being written is left out. */
export function completeLines(text: string): string[] {
  const end = text.lastIndexOf("\n");
  if (end < 0) return [];
  return text.slice(0, end).split("\n");
}

export interface ChainCheck {
  /** The lines that could be read as entries, in order. */
  entries: LogEntry[];
  problems: string[];
}

/**
 * Checks one node's chain line by line: form, hashes, order, and the rules of each kind of line.
 * Lines without `node` are accepted only at the start, as lines written before nodes existed.
 * With `outside`, a line about a record must refer to one received earlier in this chain or
 * named in `outside`.
 */
export function checkChain(lines: readonly string[], node: string, outside?: ReadonlySet<string>): ChainCheck {
  const problems: string[] = [];
  const entries: LogEntry[] = [];
  const received = new Set<string>();
  const removed = new Set<string>();
  let prev = GENESIS;
  let nodeSeen = false;
  lines.forEach((line, i) => {
    const at = `line ${i + 1}`;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = null;
    }
    if (
      !isRecord(entry) ||
      typeof entry.seq !== "number" ||
      typeof entry.kind !== "string" ||
      typeof entry.received_at !== "string" ||
      typeof entry.prev !== "string" ||
      typeof entry.hash !== "string" ||
      (entry.node !== undefined && typeof entry.node !== "string") ||
      (entry.memory !== undefined && typeof entry.memory !== "string") ||
      (entry.note !== undefined && typeof entry.note !== "string") ||
      (entry.result !== undefined && !isRecord(entry.result)) ||
      (entry.peer !== undefined && typeof entry.peer !== "string") ||
      (entry.peer_seq !== undefined && typeof entry.peer_seq !== "number") ||
      (entry.peer_hash !== undefined && typeof entry.peer_hash !== "string")
    ) {
      problems.push(`${at}: not a record book entry`);
      return;
    }
    const { hash, ...rest } = entry as unknown as LogEntry;
    if (rest.seq !== i + 1) problems.push(`${at}: seq is ${rest.seq}, expected ${i + 1}`);
    if (rest.prev !== prev) problems.push(`${at}: prev does not match the hash of the line before`);
    let expected = "";
    try {
      expected = entryHash(rest);
      if (canonicalize(entry as Json) !== line) problems.push(`${at}: not in canonical form`);
    } catch {
      problems.push(`${at}: cannot be put in canonical form`);
    }
    if (expected !== hash) problems.push(`${at}: hash does not match its content`);
    prev = hash;
    entries.push(entry as unknown as LogEntry);

    if (rest.node !== undefined) {
      nodeSeen = true;
      if (rest.node !== node) problems.push(`${at}: belongs to node ${rest.node}, not to ${node}`);
    } else if (nodeSeen) {
      problems.push(`${at}: has no node, after lines that have one`);
    }
    if (!(ENTRY_KINDS as readonly string[]).includes(rest.kind)) problems.push(`${at}: unknown kind ${rest.kind}`);
    if (rest.kind === "recheck" && rest.result === undefined) problems.push(`${at}: a recheck line needs a result`);
    if (rest.kind !== "recheck" && rest.result !== undefined) problems.push(`${at}: only a recheck line carries a result`);
    if (rest.note !== undefined && !NOTE_PATTERN.test(rest.note)) problems.push(`${at}: a note is 1 to 200 printable ASCII characters`);

    if (rest.kind === "meet") {
      if (rest.node === undefined) problems.push(`${at}: a meet line names its node`);
      if (rest.memory !== undefined) problems.push(`${at}: a meet line is about no record`);
      if (
        rest.peer === undefined ||
        !NODE_PATTERN.test(rest.peer) ||
        rest.peer === node ||
        !Number.isInteger(rest.peer_seq) ||
        (rest.peer_seq ?? -1) < 0 ||
        rest.peer_hash === undefined ||
        !HASH_PATTERN.test(rest.peer_hash)
      ) {
        problems.push(`${at}: a meet line names another node and the head of its chain`);
      }
      return;
    }
    if (rest.peer !== undefined || rest.peer_seq !== undefined || rest.peer_hash !== undefined) {
      problems.push(`${at}: only a meet line names a peer`);
    }
    // Since nodes exist, whoever takes a record down says why (SPEC.md 17.6).
    if (rest.kind === "takedown" && rest.node !== undefined && rest.note === undefined) {
      problems.push(`${at}: a takedown says why it was taken down`);
    }
    if (rest.memory === undefined || !ID_PATTERN.test(rest.memory)) {
      problems.push(`${at}: malformed record id`);
      return;
    }
    if (rest.kind === "memory") {
      if (received.has(rest.memory)) problems.push(`${at}: ${rest.memory} was already received`);
      else received.add(rest.memory);
    } else if (outside !== undefined && !received.has(rest.memory) && !outside.has(rest.memory)) {
      problems.push(`${at}: refers to a record that was never received`);
    } else if (rest.kind === "takedown") {
      removed.add(rest.memory);
    } else if (rest.kind === "recheck" && removed.has(rest.memory)) {
      problems.push(`${at}: a check was run after the record was taken down`);
    }
  });
  return { entries, problems };
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

interface Copy {
  size: number;
  lines: string[];
  entries: LogEntry[];
}

/** One node read from its folder for a merge, without writing anything there. */
interface Peer {
  info: NodeInfo;
  chains: Map<string, { info: NodeInfo | null; lines: string[] }>;
  dir: string;
}

export class Store {
  readonly dir: string;
  readonly node: NodeInfo;
  /** This node's own chain. */
  private entries: LogEntry[] = [];
  private offset = 0;
  private copies = new Map<string, Copy>();
  private received = new Map<string, Placed>();
  private takedowns = new Map<string, Placed[]>();
  private bodies = new Map<string, Memory>();
  private rechecks = new Map<string, LogEntry[]>();

  constructor(dir: string = defaultDataDir()) {
    this.dir = resolve(dir);
    for (const sub of ["memories", "blobs", "held", "chains"]) mkdirSync(join(this.dir, sub), { recursive: true });
    this.node = this.ensureNode();
  }

  private get logPath(): string {
    return join(this.dir, "log.jsonl");
  }

  private memoryPath(id: string): string {
    return join(this.dir, "memories", `${id.slice(2)}.json`);
  }

  private blobPath(sha256: string): string {
    return join(this.dir, "blobs", sha256);
  }

  private heldPath(id: string): string {
    return join(this.dir, "held", `${id.slice(2)}.json`);
  }

  private copyPath(node: string): string {
    return join(this.dir, "chains", `${node.slice(2)}.jsonl`);
  }

  private copyInfoPath(node: string): string {
    return join(this.dir, "chains", `${node.slice(2)}.json`);
  }

  /** This node's identity, made the first time the folder is opened. */
  private ensureNode(): NodeInfo {
    const path = join(this.dir, "node.json");
    const read = (): NodeInfo | null => {
      const text = readText(path);
      if (text === null) return null;
      const info = parseNodeInfo(text);
      if (!info) throw new StoreError("node.json is damaged; the node's id does not match its key");
      return info;
    };
    const existing = read();
    if (existing) return existing;
    return this.withLock(() => {
      const again = read();
      if (again) return again;
      const { info, privateKey } = newNode(isoSeconds(new Date()));
      writeFileSync(join(this.dir, "node.key"), privateKey, { mode: 0o600 });
      writeAtomic(path, `${JSON.stringify(info, null, 2)}\n`);
      return info;
    });
  }

  /** Reads the lines other processes have added since the last look, and copies changed by a merge. */
  refresh(): void {
    let changed = false;
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    if (size < this.offset) {
      this.entries = [];
      this.offset = 0;
      changed = true;
    }
    if (size > this.offset) {
      const buffer = Buffer.alloc(size - this.offset);
      const fd = openSync(this.logPath, "r");
      try {
        readSync(fd, buffer, 0, buffer.length, this.offset);
      } finally {
        closeSync(fd);
      }
      const end = buffer.lastIndexOf(0x0a);
      if (end >= 0) {
        for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
          try {
            this.entries.push(JSON.parse(line) as LogEntry);
          } catch {
            throw new StoreError(`the record book is damaged after line ${this.entries.length}; run verify`);
          }
        }
        this.offset += end + 1;
        changed = true;
      }
    }
    const seen = new Set<string>();
    for (const name of readdirSync(join(this.dir, "chains"))) {
      if (!/^[0-9a-f]{64}\.jsonl$/.test(name)) continue;
      const node = `n:${name.slice(0, 64)}`;
      seen.add(node);
      const path = join(this.dir, "chains", name);
      const copySize = statSync(path).size;
      if (this.copies.get(node)?.size === copySize) continue;
      const lines = completeLines(readFileSync(path, "utf8"));
      let entries: LogEntry[];
      try {
        entries = lines.map((line) => JSON.parse(line) as LogEntry);
      } catch {
        throw new StoreError(`the copy of the chain of ${node} is damaged; run verify`);
      }
      this.copies.set(node, { size: copySize, lines, entries });
      changed = true;
    }
    for (const node of [...this.copies.keys()]) {
      if (seen.has(node)) continue;
      this.copies.delete(node);
      changed = true;
    }
    if (changed) this.rebuild();
  }

  /** The chains this node holds, its own first, then the copies by node id. */
  private chains(): { node: string; entries: readonly LogEntry[] }[] {
    const copies = [...this.copies].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return [{ node: this.node.id, entries: this.entries }, ...copies.map(([node, copy]) => ({ node, entries: copy.entries }))];
  }

  private rebuild(): void {
    this.received.clear();
    this.takedowns.clear();
    this.rechecks.clear();
    for (const { node, entries } of this.chains()) {
      for (const entry of entries) this.index(node, entry);
    }
  }

  private index(node: string, entry: LogEntry): void {
    const id = entry.memory;
    if (id === undefined) return;
    if (entry.kind === "memory" && !this.received.has(id)) this.received.set(id, { node, entry });
    if (entry.kind === "recheck") {
      const runs = this.rechecks.get(id);
      if (!runs) this.rechecks.set(id, [entry]);
      else {
        runs.push(entry);
        // Runs from several chains are put in time order; the earliest is the baseline.
        const last = runs.at(-2);
        if (last !== undefined && last.received_at > entry.received_at) runs.sort((a, b) => (a.received_at < b.received_at ? -1 : a.received_at > b.received_at ? 1 : 0));
      }
    }
    if (entry.kind === "takedown") {
      const list = this.takedowns.get(id);
      if (list) list.push({ node, entry });
      else this.takedowns.set(id, [{ node, entry }]);
      this.bodies.delete(id);
    }
  }

  private withLock<T>(work: () => T): T {
    const path = join(this.dir, "lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(path, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        break;
      } catch (error) {
        const code = errorCode(error);
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw error;
        try {
          if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
            unlinkSync(path);
            continue;
          }
        } catch {
          // The holder released it between the two calls; try again.
        }
        if (Date.now() > deadline) throw new StoreError("the record book is locked by another process");
        sleep(15 + Math.floor(Math.random() * 20));
      }
    }
    try {
      return work();
    } finally {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    }
  }

  /** Call inside the lock, after refresh. */
  private appendEntry(
    kind: EntryKind,
    memory: string | undefined,
    now: Date,
    extra: { note?: string; result?: RecheckResult; peer?: string; peer_seq?: number; peer_hash?: string } = {},
  ): LogEntry {
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    // Bytes after the last complete line are a write that never finished and was never acknowledged.
    if (size > this.offset) truncateSync(this.logPath, this.offset);
    const last = this.entries.at(-1);
    const base: Omit<LogEntry, "hash"> = {
      seq: (last?.seq ?? 0) + 1,
      kind,
      node: this.node.id,
      ...(memory === undefined ? {} : { memory }),
      received_at: isoSeconds(now),
      ...(extra.note === undefined ? {} : { note: extra.note }),
      ...(extra.result === undefined ? {} : { result: extra.result }),
      ...(extra.peer === undefined ? {} : { peer: extra.peer, peer_seq: extra.peer_seq, peer_hash: extra.peer_hash }),
      prev: last?.hash ?? GENESIS,
    };
    const entry: LogEntry = { ...base, hash: entryHash(base) };
    const line = `${canonicalize(entry as unknown as Json)}\n`;
    appendFileSync(this.logPath, line);
    this.offset += Buffer.byteLength(line);
    this.entries.push(entry);
    this.index(this.node.id, entry);
    return entry;
  }

  /**
   * Records a body in the record book, followed by one recheck line for the first run of each of
   * its checks. The same body twice is one record.
   */
  append(
    id: string,
    canonicalBody: string,
    blobs: ReadonlyMap<string, Uint8Array>,
    now: Date,
    baseline: readonly RecheckResult[] = [],
  ): { entry: LogEntry; duplicate: boolean } {
    if (!ID_PATTERN.test(id) || sha256Hex(canonicalBody) !== id.slice(2)) {
      throw new StoreError("the id does not match the body");
    }
    return this.withLock(() => {
      this.refresh();
      if (this.takedowns.has(id)) throw new StoreError("this record was taken down and is not accepted again");
      const existing = this.received.get(id);
      for (const [sha256, bytes] of blobs) writeIfAbsent(this.blobPath(sha256), bytes);
      // A record known from another chain without its body gets the body; it is still one record.
      writeIfAbsent(this.memoryPath(id), canonicalBody);
      if (existing) return { entry: existing.entry, duplicate: true };
      const entry = this.appendEntry("memory", id, now);
      for (const result of baseline) this.appendEntry("recheck", id, now, { result });
      return { entry, duplicate: false };
    });
  }

  /** Records later runs of a record's checks. The fetching happens before this, outside the lock. */
  appendRechecks(id: string, results: readonly RecheckResult[], now: Date): LogEntry[] {
    return this.withLock(() => {
      this.refresh();
      if (!this.received.has(id)) throw new StoreError("no such record");
      if (this.takedowns.has(id)) throw new StoreError("this record was taken down; its checks are no longer run");
      return results.map((result) => this.appendEntry("recheck", id, now, { result }));
    });
  }

  /**
   * Removes the body and its evidence from this node; the hashes and the lines of the record book
   * stay. The note says why, and travels with the line to every node that meets this one.
   */
  takedown(id: string, now: Date, note: string): LogEntry {
    if (!NOTE_PATTERN.test(note)) throw new StoreError("the reason is 1 to 200 printable ASCII characters");
    return this.withLock(() => {
      this.refresh();
      if (!this.received.has(id)) throw new StoreError("no such record");
      const before = this.takedowns.get(id)?.find((placed) => placed.node === this.node.id)?.entry;
      let evidence: string[] = [];
      try {
        evidence = (this.body(id)?.evidence ?? []).map((item) => item.sha256);
      } catch {
        // A damaged body is removed all the same.
      }
      const entry = before ?? this.appendEntry("takedown", id, now, { note });
      rmSync(this.memoryPath(id), { force: true });
      this.bodies.delete(id);
      const stillUsed = new Set<string>();
      for (const other of this.received.keys()) {
        if (other === id) continue;
        try {
          for (const item of this.body(other)?.evidence ?? []) stillUsed.add(item.sha256);
        } catch {
          // A damaged body keeps no evidence alive.
        }
      }
      for (const sha256 of evidence) {
        if (!stillUsed.has(sha256)) rmSync(this.blobPath(sha256), { force: true });
      }
      return entry;
    });
  }

  /** Ids of the records the tree holds, in the order they were received: this node's first. */
  liveIds(): string[] {
    return [...this.received.keys()].filter((id) => !this.takedowns.has(id));
  }

  has(id: string): boolean {
    return this.received.has(id) && !this.takedowns.has(id);
  }

  /** Taken down by this node or by any node whose chain this node holds. */
  isTakenDown(id: string): boolean {
    return this.takedowns.has(id);
  }

  /** Who took a record down, when, and why, from every chain this node holds. */
  takedownsOf(id: string): readonly Placed[] {
    return this.takedowns.get(id) ?? [];
  }

  entryOf(id: string): LogEntry | undefined {
    return this.received.get(id)?.entry;
  }

  /** The line that received a record, and the node whose chain it is in. */
  placeOf(id: string): Placed | undefined {
    return this.received.get(id);
  }

  history(id: string): LogEntry[] {
    return this.entries.filter((entry) => entry.memory === id);
  }

  /** The recheck lines of a record from every chain, oldest first. The first run of each check is its baseline. */
  rechecksOf(id: string): readonly LogEntry[] {
    return this.rechecks.get(id) ?? [];
  }

  head(): string {
    return this.entries.at(-1)?.hash ?? GENESIS;
  }

  count(): number {
    return this.entries.length;
  }

  /** The other nodes whose chains this node holds a copy of. */
  copiedNodes(): string[] {
    return [...this.copies.keys()].sort();
  }

  /** Nodes seen with two different histories. */
  forkedNodes(): string[] {
    const dir = join(this.dir, "forks");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => /^[0-9a-f]{64}\.jsonl$/.test(name))
      .map((name) => `n:${name.slice(0, 64)}`)
      .sort();
  }

  /** Full id for an id or the first eight or more hex characters of one. */
  resolveId(text: string): { id: string } | { error: string } {
    const hex = text.trim().toLowerCase().replace(/^m:/, "");
    if (!/^[0-9a-f]{8,64}$/.test(hex)) return { error: "an id is m: followed by at least 8 hex characters" };
    const matches = [...this.received.keys()].filter((id) => id.startsWith(`m:${hex}`));
    const only = matches[0];
    if (only === undefined) return { error: "no such record in this tree" };
    if (matches.length > 1) return { error: "more than one record starts like this; give more characters" };
    return { id: only };
  }

  body(id: string): Memory | null {
    const cached = this.bodies.get(id);
    if (cached) return cached;
    const text = readText(this.memoryPath(id));
    if (text === null) return null;
    if (sha256Hex(text) !== id.slice(2)) throw new StoreError(`the stored body of ${id} does not match its id; run verify`);
    const memory = JSON.parse(text) as Memory;
    this.bodies.set(id, memory);
    return memory;
  }

  hasBlob(sha256: string): boolean {
    return existsSync(this.blobPath(sha256));
  }

  blob(sha256: string): Buffer | null {
    try {
      return readFileSync(this.blobPath(sha256));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  hold(draft: HeldDraft): void {
    writeIfAbsent(this.heldPath(draft.id), JSON.stringify(draft, null, 2));
  }

  held(): HeldDraft[] {
    return readdirSync(join(this.dir, "held"))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(this.dir, "held", name), "utf8")) as HeldDraft);
  }

  heldById(id: string): HeldDraft | null {
    try {
      return JSON.parse(readFileSync(this.heldPath(id), "utf8")) as HeldDraft;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  dropHeld(id: string): void {
    rmSync(this.heldPath(id), { force: true });
  }

  /** Counts a recall. What was asked is not kept (SPEC.md chapter 10). */
  noteRecall(returned: number, now: Date, method?: string): void {
    const line = { at: now.toISOString().slice(0, 13), returned, ...(method === undefined ? {} : { method }) };
    appendFileSync(join(this.dir, "recalls.jsonl"), `${JSON.stringify(line)}\n`);
  }

  /** Recalls by how nearness was measured, for lines that say it (from 2026-12-15, M3): one line per method. */
  recallMethods(): string[] {
    const text = readText(join(this.dir, "recalls.jsonl")) ?? "";
    const counts = new Map<string, { recalls: number; empty: number }>();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const { method, returned } = JSON.parse(line) as { method?: unknown; returned?: unknown };
        if (typeof method !== "string") continue;
        const count = counts.get(method) ?? { recalls: 0, empty: 0 };
        count.recalls += 1;
        if (returned === 0) count.empty += 1;
        counts.set(method, count);
      } catch {
        // Counted in recallCounts.
      }
    }
    return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([method, c]) => `  by ${method}: ${c.recalls}; with nothing near ${c.empty}`);
  }

  recallCounts(): { recalls: number; empty: number } {
    const text = readText(join(this.dir, "recalls.jsonl")) ?? "";
    let recalls = 0;
    let empty = 0;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      recalls += 1;
      try {
        if ((JSON.parse(line) as { returned?: number }).returned === 0) empty += 1;
      } catch {
        // A damaged line still counts as a recall.
      }
    }
    return { recalls, empty };
  }

  /** Reads another node's folder for a merge. Nothing is written there. */
  private readPeer(dir: string): Peer {
    const peerDir = resolve(dir);
    const nodeText = readText(join(peerDir, "node.json"));
    if (nodeText === null) {
      throw new StoreError("the other folder is not a node: it has no node.json (open it once with this version of eiwa)");
    }
    const info = parseNodeInfo(nodeText);
    if (!info) throw new StoreError("the other folder's node.json is damaged; its id does not match its key");
    if (info.id === this.node.id) throw new StoreError("the other folder is this same node");
    const chains = new Map<string, { info: NodeInfo | null; lines: string[] }>();
    chains.set(info.id, { info, lines: completeLines(readText(join(peerDir, "log.jsonl")) ?? "") });
    const chainDir = join(peerDir, "chains");
    if (existsSync(chainDir)) {
      for (const name of readdirSync(chainDir)) {
        if (!/^[0-9a-f]{64}\.jsonl$/.test(name)) continue;
        const node = `n:${name.slice(0, 64)}`;
        if (node === info.id) continue;
        const infoText = readText(join(chainDir, `${name.slice(0, 64)}.json`));
        const copyInfo = infoText === null ? null : parseNodeInfo(infoText);
        chains.set(node, {
          info: copyInfo !== null && copyInfo.id === node ? copyInfo : null,
          lines: completeLines(readFileSync(join(chainDir, name), "utf8")),
        });
      }
    }
    return { info, chains, dir: peerDir };
  }

  private noteFork(node: string, seq: number, kept: string, other: string, now: Date): void {
    const dir = join(this.dir, "forks");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${node.slice(2)}.jsonl`), `${JSON.stringify({ seen_at: isoSeconds(now), seq, kept, other })}\n`);
  }

  /**
   * Meets another node through its folder (SPEC.md 17.4, 17.5, 17.12): takes the chains this node
   * lacks or holds less of, takes the bodies of the records in them that pass `accept`, and writes
   * the head of the other node's chain into this node's chain as a meet line. Nothing from the
   * other node's held drafts or evidence bodies is taken.
   */
  merge(dir: string, now: Date, accept: AcceptBody): MergeReport {
    const peer = this.readPeer(dir);
    return this.withLock(() => {
      this.refresh();
      const report: MergeReport = { peer: peer.info.id, chains: [], taken: [], refused: [], missing: [], meet: null };
      let peerHead: { seq: number; hash: string } | null = null;

      for (const [node, incoming] of [...peer.chains].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const lines = incoming.lines;
        const done = (status: ChainStatus, reason?: string): void => {
          report.chains.push({ node, status, lines: lines.length, ...(reason === undefined ? {} : { reason }) });
        };
        if (incoming.info === null) {
          done("refused", "its node.json is missing or does not match the node's id");
          continue;
        }
        const checked = checkChain(lines, node);
        if (checked.problems.length > 0) {
          done("refused", `the chain does not hold together: ${checked.problems.slice(0, 3).join("; ")}`);
          continue;
        }
        const head = checked.entries.at(-1);
        if (node === peer.info.id) peerHead = { seq: head?.seq ?? 0, hash: head?.hash ?? GENESIS };

        const ours = node === this.node.id ? completeLines(readText(this.logPath) ?? "") : (this.copies.get(node)?.lines ?? null);
        if (ours === null) {
          writeAtomic(this.copyInfoPath(node), `${JSON.stringify(incoming.info, null, 2)}\n`);
          writeAtomic(this.copyPath(node), lines.length === 0 ? "" : `${lines.join("\n")}\n`);
          done("new");
          continue;
        }
        const shared = Math.min(ours.length, lines.length);
        let differs = -1;
        for (let i = 0; i < shared; i += 1) {
          if (ours[i] !== lines[i]) {
            differs = i;
            break;
          }
        }
        if (differs >= 0) {
          // Two histories of one node: the evidence is kept, and the copy this node had stays.
          this.noteFork(node, differs + 1, ours[differs] ?? "", lines[differs] ?? "", now);
          done("forked", `line ${differs + 1} differs from the copy this node holds`);
          continue;
        }
        if (lines.length <= ours.length) {
          done(lines.length === ours.length ? "same" : "behind");
          continue;
        }
        if (node === this.node.id) {
          done("forked", "a longer chain of this very node; this node never wrote those lines");
          this.noteFork(node, ours.length + 1, "", lines[ours.length] ?? "", now);
          continue;
        }
        writeAtomic(this.copyPath(node), `${lines.join("\n")}\n`);
        done("extended");
      }
      this.refresh();

      // Bodies: each record known now, not taken down anywhere, whose body this node lacks.
      const known = new Set(this.received.keys());
      for (const id of [...known].sort()) {
        if (this.takedowns.has(id) || existsSync(this.memoryPath(id))) continue;
        const text = readText(join(peer.dir, "memories", `${id.slice(2)}.json`));
        if (text === null) {
          report.missing.push(id);
          continue;
        }
        if (sha256Hex(text) !== id.slice(2)) {
          report.refused.push({ id, reason: "the body does not match its id" });
          continue;
        }
        const reason = accept(text, known);
        if (reason !== null) {
          report.refused.push({ id, reason });
          continue;
        }
        writeIfAbsent(this.memoryPath(id), text);
        report.taken.push(id);
      }

      if (peerHead !== null) {
        report.meet = this.appendEntry("meet", undefined, now, {
          peer: peer.info.id,
          peer_seq: peerHead.seq,
          peer_hash: peerHead.hash,
        });
      }
      return report;
    });
  }

  /** Recomputes everything from the files: every chain, every record id, every evidence hash. */
  verify(): VerifyReport {
    const problems: string[] = [];
    const text = readText(this.logPath) ?? "";
    const lines = text.split("\n");
    if (lines.pop() !== "") problems.push("the record book ends in an unfinished line");

    // The copies first, so that this node's lines may refer to records received in them.
    const fromCopies = new Set<string>();
    const removedElsewhere = new Set<string>();
    let copyChains = 0;
    let copyEntries = 0;
    for (const name of readdirSync(join(this.dir, "chains"))) {
      if (!name.endsWith(".jsonl")) continue;
      const hex = name.slice(0, -".jsonl".length);
      const node = `n:${hex}`;
      const at = `chain ${shortNode(node)}`;
      if (!NODE_PATTERN.test(node)) {
        problems.push(`chains/${name}: not named by a node id`);
        continue;
      }
      const infoText = readText(this.copyInfoPath(node));
      if (infoText === null || parseNodeInfo(infoText)?.id !== node) problems.push(`${at}: its node.json is missing or does not match`);
      const copyText = readFileSync(join(this.dir, "chains", name), "utf8");
      const copyLines = copyText.split("\n");
      if (copyLines.pop() !== "") problems.push(`${at}: ends in an unfinished line`);
      const checked = checkChain(copyLines, node);
      for (const problem of checked.problems) problems.push(`${at}: ${problem}`);
      copyChains += 1;
      copyEntries += copyLines.length;
      for (const entry of checked.entries) {
        if (entry.memory === undefined) continue;
        if (entry.kind === "memory") fromCopies.add(entry.memory);
        if (entry.kind === "takedown") removedElsewhere.add(entry.memory);
      }
    }

    const own = checkChain(lines, this.node.id, fromCopies);
    problems.push(...own.problems);
    const head = own.entries.at(-1)?.hash ?? GENESIS;
    const receivedHere = new Set<string>();
    const removedHere = new Set<string>();
    for (const entry of own.entries) {
      if (entry.memory === undefined || !ID_PATTERN.test(entry.memory)) continue;
      if (entry.kind === "memory") receivedHere.add(entry.memory);
      if (entry.kind === "takedown") removedHere.add(entry.memory);
    }
    const known = new Set([...receivedHere, ...fromCopies]);
    const removed = new Set([...removedHere, ...removedElsewhere]);

    let held = 0;
    let hashOnly = 0;
    let withoutBody = 0;
    // When a body cannot be read, which evidence it refers to is unknown, so unused evidence is not reported.
    let unreadable = false;
    const used = new Set<string>();
    for (const id of known) {
      if (!ID_PATTERN.test(id)) continue;
      const path = this.memoryPath(id);
      if (removedHere.has(id)) {
        if (existsSync(path)) problems.push(`${id}: taken down, but its body is still stored`);
        continue;
      }
      const body = readText(path);
      if (body === null) {
        // A record this node received must have its body; one known from another chain need not.
        if (receivedHere.has(id) && !removed.has(id)) {
          problems.push(`${id}: body is missing`);
          unreadable = true;
        } else if (!removed.has(id)) {
          withoutBody += 1;
        }
        continue;
      }
      if (sha256Hex(body) !== id.slice(2)) {
        problems.push(`${id}: body does not match its id`);
        unreadable = true;
        continue;
      }
      let memory: Memory;
      try {
        memory = JSON.parse(body) as Memory;
        if (canonicalize(memory as unknown as Json) !== body) problems.push(`${id}: body is not in canonical form`);
      } catch {
        problems.push(`${id}: body cannot be read as a record`);
        continue;
      }
      for (const item of Array.isArray(memory.evidence) ? memory.evidence : []) {
        const bytes = this.blob(item.sha256);
        if (bytes === null) {
          if (!removed.has(id)) hashOnly += 1;
          continue;
        }
        if (!removed.has(id)) held += 1;
        used.add(item.sha256);
      }
    }
    for (const name of readdirSync(join(this.dir, "memories"))) {
      const id = `m:${name.replace(/\.json$/, "")}`;
      if (!known.has(id)) problems.push(`memories/${name}: not in the record book`);
    }
    for (const name of readdirSync(join(this.dir, "blobs"))) {
      const bytes = readFileSync(join(this.dir, "blobs", name));
      if (sha256Hex(bytes) !== name) problems.push(`blobs/${name}: content does not match its name`);
      else if (!unreadable && !used.has(name)) problems.push(`blobs/${name}: not referred to by any record`);
    }
    return {
      ok: problems.length === 0,
      entries: lines.length,
      memories: [...known].filter((id) => !removed.has(id)).length,
      takenDown: [...known].filter((id) => removed.has(id)).length,
      head,
      node: this.node.id,
      copies: { chains: copyChains, entries: copyEntries },
      withoutBody,
      evidence: { held, hashOnly },
      forked: this.forkedNodes(),
      problems,
    };
  }
}
