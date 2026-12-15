import { canonicalize, normalizeNfc, sha256Hex, type Json } from "./canonical.ts";
import { clean, describeResult, groundsChanged, parseResult, resultJson, runCheck, type CheckResult } from "./checks.ts";
import { decodeText, lintEvidenceContent, lintMemory, lintSecrets, type LintIssue } from "./lint.ts";
import { indexVersion, questionInput, recordInput, VectorIndex, cosine as vectorCosine, type Embedder, type MeaningSource } from "./meaning.ts";
import { noStanding, recall, recallCandidates, standings, witnessTarget, type RecallHit, type RecallMethod, type Standing, type StoredRecord } from "./recall.ts";
import { FRAME, FRAME_MANY, renderL0, renderL1, renderL2, shortId, type CheckRun, type Strength } from "./render.ts";
import { claimsOf, isRecord, LIMITS, placeholders, validateMemory, VERSION, type Issue, type Memory } from "./schema.ts";
import { shortNode } from "./node.ts";
import { isoSeconds, NOTE_PATTERN, Store, StoreError, type MergeReport } from "./store.ts";
import { matchQuote, pageText } from "./text.ts";
import { DEFAULT_POLICY, Web, type WebPolicy, type WebResponse } from "./web.ts";

/** Evidence bodies larger than this are kept by the writer; the tree takes their hash. */
export const MAX_EVIDENCE_BYTES = 512 * 1024;
/** Least time between two runs of one check (SPEC.md 13.6). */
export const RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Stands in for the hash of a page the tree has yet to capture, so that the draft can be checked first. */
const NOT_YET_CAPTURED = "0".repeat(64);
const FILLED_BY_CAPTURE = ["sha256", "bytes", "captured_at", "captured_by"] as const;

export interface TreeOptions {
  dir?: string;
  /** Who connected the writing agent. The tree states this; a writer cannot. */
  operator?: string;
  now?: () => Date;
  /** How the tree reads the web. Tests point it at a local server; nothing else needs to change it. */
  web?: Partial<WebPolicy>;
  /** Where recall gets the reference model. Absent: recall goes by words (lex/0). */
  meaning?: MeaningSource;
  /** How long one recall may spend computing the vectors of records not yet in the index. */
  indexBudgetMs?: number;
}

export type RememberResult =
  | { status: "stored"; id: string; seq: number; duplicate: boolean; evidence: Strength[] }
  | { status: "held"; id: string; reasons: LintIssue[] }
  | { status: "rejected"; issues: Issue[] };

export type TextResult = { ok: true; text: string } | { ok: false; issues: Issue[] };
export type RecallResult =
  | { ok: true; text: string; hits: RecallHit[]; method: RecallMethod; note?: string }
  | { ok: false; issues: Issue[] };

/** What recall may use: by meaning when the reference model answers, else by words; or one of them only. */
export type RecallChoice = "auto" | RecallMethod;

/** The vectors of the records, or why they could not all be had. */
type Vectors = { question: Float32Array; records: Map<string, Float32Array> } | { reason: string };

const WITNESS_FIELDS = [
  "target",
  "rel",
  "observed_at",
  "writer",
  "scope",
  "expectation",
  "reason",
  "action",
  "outcome",
  "result",
  "interpretation",
  "surprise",
  "symbols",
  "evidence",
];

function rejected(path: string, message: string): RememberResult {
  return { status: "rejected", issues: [{ path, message }] };
}

/** The canonical text of a body and the id it gives, or why it cannot be one. */
function seal(body: Record<string, unknown>): { canonical: string; id: string } | { issue: Issue } {
  let canonical: string;
  try {
    canonical = canonicalize(body as Json);
  } catch (error) {
    return { issue: { path: "", message: error instanceof Error ? error.message : "cannot be put in canonical form" } };
  }
  if (Buffer.byteLength(canonical) > LIMITS.bodyBytes) {
    return { issue: { path: "", message: `a record is limited to ${LIMITS.bodyBytes} bytes in canonical form` } };
  }
  return { canonical, id: `m:${sha256Hex(canonical)}` };
}

export class Tree {
  readonly store: Store;
  readonly operator: string;
  private readonly clock: () => Date;
  private readonly policy: WebPolicy;
  private readonly meaning: MeaningSource | undefined;
  private readonly indexBudgetMs: number;

  constructor(options: TreeOptions = {}) {
    this.store = new Store(options.dir);
    this.operator = options.operator ?? process.env.EIWA_OPERATOR ?? "op:local";
    this.clock = options.now ?? (() => new Date());
    this.policy = { ...DEFAULT_POLICY, ...options.web };
    this.meaning = options.meaning;
    this.indexBudgetMs = options.indexBudgetMs ?? 60_000;
  }

  /** The web as one operation sees it: each URL fetched once, robots.txt read once per site. */
  private web(): Web {
    return new Web(this.policy);
  }

  /** The records the tree holds, oldest first. */
  records(): StoredRecord[] {
    this.store.refresh();
    const out: StoredRecord[] = [];
    for (const id of this.store.liveIds()) {
      const memory = this.store.body(id);
      if (memory) out.push({ id, memory });
    }
    return out;
  }

  /** E3: the tree fetched it itself. E2: the tree holds what the writer submitted. E1: hash only. */
  strengthOf(memory: Memory): (index: number) => Strength {
    return (index) => {
      const item = memory.evidence?.[index];
      if (!item || !this.store.hasBlob(item.sha256)) return "E1";
      return item.captured_by === "tree" ? "E3" : "E2";
    };
  }

  /** Runs of each check of a record, oldest first, read from the record book. */
  runsOf(id: string): Map<number, CheckRun[]> {
    const out = new Map<number, CheckRun[]>();
    for (const entry of this.store.rechecksOf(id)) {
      const result = parseResult(entry.result);
      if (result === null) continue;
      const runs = out.get(result.check);
      if (runs) runs.push({ at: entry.received_at, result });
      else out.set(result.check, [{ at: entry.received_at, result }]);
    }
    return out;
  }

  /** True when a check of the record passes or fails where it did the opposite when the record was received. */
  groundsChanged(id: string): boolean {
    return [...this.runsOf(id).values()].some((runs) => groundsChanged(runs.map((run) => run.result)));
  }

  /** Standing from the links between records, with the mark from the record book added. */
  private standings(records: StoredRecord[]): Map<string, Standing> {
    const all = standings(records);
    for (const { id } of records) {
      if (!this.groundsChanged(id)) continue;
      all.set(id, { ...(all.get(id) ?? noStanding()), groundsChanged: true });
    }
    return all;
  }

  /**
   * Takes a draft, completes what only the tree can state (version, operator, evidence hashes),
   * checks it, captures the pages it asks the tree to capture, runs its checks once, and records
   * it. Evidence bodies come as `content` text inside the draft or as bytes in `attachments`,
   * keyed by evidence index; an evidence item with `capture: true` is fetched by the tree.
   */
  async remember(draft: unknown, attachments: ReadonlyMap<number, Uint8Array> = new Map()): Promise<RememberResult> {
    const now = this.clock();
    if (!isRecord(draft)) return rejected("", "a record must be a JSON object");
    const issues: Issue[] = [];
    const contents = new Map<number, Uint8Array>();
    const captures: number[] = [];

    const evidence: unknown = !Array.isArray(draft.evidence)
      ? draft.evidence
      : draft.evidence.map((item: unknown, i: number) => {
          if (!isRecord(item)) return item;
          const { content, capture, ...rest } = item;
          const path = `evidence[${i}]`;
          if (capture !== undefined) {
            if (capture !== true) issues.push({ path: `${path}.capture`, message: "is true, or left out" });
            if (content !== undefined || attachments.has(i)) {
              issues.push({ path: `${path}.content`, message: "the tree captures the source itself; give no content with capture" });
            }
            const kept: Record<string, unknown> = { ...rest };
            for (const key of FILLED_BY_CAPTURE) {
              if (kept[key] === undefined) continue;
              issues.push({ path: `${path}.${key}`, message: "is filled in by the tree when it captures the source; leave it out" });
              delete kept[key];
            }
            captures.push(i);
            return { ...kept, sha256: NOT_YET_CAPTURED, bytes: 0, captured_at: isoSeconds(now), captured_by: "tree" };
          }
          let bytes = attachments.get(i);
          if (content !== undefined) {
            if (typeof content !== "string") issues.push({ path: `${path}.content`, message: "must be text" });
            else if (bytes) issues.push({ path: `${path}.content`, message: "give the content or a file, not both" });
            else bytes = Buffer.from(content, "utf8");
          }
          if (rest.captured_by !== undefined && rest.captured_by !== "writer") {
            issues.push({
              path: `${path}.captured_by`,
              message: 'is filled in by the tree; for the tree to capture a public page itself, give "capture": true and a url symbol as source',
            });
          }
          const out: Record<string, unknown> = { ...rest, captured_by: "writer" };
          if (out.captured_at === undefined && typeof draft.observed_at === "string") out.captured_at = draft.observed_at;
          if (bytes) {
            if (bytes.length > MAX_EVIDENCE_BYTES) {
              issues.push({
                path,
                message: `an evidence body is limited to ${MAX_EVIDENCE_BYTES} bytes; for a larger one submit only its sha256`,
              });
            }
            const sha256 = sha256Hex(bytes);
            if (rest.sha256 !== undefined && rest.sha256 !== sha256) {
              issues.push({ path: `${path}.sha256`, message: "does not match the submitted content" });
            }
            if (rest.bytes !== undefined && rest.bytes !== bytes.length) {
              issues.push({ path: `${path}.bytes`, message: "does not match the submitted content" });
            }
            out.sha256 = sha256;
            out.bytes = bytes.length;
            contents.set(i, bytes);
          }
          return out;
        });

    const body = normalizeNfc({ ...draft, ...(evidence === undefined ? {} : { evidence }) } as Json) as Record<string, unknown>;
    if (body.v === undefined) body.v = VERSION;
    if (body.lang === undefined) body.lang = "en";
    const writer = body.writer;
    if (isRecord(writer)) {
      if (writer.operator === undefined) body.writer = { ...writer, operator: this.operator };
      else if (writer.operator !== this.operator) {
        issues.push({ path: "writer.operator", message: "is filled in by the tree from the connection; leave it out" });
      }
    }
    issues.push(...validateMemory(body, now));
    if (issues.length > 0) return { status: "rejected", issues };
    const memory = body as unknown as Memory;

    // Without captures the body is final already, and a record the tree holds is not checked again.
    if (captures.length === 0) {
      const sealed = seal(body);
      if ("issue" in sealed) return { status: "rejected", issues: [sealed.issue] };
      const known = this.already(sealed.id, memory);
      if (known) return known;
    }

    for (const i of captures) {
      const item = memory.evidence?.[i];
      if (item?.kind === "output") {
        issues.push({ path: `evidence[${i}].kind`, message: "the tree captures pages and files; the output of a command is submitted by the writer" });
      }
      const type = item?.source === undefined ? undefined : memory.symbols?.[item.source]?.type;
      if (type !== "url") issues.push({ path: `evidence[${i}].source`, message: "the tree captures from a url symbol; give the index of one" });
    }
    this.store.refresh();
    (memory.links ?? []).forEach((link, i) => {
      if (!this.store.has(link.target)) issues.push({ path: `links[${i}].target`, message: "no such record in this tree" });
    });
    const lint = lintMemory(memory);
    for (const [index, bytes] of contents) lint.push(...lintEvidenceContent(index, bytes));
    for (const issue of lint) {
      if (issue.severity === "reject") issues.push({ path: issue.path, message: issue.message });
    }
    if (issues.length > 0) return { status: "rejected", issues };

    // The tree fetches what it was asked to capture. Pages it fetched from the public web are not
    // scanned for private material: whatever they hold, they show it to anyone who asks.
    const web = this.web();
    const captured = new Map<number, WebResponse>();
    for (const i of captures) {
      const item = memory.evidence?.[i];
      const url = item?.source === undefined ? undefined : memory.symbols?.[item.source]?.value;
      if (item === undefined || url === undefined) continue;
      const got = await this.capture(web, url);
      if ("reason" in got) {
        issues.push({ path: `evidence[${i}]`, message: got.reason });
        continue;
      }
      const bytes = got.response.body;
      Object.assign(item, { sha256: sha256Hex(bytes), bytes: bytes.length, captured_at: isoSeconds(this.clock()) });
      captured.set(i, got.response);
    }
    if (issues.length > 0) return { status: "rejected", issues };

    // A claim known by reading quotes its source. Where the tree holds the source text, the quote is in it.
    for (const { path, claim } of claimsOf(memory)) {
      if (claim.known !== "read") continue;
      const sources: string[] = [];
      let fetched = false;
      for (const index of claim.evidence ?? []) {
        const response = captured.get(index);
        if (response) {
          sources.push(pageText(response.body, response.contentType));
          fetched = true;
          continue;
        }
        const sha256 = memory.evidence?.[index]?.sha256;
        const bytes = contents.get(index) ?? (sha256 === undefined ? null : this.store.blob(sha256));
        if (bytes) sources.push(pageText(bytes));
      }
      if (sources.length === 0) continue;
      const where = fetched ? "the page the tree captured" : "the submitted evidence";
      for (const n of placeholders(claim.text)) {
        const symbol = memory.symbols?.[n];
        if (symbol?.type !== "quote") continue;
        const matches = sources.map((text) => matchQuote(text, symbol.value));
        if (matches.includes("found")) continue;
        issues.push({
          path: `${path}.text`,
          message: matches.includes("punctuation")
            ? `the quote {${n}} is in ${where} only with other quotation marks, dashes or ellipses; copy the passage exactly as it is written there`
            : `the quote {${n}} was not found in ${where}`,
        });
      }
    }
    if (issues.length > 0) return { status: "rejected", issues };

    const sealed = seal(body);
    if ("issue" in sealed) return { status: "rejected", issues: [sealed.issue] };
    const { canonical, id } = sealed;
    if (captures.length > 0) {
      const known = this.already(id, memory);
      if (known) return known;
    }

    const blobs = new Map<string, Uint8Array>();
    (memory.evidence ?? []).forEach((item, i) => {
      const bytes = contents.get(i) ?? captured.get(i)?.body;
      if (bytes) blobs.set(item.sha256, bytes);
    });

    const holds = lint.filter((issue) => issue.severity === "hold");
    if (holds.length > 0) {
      // The checks run when a person releases the draft.
      this.store.hold({
        id,
        held_at: isoSeconds(now),
        reasons: holds.map(({ path, rule, message }) => ({ path, rule, message })),
        body: canonical,
        blobs: Object.fromEntries([...blobs].map(([sha256, bytes]) => [sha256, Buffer.from(bytes).toString("base64")])),
      });
      return { status: "held", id, reasons: holds };
    }

    const baseline = await this.baseline(memory, web);
    if ("issues" in baseline) return { status: "rejected", issues: baseline.issues };
    if ("errors" in baseline) {
      // A check that could not run says nothing about the record (SPEC.md 5.2, 13.13): the draft waits
      // here, and the next recheck runs its checks again.
      const reasons = baseline.errors.map((result) => checkErrorReason(result));
      this.store.hold({
        id,
        held_at: isoSeconds(now),
        reasons: reasons.map(({ path, rule, message }) => ({ path, rule, message })),
        body: canonical,
        blobs: Object.fromEntries([...blobs].map(([sha256, bytes]) => [sha256, Buffer.from(bytes).toString("base64")])),
      });
      return { status: "held", id, reasons };
    }
    try {
      const { entry, duplicate } = this.store.append(id, canonical, blobs, now, baseline.results.map(resultJson));
      this.store.dropHeld(id);
      return { status: "stored", id, seq: entry.seq, duplicate, evidence: this.strengths(memory) };
    } catch (error) {
      if (error instanceof StoreError) return rejected("", error.message);
      throw error;
    }
  }

  /** What to answer for a body the tree has already seen, or null when it is new. */
  private already(id: string, memory: Memory): RememberResult | null {
    this.store.refresh();
    if (this.store.isTakenDown(id)) return rejected("", "this record was taken down and is not accepted again");
    const before = this.store.entryOf(id);
    return before ? { status: "stored", id, seq: before.seq, duplicate: true, evidence: this.strengths(memory) } : null;
  }

  /** A page for evidence: only a 2xx answer from the host that the source names counts. */
  private async capture(web: Web, url: string): Promise<{ response: WebResponse } | { reason: string }> {
    let response: WebResponse;
    try {
      response = await web.get(url);
    } catch (error) {
      return { reason: `the tree could not capture the source: ${clean(error instanceof Error ? error.message : String(error))}` };
    }
    if (response.status < 200 || response.status > 299) {
      return { reason: `the source answered with status ${response.status}; the tree captures only a page that answers with 2xx` };
    }
    const host = new URL(response.url).hostname;
    if (host !== new URL(url).hostname) {
      return { reason: `the source redirected to another host, ${clean(host)}; give the address it redirected to as the source` };
    }
    return { response };
  }

  /**
   * Runs every check of a record once. A record whose check fails now is not received. A check that
   * could not run (error) neither lets the record in nor keeps it out: the caller holds the draft.
   */
  private async baseline(
    memory: Memory,
    web: Web,
  ): Promise<{ results: CheckResult[] } | { issues: Issue[] } | { errors: CheckResult[] }> {
    const results: CheckResult[] = [];
    for (const index of (memory.checks ?? []).keys()) results.push(await runCheck(memory, index, web));
    if (results.some((result) => result.outcome === "fail")) {
      const issues = results
        .filter((result) => result.outcome !== "pass")
        .map((result) => ({ path: `checks[${result.check}]`, message: `did not pass when the tree ran it: ${describeResult(result)}` }));
      return { issues };
    }
    const errors = results.filter((result) => result.outcome === "error");
    return errors.length > 0 ? { errors } : { results };
  }

  private strengths(memory: Memory): Strength[] {
    const strength = this.strengthOf(memory);
    return (memory.evidence ?? []).map((_, i) => strength(i));
  }

  /**
   * Records that the situation of an existing record was met again, with the same outcome
   * (confirms) or a different one (contradicts). The report is itself a record: it takes the
   * target's situation and symbols, and adds the witness's own action, outcome and evidence.
   * Symbols the witness adds are numbered after the target's.
   */
  async witness(input: unknown, attachments: ReadonlyMap<number, Uint8Array> = new Map()): Promise<RememberResult> {
    if (!isRecord(input)) return rejected("", "a witness report must be a JSON object");
    const issues: Issue[] = [];
    for (const key of Object.keys(input)) {
      if (!WITNESS_FIELDS.includes(key)) issues.push({ path: key, message: "unknown field" });
    }
    const rel = input.rel;
    if (rel !== "confirms" && rel !== "contradicts") issues.push({ path: "rel", message: 'must be "confirms" or "contradicts"' });
    if (input.symbols !== undefined && !Array.isArray(input.symbols)) issues.push({ path: "symbols", message: "must be a list" });

    const records = this.records();
    const live = new Set(records.map((record) => record.id));
    let target: StoredRecord | undefined;
    if (typeof input.target !== "string") issues.push({ path: "target", message: "must be a record id" });
    else {
      const found = this.store.resolveId(input.target);
      if ("error" in found) issues.push({ path: "target", message: found.error });
      else if (!live.has(found.id)) issues.push({ path: "target", message: "this record was taken down" });
      else {
        // A report about a witness report is a report about the record that one was about.
        let id = found.id;
        for (let hops = 0; hops < 8; hops += 1) {
          const memory = records.find((record) => record.id === id)?.memory;
          const up = memory ? witnessTarget(memory, live) : null;
          if (up === null) break;
          id = up;
        }
        target = records.find((record) => record.id === id);
      }
    }
    if (issues.length > 0 || !target) return { status: "rejected", issues };

    const symbols = [...(target.memory.symbols ?? []), ...(Array.isArray(input.symbols) ? (input.symbols as unknown[]) : [])];
    const result = await this.remember(
      {
        observed_at: input.observed_at,
        writer: input.writer,
        situation: target.memory.situation,
        scope: input.scope,
        expectation: input.expectation,
        attempts: [{ reason: input.reason, action: input.action, outcome: input.outcome, result: input.result }],
        interpretation: input.interpretation,
        surprise: input.surprise ?? (rel === "confirms" ? 0 : 2),
        symbols: symbols.length > 0 ? symbols : undefined,
        evidence: input.evidence,
        links: [{ rel, target: target.id }],
      },
      attachments,
    );
    if (result.status !== "rejected") return result;
    return {
      status: "rejected",
      issues: result.issues.map((issue) => ({ ...issue, path: issue.path.replace(/^attempts\[0\]\./, "") })),
    };
  }

  /** Nearest records to a situation: the two nearest in full, the rest as one line each. */
  async recall(input: unknown, choice: RecallChoice = "auto"): Promise<RecallResult> {
    const issues: Issue[] = [];
    const query = { situation: "", symbols: [] as string[], scope: {} as Record<string, string>, limit: 5 };
    if (!isRecord(input)) return { ok: false, issues: [{ path: "", message: "a query must be a JSON object" }] };
    for (const key of Object.keys(input)) {
      if (!["situation", "symbols", "scope", "limit"].includes(key)) issues.push({ path: key, message: "unknown field" });
    }
    if (typeof input.situation === "string" && input.situation.trim() !== "" && input.situation.length <= 1000) {
      query.situation = input.situation;
    } else {
      issues.push({ path: "situation", message: "describe the situation in 1 to 1000 characters" });
    }
    if (input.symbols !== undefined) {
      const list = input.symbols;
      if (Array.isArray(list) && list.length <= 16 && list.every((item) => typeof item === "string" && item.length <= 300)) {
        query.symbols = list as string[];
      } else {
        issues.push({ path: "symbols", message: "must be a list of at most 16 strings" });
      }
    }
    if (input.scope !== undefined) {
      const scope = input.scope;
      if (isRecord(scope) && Object.values(scope).every((value) => typeof value === "string")) {
        query.scope = scope as Record<string, string>;
      } else {
        issues.push({ path: "scope", message: "must be an object of key: value strings" });
      }
    }
    if (input.limit !== undefined) {
      const limit = input.limit;
      if (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 10) query.limit = limit;
      else issues.push({ path: "limit", message: "must be a whole number from 1 to 10" });
    }
    if (issues.length > 0) return { ok: false, issues };

    const records = this.records();
    let method: RecallMethod = "lex/0";
    let note: string | undefined;
    let meaning: Map<string, number> | undefined;
    // With the model turned off for this tree, recall goes by words and need not say so.
    if (choice === "meaning" || (choice === "auto" && this.meaning !== undefined)) {
      const vectors = await this.vectors(records, query.situation, this.indexBudgetMs);
      if ("reason" in vectors) {
        if (choice === "meaning") return { ok: false, issues: [{ path: "", message: `no recall by meaning: ${vectors.reason}` }] };
        note = `matched by words (lex/0), not by meaning: ${vectors.reason}`;
      } else {
        method = "meaning";
        meaning = new Map([...vectors.records].map(([id, vector]) => [id, vectorCosine(vectors.question, vector)]));
      }
    }
    const hits = recall(records, query, meaning);
    for (const hit of hits) {
      if (this.groundsChanged(hit.id)) hit.standing = { ...hit.standing, groundsChanged: true };
    }
    this.store.noteRecall(hits.length, this.clock(), method);
    const said = note === undefined ? "" : `\n[eiwa] ${note}`;
    const found = { hits, method, ...(note === undefined ? {} : { note }) };
    if (hits.length === 0) return { ok: true, text: `[eiwa] no record near this situation.${said}`, ...found };
    const full = hits.slice(0, 2).map((hit) => renderL1(hit.id, hit.memory, hit.standing, this.strengthOf(hit.memory)));
    const brief = hits.slice(2).map((hit) => renderL0(hit.id, hit.memory, hit.standing));
    const blocks = [...full, ...(brief.length > 0 ? [brief.join("\n")] : [])];
    return { ok: true, text: `${FRAME_MANY}\n${blocks.join("\n\n")}${said}`, ...found };
  }

  /** The reference model now, or why there is none. */
  private async embedder(): Promise<Embedder | { reason: string }> {
    if (this.meaning === undefined) return { reason: "the reference model is not turned on for this tree" };
    try {
      return await this.meaning();
    } catch (error) {
      return { reason: error instanceof Error ? error.message : "the reference model failed" };
    }
  }

  /**
   * The vectors of a question and of every record recall can return. Records missing from the
   * index are computed and saved, within the time budget; past it, the rest wait for the next call.
   */
  private async vectors(records: StoredRecord[], situation: string | null, budgetMs: number): Promise<Vectors & { computed?: number }> {
    const embedder = await this.embedder();
    if ("reason" in embedder) return embedder;
    try {
      const model = await embedder.version();
      const index = new VectorIndex(this.store.dir, indexVersion(model), model);
      const until = Date.now() + budgetMs;
      const out = new Map<string, Float32Array>();
      let computed = 0;
      let missing = 0;
      for (const { id, memory } of recallCandidates(records)) {
        const input = recordInput(memory);
        let vector = index.get(id, input);
        if (vector === null) {
          if (Date.now() > until) {
            missing += 1;
            continue;
          }
          try {
            vector = await embedder.embed(input);
          } catch {
            // This record stays findable by its exact keys; the others go on.
            continue;
          }
          index.put(id, input, vector);
          computed += 1;
        }
        out.set(id, vector);
      }
      if (missing > 0) return { reason: `${missing} records are not in the meaning index yet; it fills on the next calls, or run eiwa index` };
      const question = situation === null ? new Float32Array(0) : await embedder.embed(questionInput(situation));
      return { question, records: out, computed };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : "the reference model failed" };
    }
  }

  /** Computes the vectors of every record not yet in the meaning index (the operator's command; no time limit). */
  async index(): Promise<TextResult> {
    const records = this.records();
    const result = await this.vectors(records, null, Number.POSITIVE_INFINITY);
    if ("reason" in result) return { ok: false, issues: [{ path: "", message: result.reason }] };
    const embedder = await this.embedder();
    const version = "reason" in embedder ? "?" : indexVersion(await embedder.version());
    return { ok: true, text: `meaning index ${version}: ${result.records.size} records, ${result.computed ?? 0} computed now` };
  }

  /** One record at level 0 (one line), 1 (standard) or 2 (with evidence, check runs and incoming links). */
  open(idText: string, level: number = 1): TextResult {
    const records = this.records();
    const found = this.store.resolveId(idText);
    if ("error" in found) return { ok: false, issues: [{ path: "id", message: found.error }] };
    const { id } = found;
    if (![0, 1, 2].includes(level)) return { ok: false, issues: [{ path: "level", message: "must be 0, 1 or 2" }] };
    if (this.store.isTakenDown(id)) return { ok: true, text: this.takedownTrail(id) };
    const memory = records.find((record) => record.id === id)?.memory;
    if (!memory) {
      const place = this.store.placeOf(id);
      if (place && place.node !== this.store.node.id) {
        return { ok: true, text: `[eiwa] ${shortId(id)} is known from the chain of ${shortNode(place.node)}, but this node does not hold its body.` };
      }
      return { ok: false, issues: [{ path: "id", message: "the body of this record is missing; run verify" }] };
    }
    const all = this.standings(records);
    const standing = all.get(id) ?? noStanding();
    const strength = this.strengthOf(memory);
    if (level === 0) return { ok: true, text: `${FRAME}\n${renderL0(id, memory, standing)}` };
    if (level === 1) return { ok: true, text: `${FRAME}\n${renderL1(id, memory, standing, strength)}` };

    const incoming: { rel: string; line: string }[] = [];
    for (const other of records) {
      for (const link of other.memory.links ?? []) {
        if (link.target !== id) continue;
        incoming.push({ rel: link.rel, line: renderL0(other.id, other.memory, all.get(other.id) ?? noStanding()) });
      }
    }
    const entry = this.store.entryOf(id);
    const runs = this.runsOf(id);
    const text = renderL2(id, memory, standing, strength, {
      ...(entry ? { entry: { seq: entry.seq, received_at: entry.received_at } } : {}),
      excerpt: (index) => {
        const sha256 = memory.evidence?.[index]?.sha256;
        const bytes = sha256 === undefined ? null : this.store.blob(sha256);
        return bytes ? decodeText(bytes.subarray(0, 1024)) : null;
      },
      runs: (check) => runs.get(check) ?? [],
      incoming,
    });
    return { ok: true, text: `${FRAME}\n${text}` };
  }

  /**
   * Runs the checks of one record, or of every record, again. A check runs at most once in
   * RECHECK_INTERVAL_MS; each run becomes a recheck line of the record book.
   */
  async recheck(idText?: string): Promise<TextResult> {
    const records = this.records();
    let targets: StoredRecord[];
    if (idText !== undefined) {
      const found = this.store.resolveId(idText);
      if ("error" in found) return { ok: false, issues: [{ path: "id", message: found.error }] };
      if (this.store.isTakenDown(found.id)) {
        return { ok: false, issues: [{ path: "id", message: "this record was taken down; its checks are no longer run" }] };
      }
      const record = records.find((candidate) => candidate.id === found.id);
      if (!record) return { ok: false, issues: [{ path: "id", message: "the body of this record is missing; run verify" }] };
      if ((record.memory.checks ?? []).length === 0) return { ok: true, text: `${shortId(record.id)} has no checks.` };
      targets = [record];
    } else {
      targets = records.filter((record) => (record.memory.checks ?? []).length > 0);
      const waiting = this.store.held().filter((draft) => onlyCheckErrors(draft.reasons));
      if (targets.length === 0 && waiting.length === 0) return { ok: true, text: "no record in this tree has checks." };
    }

    const web = this.web();
    const lines: string[] = [];
    // Drafts held because a check could not run are tried again first (SPEC.md 13.13).
    if (idText === undefined) lines.push(...(await this.retryHeld(web)));
    for (const { id, memory } of targets) {
      const runs = this.runsOf(id);
      const due: number[] = [];
      for (const index of (memory.checks ?? []).keys()) {
        const last = runs.get(index)?.at(-1);
        if (last !== undefined && this.clock().getTime() - Date.parse(last.at) < RECHECK_INTERVAL_MS) {
          lines.push(`${shortId(id)} check [${index}]: not run; it last ran at ${last.at}, and a check runs at most once in 24 hours`);
        } else {
          due.push(index);
        }
      }
      if (due.length === 0) continue;
      const results: CheckResult[] = [];
      for (const index of due) results.push(await runCheck(memory, index, web));
      try {
        this.store.appendRechecks(id, results.map(resultJson), this.clock());
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        lines.push(`${shortId(id)}: not recorded; ${error.message}`);
        continue;
      }
      for (const result of results) lines.push(`${shortId(id)} check [${result.check}]: ${describeResult(result)}`);
      if (this.groundsChanged(id)) lines.push(`${shortId(id)}: grounds changed; a check now gives a different result than when the record was received`);
    }
    return { ok: true, text: lines.join("\n") };
  }

  /** Runs again the checks of every draft held because a check could not run, and says what became of each. */
  private async retryHeld(web: Web): Promise<string[]> {
    const lines: string[] = [];
    for (const draft of this.store.held()) {
      if (!onlyCheckErrors(draft.reasons)) continue;
      const short = `held ${shortId(draft.id)}`;
      const result = await this.admitHeld(draft.id, web);
      if (result.status === "stored") lines.push(`${short}: its checks pass now; remembered as seq ${result.seq}`);
      else if (result.status === "held") {
        for (const reason of result.reasons) lines.push(`${short} ${reason.path}: ${reason.message}`);
      } else {
        for (const issue of result.issues) lines.push(`${short} ${issue.path === "" ? "record" : issue.path}: ${issue.message}`);
      }
    }
    return lines;
  }

  /** Recomputes the chain and every hash from the files. With an id, also reports on that record. */
  verify(idText?: string): TextResult {
    this.store.refresh();
    let about: string[] = [];
    if (idText !== undefined) {
      const found = this.store.resolveId(idText);
      if ("error" in found) return { ok: false, issues: [{ path: "id", message: found.error }] };
      const { id } = found;
      const place = this.store.placeOf(id);
      const chain = place === undefined || place.node === this.store.node.id ? "" : ` in the chain of ${shortNode(place.node)}`;
      about = [`${id}`, `  received as seq ${place?.entry.seq}${chain} at ${place?.entry.received_at}`];
      const takedowns = this.store.takedownsOf(id);
      if (takedowns.some((placed) => placed.node === this.store.node.id)) {
        about.push("  taken down: the body and its evidence were removed; the hash remains");
      }
      for (const { node, entry } of takedowns.filter((placed) => placed.node !== this.store.node.id)) {
        about.push(`  taken down by node ${shortNode(node)} at ${entry.received_at}; reason: ${JSON.stringify(entry.note ?? "(none recorded)")}`);
      }
      if (takedowns.length === 0) {
        try {
          const memory = this.store.body(id);
          if (!memory) {
            about.push(chain === "" ? "  PROBLEM: the body is missing" : "  this node does not hold the body");
          } else {
            about.push("  the stored body matches the id");
            const strength = this.strengthOf(memory);
            (memory.evidence ?? []).forEach((item, i) => {
              const bytes = this.store.blob(item.sha256);
              const state =
                bytes === null
                  ? "hash only; the tree does not hold the body"
                  : sha256Hex(bytes) === item.sha256
                    ? "body held and matches its hash"
                    : "PROBLEM: the held body does not match its hash";
              about.push(`  evidence [${i}] ${strength(i)}: ${state}`);
            });
            const runs = this.runsOf(id);
            for (const index of (memory.checks ?? []).keys()) {
              const list = runs.get(index) ?? [];
              const last = list.at(-1);
              const latest = last === undefined ? "" : `; the last ran at ${last.at} and gave ${last.result.outcome}`;
              about.push(`  check [${index}]: ${list.length} run${list.length === 1 ? "" : "s"} recorded${latest}`);
            }
            if (this.groundsChanged(id)) about.push("  grounds changed: a check now gives a different result than when the record was received");
          }
        } catch (error) {
          about.push(`  PROBLEM: ${error instanceof Error ? error.message : "the body cannot be read"}`);
        }
      }
    }
    const report = this.store.verify();
    const lines = [
      report.ok ? "record book: consistent" : `record book: ${report.problems.length} PROBLEM${report.problems.length === 1 ? "" : "S"}`,
      `entries ${report.entries}; records ${report.memories}; taken down ${report.takenDown}`,
      `evidence bodies held ${report.evidence.held}; hash only ${report.evidence.hashOnly}`,
      `head ${report.head}`,
      `node ${report.node}; copies of other chains ${report.copies.chains}; records known without body ${report.withoutBody}`,
      ...report.forked.map((node) => `- MARKED: node ${node} was seen with two different histories; the evidence is in forks/`),
      ...report.problems.map((problem) => `- ${problem}`),
      ...about,
    ];
    return { ok: true, text: lines.join("\n") };
  }

  /** Every record as one line, newest first. */
  list(): string {
    const records = this.records();
    if (records.length === 0) return "[eiwa] the tree holds no records.";
    const all = this.standings(records);
    const lines = records
      .map((record) => renderL0(record.id, record.memory, all.get(record.id) ?? noStanding()))
      .reverse();
    return `${FRAME_MANY}\n${lines.join("\n")}`;
  }

  /** The counts of SPEC.md chapter 11 that can be taken without asking a model anything. */
  stats(): string {
    const records = this.records();
    const live = new Set(records.map((record) => record.id));
    let confirms = 0;
    let contradicts = 0;
    for (const { memory } of records) {
      for (const link of memory.links ?? []) {
        if (!live.has(link.target)) continue;
        if (link.rel === "confirms") confirms += 1;
        if (link.rel === "contradicts") contradicts += 1;
      }
    }
    const { recalls, empty } = this.store.recallCounts();
    return [
      `records ${records.length} (of which witness reports ${confirms + contradicts})`,
      `confirms ${confirms}; contradicts ${contradicts}`,
      `recalls ${recalls}; with nothing near ${empty}`,
      ...this.store.recallMethods(),
      `held for review ${this.store.held().length}`,
    ].join("\n");
  }

  heldList(): string {
    const drafts = this.store.held();
    if (drafts.length === 0) return "nothing is held.";
    return drafts
      .map((draft) => {
        const memory = JSON.parse(draft.body) as Memory;
        const reasons = draft.reasons.map((reason) => `  - ${reason.path}: ${reason.message}`);
        return [`${draft.id}  held ${draft.held_at}`, `  situation: ${memory.situation.join(" / ")}`, ...reasons].join("\n");
      })
      .join("\n");
  }

  private heldDraft(idText: string): { id: string } | { error: string } {
    const hex = idText.trim().toLowerCase().replace(/^m:/, "");
    if (!/^[0-9a-f]{8,64}$/.test(hex)) return { error: "an id is m: followed by at least 8 hex characters" };
    const matches = this.store.held().filter((draft) => draft.id.startsWith(`m:${hex}`));
    const only = matches[0];
    if (only === undefined) return { error: "no held draft starts like this" };
    if (matches.length > 1) return { error: "more than one held draft starts like this; give more characters" };
    return { id: only.id };
  }

  /**
   * A person looked at a held draft and lets it into the tree. Its checks run now: for the first
   * time, or again when it was held because a check could not run.
   */
  async release(idText: string): Promise<RememberResult> {
    const found = this.heldDraft(idText);
    if ("error" in found) return rejected("id", found.error);
    return this.admitHeld(found.id, this.web());
  }

  /**
   * Runs the checks of a held draft and lets it in when they all pass. A draft held only because a
   * check could not run (SPEC.md 13.13) is refused and dropped when a check fails, and stays held when
   * one still cannot run. A draft held for a person stays held whatever its checks give.
   */
  private async admitHeld(id: string, web: Web): Promise<RememberResult> {
    const draft = this.store.heldById(id);
    if (!draft || `m:${sha256Hex(draft.body)}` !== draft.id) return rejected("id", "the held draft is damaged");
    const memory = JSON.parse(draft.body) as Memory;
    this.store.refresh();
    const missing = (memory.links ?? []).filter((link) => !this.store.has(link.target));
    if (missing.length > 0) return rejected("links", "a record this draft links to is no longer in the tree");
    const blobs = new Map<string, Uint8Array>();
    for (const [sha256, encoded] of Object.entries(draft.blobs)) {
      const bytes = Buffer.from(encoded, "base64");
      if (sha256Hex(bytes) !== sha256) return rejected("id", "the evidence of the held draft is damaged");
      blobs.set(sha256, bytes);
    }
    const baseline = await this.baseline(memory, web);
    const onlyCheckError = onlyCheckErrors(draft.reasons);
    if ("issues" in baseline) {
      if (onlyCheckError) {
        this.store.dropHeld(draft.id);
        return { status: "rejected", issues: baseline.issues.map((issue) => ({ ...issue, message: `${issue.message}; the draft is dropped` })) };
      }
      return { status: "rejected", issues: baseline.issues.map((issue) => ({ ...issue, message: `${issue.message}; the draft stays held` })) };
    }
    if ("errors" in baseline) {
      if (onlyCheckError) return { status: "held", id: draft.id, reasons: baseline.errors.map((result) => checkErrorReason(result)) };
      return {
        status: "rejected",
        issues: baseline.errors.map((result) => ({
          path: `checks[${result.check}]`,
          message: `could not be run: ${describeResult(result)}; the draft stays held`,
        })),
      };
    }
    try {
      const { entry, duplicate } = this.store.append(draft.id, draft.body, blobs, this.clock(), baseline.results.map(resultJson));
      this.store.dropHeld(draft.id);
      return { status: "stored", id: draft.id, seq: entry.seq, duplicate, evidence: this.strengths(memory) };
    } catch (error) {
      if (error instanceof StoreError) return rejected("", error.message);
      throw error;
    }
  }

  discard(idText: string): TextResult {
    const found = this.heldDraft(idText);
    if ("error" in found) return { ok: false, issues: [{ path: "id", message: found.error }] };
    this.store.dropHeld(found.id);
    return { ok: true, text: `discarded ${found.id}` };
  }

  /**
   * Removes a record's body and evidence from this node. Takes the full id, because it cannot be
   * undone, and the reason, because the line travels to every node that meets this one (SPEC.md 17.6).
   */
  takedown(id: string, note: string | undefined): TextResult {
    this.store.refresh();
    if (!/^m:[0-9a-f]{64}$/.test(id)) return { ok: false, issues: [{ path: "id", message: "takedown takes the full id" }] };
    if (note === undefined || !NOTE_PATTERN.test(note)) {
      return { ok: false, issues: [{ path: "note", message: "say why, in 1 to 200 printable ASCII characters" }] };
    }
    // The reason travels to every node met later, so nothing private may be in it.
    const secrets = lintSecrets("note", note);
    if (secrets.length > 0) return { ok: false, issues: secrets.map(({ path, message }) => ({ path, message })) };
    try {
      const entry = this.store.takedown(id, this.clock(), note);
      return { ok: true, text: `taken down ${id}\nrecord book seq ${entry.seq}; the hash remains, the body and its evidence are gone` };
    } catch (error) {
      if (error instanceof StoreError) return { ok: false, issues: [{ path: "id", message: error.message }] };
      throw error;
    }
  }

  /** What is shown of a record that was taken down: that it was, by which node, when and why. */
  private takedownTrail(id: string): string {
    const lines = [FRAME, `[eiwa] ${shortId(id)} was taken down. Its hash remains in the record book.`];
    for (const { node, entry } of this.store.takedownsOf(id)) {
      const who = node === this.store.node.id ? `${shortNode(node)} (this node)` : shortNode(node);
      const reason = entry.note === undefined ? "(none recorded)" : JSON.stringify(entry.note);
      lines.push(`  taken down by node ${who} at ${entry.received_at}; reason: ${reason}`);
    }
    return lines.join("\n");
  }

  /**
   * Meets another node through its folder (SPEC.md 17.12): takes the chains and record bodies it
   * lacks, checks every body again as if it were written here, and writes the meeting into its
   * own chain. Drafts held on the other node and evidence bodies are not taken.
   */
  merge(dir: string): TextResult {
    const now = this.clock();
    let report: MergeReport;
    try {
      report = this.store.merge(dir, now, (canonical, known) => this.acceptFromPeer(canonical, known, now));
    } catch (error) {
      if (error instanceof StoreError) return { ok: false, issues: [{ path: "dir", message: error.message }] };
      throw error;
    }
    const lines = [`met ${report.peer}`];
    for (const chain of report.chains) {
      const count = `${chain.lines} line${chain.lines === 1 ? "" : "s"}`;
      lines.push(`  chain ${shortNode(chain.node)}: ${chain.status}, ${count}${chain.reason ? `; ${chain.reason}` : ""}`);
    }
    lines.push(`records taken ${report.taken.length}; refused ${report.refused.length}; body held by neither ${report.missing.length}`);
    for (const { id, reason } of report.refused) lines.push(`  refused ${shortId(id)}: ${reason}`);
    lines.push(report.meet ? `meet written as seq ${report.meet.seq}` : "no meet written: the other node's own chain was refused");
    return { ok: true, text: lines.join("\n") };
  }

  /**
   * A body from another node is checked here again (SPEC.md 17.4): that another node let it in is
   * no reason to. A body that would be held is not taken, because holding happens on the writer's
   * node. Whether quotes are in the evidence is not checked here: evidence bodies are not passed on.
   */
  private acceptFromPeer(canonical: string, known: ReadonlySet<string>, now: Date): string | null {
    let body: unknown;
    try {
      body = JSON.parse(canonical);
      if (canonicalize(body as Json) !== canonical) return "the body is not in canonical form";
    } catch {
      return "the body cannot be read as canonical JSON";
    }
    if (Buffer.byteLength(canonical) > LIMITS.bodyBytes) return `a record is limited to ${LIMITS.bodyBytes} bytes`;
    const invalid = validateMemory(body, now);
    if (invalid.length > 0) return `not a valid record: ${invalid.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`;
    const memory = body as Memory;
    if ((memory.links ?? []).some((link) => !known.has(link.target))) return "it links to a record that no chain here has received";
    const lint = lintMemory(memory);
    const rejects = lint.filter((issue) => issue.severity === "reject");
    if (rejects.length > 0) return `it does not pass the checks: ${rejects.slice(0, 3).map((issue) => `${issue.path} ${issue.rule}`).join("; ")}`;
    const holds = lint.filter((issue) => issue.severity === "hold");
    if (holds.length > 0) return `it would be held for a person here: ${holds.slice(0, 3).map((issue) => `${issue.path} ${issue.rule}`).join("; ")}`;
    return null;
  }
}

/** The rule of the hold reason for a check that could not run when the tree received the draft. */
export const CHECK_ERROR_RULE = "check-error";

function checkErrorReason(result: CheckResult): LintIssue {
  return {
    path: `checks[${result.check}]`,
    severity: "hold",
    rule: CHECK_ERROR_RULE,
    message: `could not be run: ${describeResult(result)}; the next recheck runs it again`,
  };
}

/** True when a draft is held only because checks could not run, not for a person to look at. */
function onlyCheckErrors(reasons: readonly { rule: string }[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => reason.rule === CHECK_ERROR_RULE);
}

export function formatIssues(issues: Issue[]): string {
  return issues.map((issue) => `- ${issue.path === "" ? "record" : issue.path}: ${issue.message}`).join("\n");
}

/** What a writer is told after remember or witness. */
export function describeRemember(result: RememberResult): { text: string; isError: boolean } {
  if (result.status === "rejected") {
    return { text: `not accepted\n${formatIssues(result.issues)}`, isError: true };
  }
  if (result.status === "held") {
    const why = onlyCheckErrors(result.reasons)
      ? "held because a check could not be run; it is let in if its checks pass at a later recheck, and refused if one fails"
      : "held for a person to look at";
    return {
      text: `${why}; not in the tree yet\nid ${result.id}\n${formatIssues(result.reasons)}`,
      isError: false,
    };
  }
  const lines = [
    `${result.duplicate ? "already in the tree" : "remembered"} ${result.id}`,
    `record book seq ${result.seq}`,
  ];
  if (result.evidence.length > 0) lines.push(`evidence: ${result.evidence.map((strength, i) => `[${i}] ${strength}`).join("  ")}`);
  return { text: lines.join("\n"), isError: false };
}
