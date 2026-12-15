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
import { ID_PATTERN, isRecord, type Memory } from "./schema.ts";

/**
 * The tree's files (SPEC.md chapter 7):
 *
 *   log.jsonl            the record book: one line per event, each line carrying the hash of the one before;
 *                        a recheck line also carries what one run of a check found
 *   memories/<hex>.json  canonical body of a record; the SHA-256 of the file is the record's id
 *   blobs/<hex>          evidence bodies, named by their SHA-256
 *   held/<hex>.json      drafts waiting for a person to look at them
 *   recalls.jsonl        how often the tree was asked and how much it returned; never what was asked
 */

export const GENESIS = `sha256:${"0".repeat(64)}`;
export const ENTRY_KINDS = ["memory", "recheck", "retire", "takedown"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

/** What one run of a check found, as it is written on a recheck line. */
export type RecheckResult = { [key: string]: Json };

export interface LogEntry {
  seq: number;
  kind: EntryKind;
  memory: string;
  received_at: string;
  note?: string;
  /** Only on a recheck line. */
  result?: RecheckResult;
  prev: string;
  hash: string;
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
  entries: number;
  memories: number;
  takenDown: number;
  head: string;
  evidence: { held: number; hashOnly: number };
  problems: string[];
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

function writeIfAbsent(path: string, data: string | Uint8Array): void {
  if (existsSync(path)) return;
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

export class Store {
  readonly dir: string;
  private entries: LogEntry[] = [];
  private offset = 0;
  private received = new Map<string, LogEntry>();
  private removed = new Set<string>();
  private bodies = new Map<string, Memory>();
  private rechecks = new Map<string, LogEntry[]>();

  constructor(dir: string = defaultDataDir()) {
    this.dir = resolve(dir);
    for (const sub of ["memories", "blobs", "held"]) mkdirSync(join(this.dir, sub), { recursive: true });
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

  /** Reads the lines other processes have added since the last look. */
  refresh(): void {
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    if (size < this.offset) {
      this.entries = [];
      this.offset = 0;
      this.received.clear();
      this.removed.clear();
      this.bodies.clear();
      this.rechecks.clear();
    }
    if (size === this.offset) return;
    const buffer = Buffer.alloc(size - this.offset);
    const fd = openSync(this.logPath, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, this.offset);
    } finally {
      closeSync(fd);
    }
    const end = buffer.lastIndexOf(0x0a);
    if (end < 0) return;
    for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
      let entry: LogEntry;
      try {
        entry = JSON.parse(line) as LogEntry;
      } catch {
        throw new StoreError(`the record book is damaged after line ${this.entries.length}; run verify`);
      }
      this.index(entry);
    }
    this.offset += end + 1;
  }

  private index(entry: LogEntry): void {
    this.entries.push(entry);
    if (entry.kind === "memory" && !this.received.has(entry.memory)) this.received.set(entry.memory, entry);
    if (entry.kind === "recheck") {
      const runs = this.rechecks.get(entry.memory);
      if (runs) runs.push(entry);
      else this.rechecks.set(entry.memory, [entry]);
    }
    if (entry.kind === "takedown") {
      this.removed.add(entry.memory);
      this.bodies.delete(entry.memory);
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
  private appendEntry(kind: EntryKind, memory: string, now: Date, extra: { note?: string; result?: RecheckResult } = {}): LogEntry {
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
      memory,
      received_at: isoSeconds(now),
      ...(extra.note === undefined ? {} : { note: extra.note }),
      ...(extra.result === undefined ? {} : { result: extra.result }),
      prev: last?.hash ?? GENESIS,
    };
    const entry: LogEntry = { ...base, hash: entryHash(base) };
    const line = `${canonicalize(entry as unknown as Json)}\n`;
    appendFileSync(this.logPath, line);
    this.offset += Buffer.byteLength(line);
    this.index(entry);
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
      if (this.removed.has(id)) throw new StoreError("this record was taken down and is not accepted again");
      const existing = this.received.get(id);
      if (existing) return { entry: existing, duplicate: true };
      for (const [sha256, bytes] of blobs) writeIfAbsent(this.blobPath(sha256), bytes);
      writeIfAbsent(this.memoryPath(id), canonicalBody);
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
      if (this.removed.has(id)) throw new StoreError("this record was taken down; its checks are no longer run");
      return results.map((result) => this.appendEntry("recheck", id, now, { result }));
    });
  }

  /** Removes the body and its evidence; the hashes and the lines of the record book stay. */
  takedown(id: string, now: Date, note?: string): LogEntry {
    return this.withLock(() => {
      this.refresh();
      if (!this.received.has(id)) throw new StoreError("no such record");
      const before = this.removed.has(id) ? this.entries.find((e) => e.kind === "takedown" && e.memory === id) : undefined;
      let evidence: string[] = [];
      try {
        evidence = (this.body(id)?.evidence ?? []).map((item) => item.sha256);
      } catch {
        // A damaged body is removed all the same.
      }
      const entry = before ?? this.appendEntry("takedown", id, now, note === undefined ? {} : { note });
      rmSync(this.memoryPath(id), { force: true });
      const stillUsed = new Set<string>();
      for (const other of this.liveIds()) {
        for (const item of this.body(other)?.evidence ?? []) stillUsed.add(item.sha256);
      }
      for (const sha256 of evidence) {
        if (!stillUsed.has(sha256)) rmSync(this.blobPath(sha256), { force: true });
      }
      return entry;
    });
  }

  /** Ids of the records the tree holds, in the order they were received. */
  liveIds(): string[] {
    return [...this.received.keys()].filter((id) => !this.removed.has(id));
  }

  has(id: string): boolean {
    return this.received.has(id) && !this.removed.has(id);
  }

  isTakenDown(id: string): boolean {
    return this.removed.has(id);
  }

  entryOf(id: string): LogEntry | undefined {
    return this.received.get(id);
  }

  history(id: string): LogEntry[] {
    return this.entries.filter((entry) => entry.memory === id);
  }

  /** The recheck lines of a record, oldest first. The first run of each check is its baseline. */
  rechecksOf(id: string): readonly LogEntry[] {
    return this.rechecks.get(id) ?? [];
  }

  head(): string {
    return this.entries.at(-1)?.hash ?? GENESIS;
  }

  count(): number {
    return this.entries.length;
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
    let text: string;
    try {
      text = readFileSync(this.memoryPath(id), "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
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
  noteRecall(returned: number, now: Date): void {
    appendFileSync(join(this.dir, "recalls.jsonl"), `${JSON.stringify({ at: now.toISOString().slice(0, 13), returned })}\n`);
  }

  recallCounts(): { recalls: number; empty: number } {
    let text = "";
    try {
      text = readFileSync(join(this.dir, "recalls.jsonl"), "utf8");
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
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

  /** Recomputes everything from the files: the chain, every record id, every evidence hash. */
  verify(): VerifyReport {
    const problems: string[] = [];
    let text = "";
    try {
      text = readFileSync(this.logPath, "utf8");
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const lines = text.split("\n");
    if (lines.pop() !== "") problems.push("the record book ends in an unfinished line");

    const received = new Map<string, number>();
    const removed = new Set<string>();
    let prev = GENESIS;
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
        typeof entry.memory !== "string" ||
        typeof entry.received_at !== "string" ||
        typeof entry.prev !== "string" ||
        typeof entry.hash !== "string" ||
        (entry.note !== undefined && typeof entry.note !== "string") ||
        (entry.result !== undefined && !isRecord(entry.result))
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
      if (!(ENTRY_KINDS as readonly string[]).includes(rest.kind)) problems.push(`${at}: unknown kind ${rest.kind}`);
      if (rest.kind === "recheck" && rest.result === undefined) problems.push(`${at}: a recheck line needs a result`);
      if (rest.kind !== "recheck" && rest.result !== undefined) problems.push(`${at}: only a recheck line carries a result`);
      if (!ID_PATTERN.test(rest.memory)) {
        problems.push(`${at}: malformed record id`);
        return;
      }
      if (rest.kind === "memory") {
        if (received.has(rest.memory)) problems.push(`${at}: ${rest.memory} was already received`);
        else received.set(rest.memory, i + 1);
      } else if (!received.has(rest.memory)) {
        problems.push(`${at}: refers to a record that was never received`);
      } else if (rest.kind === "takedown") {
        removed.add(rest.memory);
      } else if (rest.kind === "recheck" && removed.has(rest.memory)) {
        problems.push(`${at}: a check was run after the record was taken down`);
      }
    });

    let held = 0;
    let hashOnly = 0;
    // When a body cannot be read, which evidence it refers to is unknown, so unused evidence is not reported.
    let unreadable = false;
    const used = new Set<string>();
    for (const id of received.keys()) {
      const path = this.memoryPath(id);
      if (removed.has(id)) {
        if (existsSync(path)) problems.push(`${id}: taken down, but its body is still stored`);
        continue;
      }
      let body: string;
      try {
        body = readFileSync(path, "utf8");
      } catch {
        problems.push(`${id}: body is missing`);
        unreadable = true;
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
          hashOnly += 1;
          continue;
        }
        held += 1;
        used.add(item.sha256);
      }
    }
    for (const name of readdirSync(join(this.dir, "memories"))) {
      const id = `m:${name.replace(/\.json$/, "")}`;
      if (!received.has(id)) problems.push(`memories/${name}: not in the record book`);
    }
    for (const name of readdirSync(join(this.dir, "blobs"))) {
      const bytes = readFileSync(join(this.dir, "blobs", name));
      if (sha256Hex(bytes) !== name) problems.push(`blobs/${name}: content does not match its name`);
      else if (!unreadable && !used.has(name)) problems.push(`blobs/${name}: not referred to by any record`);
    }
    return {
      ok: problems.length === 0,
      entries: lines.length,
      memories: received.size - removed.size,
      takenDown: removed.size,
      head: prev,
      evidence: { held, hashOnly },
      problems,
    };
  }
}
