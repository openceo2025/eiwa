export const VERSION = "eiwa/0";
export const KNOWN = ["ran", "read", "inferred", "recalled", "heard"] as const;
export const RESULTS = ["worked", "failed", "partial", "unknown"] as const;
export const SYMBOL_TYPES = [
  "url",
  "url_prefix",
  "domain",
  "command",
  "error",
  "version",
  "identifier",
  "number",
  "duration",
  "quote",
  "code",
] as const;
export const EVIDENCE_KINDS = ["page", "output", "file"] as const;
export const LINK_RELS = ["confirms", "contradicts", "supersedes", "derives"] as const;

export type Known = (typeof KNOWN)[number];
export type Result = (typeof RESULTS)[number];
export type SymbolType = (typeof SYMBOL_TYPES)[number];
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export type LinkRel = (typeof LINK_RELS)[number];

export interface Claim {
  text: string;
  known: Known;
  evidence?: number[];
}

export interface Attempt {
  reason?: Claim[];
  action: string[];
  outcome: Claim[];
  result: Result;
}

export interface SymbolEntry {
  type: SymbolType;
  value: string;
}

export interface Evidence {
  kind: EvidenceKind;
  sha256: string;
  bytes?: number;
  captured_at: string;
  captured_by: "tree" | "writer";
  source?: number;
}

export interface CheckExpect {
  status?: number;
  contains?: number[];
  not_contains?: number[];
  sha256?: string;
  json?: { path: string; equals: string | number | boolean | null };
}

export interface Check {
  op: "fetch";
  url: number;
  expect: CheckExpect;
}

export interface Probe {
  q: string;
  a: string;
}

export interface Link {
  rel: LinkRel;
  target: string;
}

export interface Writer {
  model: string;
  harness: string;
  operator: string;
}

export interface Memory {
  v: typeof VERSION;
  lang: "en";
  observed_at: string;
  writer: Writer;
  situation: string[];
  scope?: Record<string, string>;
  expectation?: Claim[];
  attempts: Attempt[];
  interpretation?: Claim[];
  surprise: number;
  symbols?: SymbolEntry[];
  evidence?: Evidence[];
  checks?: Check[];
  probes?: Probe[];
  links?: Link[];
}

/** Provisional sizes (SPEC.md chapter 13, item 8). */
export const LIMITS = {
  textChars: 200,
  symbolChars: 300,
  probeChars: 300,
  situation: 4,
  claims: 6,
  attempts: 8,
  actions: 4,
  reasons: 4,
  symbols: 24,
  evidence: 12,
  checks: 4,
  probes: 4,
  links: 8,
  scopeKeys: 12,
  bodyBytes: 16 * 1024,
} as const;

export interface Issue {
  path: string;
  message: string;
}

export const ID_PATTERN = /^m:[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[\w.:@+/-]{1,80}$/;
const SCOPE_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const SCOPE_VALUE = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
const TIME = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?Z)?)?)?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b-\u001f\u007f]/;
/** Statements are plain English: with nothing outside printable ASCII, no character in them can hide. */
const PRINTABLE_ASCII = /^[ -~]*$/;
/** Format characters, line and paragraph separators, private use: invisible when a symbol is shown. */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Co}]/u;
const SOURCE_TYPES: readonly SymbolType[] = ["url", "url_prefix", "command", "domain"];
const TOP_KEYS = [
  "v",
  "lang",
  "observed_at",
  "writer",
  "situation",
  "scope",
  "expectation",
  "attempts",
  "interpretation",
  "surprise",
  "symbols",
  "evidence",
  "checks",
  "probes",
  "links",
];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Start of the period a time string names, or null when it is not a valid eiwa time. */
export function parseTime(text: string): Date | null {
  const match = TIME.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2] ?? "01");
  const day = Number(match[3] ?? "01");
  const hour = Number(match[4] ?? "00");
  const minute = Number(match[5] ?? "00");
  const second = Number(match[6] ?? "00");
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const exact =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return exact ? date : null;
}

export function placeholders(text: string): number[] {
  return [...text.matchAll(/\{(\d+)\}/g)].map((match) => Number(match[1]));
}

/** Every claim of a record, with the path it has in the body. */
export function claimsOf(memory: Memory): { path: string; claim: Claim }[] {
  const out: { path: string; claim: Claim }[] = [];
  const add = (path: string, claims: Claim[] | undefined): void => {
    (claims ?? []).forEach((claim, i) => out.push({ path: `${path}[${i}]`, claim }));
  };
  add("expectation", memory.expectation);
  memory.attempts.forEach((attempt, i) => {
    add(`attempts[${i}].reason`, attempt.reason);
    add(`attempts[${i}].outcome`, attempt.outcome);
  });
  add("interpretation", memory.interpretation);
  return out;
}

interface Context {
  issues: Issue[];
  now: Date;
  /** Type of each symbol, or null where the symbol itself is invalid. */
  symbols: (SymbolType | null)[];
  /** Source symbol index of each evidence item, or null when it has none. */
  evidenceSource: (number | null)[];
  links: number;
}

function fail(ctx: Context, path: string, message: string): void {
  ctx.issues.push({ path, message });
}

function onlyKeys(ctx: Context, path: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(ctx, path ? `${path}.${key}` : key, "unknown field");
  }
}

function list(ctx: Context, path: string, value: unknown, min: number, max: number): unknown[] {
  if (value === undefined && min === 0) return [];
  if (!Array.isArray(value)) {
    fail(ctx, path, "must be a list");
    return [];
  }
  if (value.length < min) fail(ctx, path, `needs at least ${min} item${min === 1 ? "" : "s"}`);
  if (value.length > max) fail(ctx, path, `allows at most ${max} items`);
  return value;
}

function indexes(ctx: Context, path: string, value: unknown, limit: number, what: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    fail(ctx, path, "must be a list of indexes");
    return [];
  }
  const out: number[] = [];
  value.forEach((item, i) => {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0 && item < limit) out.push(item);
    else fail(ctx, `${path}[${i}]`, `does not refer to ${what}`);
  });
  return out;
}

function checkTime(ctx: Context, path: string, value: unknown): void {
  if (typeof value !== "string" || parseTime(value) === null) {
    fail(ctx, path, "must be a UTC time such as 2026-09-15, 2026-09 or 2026-09-15T04:12:00Z");
    return;
  }
  const start = parseTime(value);
  if (start && start.getTime() > ctx.now.getTime() + 24 * 60 * 60 * 1000) fail(ctx, path, "is in the future");
}

function checkStatement(ctx: Context, path: string, value: unknown): string | null {
  if (typeof value !== "string") {
    fail(ctx, path, "must be a string");
    return null;
  }
  if (value.length === 0 || value.length > LIMITS.textChars) {
    fail(ctx, path, `must be 1 to ${LIMITS.textChars} characters`);
  }
  if (!PRINTABLE_ASCII.test(value)) {
    fail(ctx, path, "must be one line of printable ASCII; exact or non-English strings belong in symbols");
  }
  if (value !== value.trim()) fail(ctx, path, "must not start or end with a space");
  for (const n of placeholders(value)) {
    if (n >= ctx.symbols.length) fail(ctx, path, `{${n}} does not refer to a symbol`);
  }
  if (/[{}]/.test(value.replace(/\{\d+\}/g, ""))) {
    fail(ctx, path, "braces are reserved for symbol references such as {0}");
  }
  return value;
}

function checkStatements(ctx: Context, path: string, value: unknown, min: number, max: number): void {
  list(ctx, path, value, min, max).forEach((item, i) => checkStatement(ctx, `${path}[${i}]`, item));
}

function checkClaim(ctx: Context, path: string, value: unknown, allowed: readonly Known[]): void {
  if (!isRecord(value)) {
    fail(ctx, path, "must be an object with text and known");
    return;
  }
  onlyKeys(ctx, path, value, ["text", "known", "evidence"]);
  const text = checkStatement(ctx, `${path}.text`, value.text);
  const evidence = indexes(ctx, `${path}.evidence`, value.evidence, ctx.evidenceSource.length, "an evidence item");
  const known = value.known;
  if (typeof known !== "string" || !(KNOWN as readonly string[]).includes(known)) {
    fail(ctx, `${path}.known`, `must be one of: ${KNOWN.join(", ")}`);
    return;
  }
  if (!(allowed as readonly string[]).includes(known)) {
    fail(ctx, `${path}.known`, `here it must be one of: ${allowed.join(", ")}`);
    return;
  }
  if (known === "ran" && evidence.length === 0) {
    fail(ctx, `${path}.evidence`, "a claim known by running needs evidence: the output that was observed");
  }
  if (known === "read") {
    const sourced = evidence.some((index) => {
      const source = ctx.evidenceSource[index];
      const type = typeof source === "number" ? ctx.symbols[source] : null;
      return type === "url" || type === "url_prefix";
    });
    if (!sourced) {
      fail(ctx, `${path}.evidence`, "a claim known by reading needs evidence whose source is a url symbol");
    }
    const quoted = text !== null && placeholders(text).some((n) => ctx.symbols[n] === "quote");
    if (!quoted) fail(ctx, `${path}.text`, "a claim known by reading must refer to a quote symbol, as in {2}");
  }
  if (known === "heard" && ctx.links === 0) {
    fail(ctx, `${path}.known`, "a claim heard from another record needs a link to that record");
  }
}

function checkClaims(
  ctx: Context,
  path: string,
  value: unknown,
  min: number,
  max: number,
  allowed: readonly Known[],
): void {
  list(ctx, path, value, min, max).forEach((item, i) => checkClaim(ctx, `${path}[${i}]`, item, allowed));
}

function checkWriter(ctx: Context, value: unknown): void {
  if (!isRecord(value)) {
    fail(ctx, "writer", "must be an object with model, harness and operator");
    return;
  }
  onlyKeys(ctx, "writer", value, ["model", "harness", "operator"]);
  for (const key of ["model", "harness", "operator"]) {
    const item = value[key];
    if (typeof item !== "string" || !TOKEN.test(item)) {
      fail(ctx, `writer.${key}`, "must be a short name without spaces");
    }
  }
}

function checkSymbols(ctx: Context, value: unknown): (SymbolType | null)[] {
  return list(ctx, "symbols", value, 0, LIMITS.symbols).map((item, i) => {
    const path = `symbols[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object with type and value");
      return null;
    }
    onlyKeys(ctx, path, item, ["type", "value"]);
    const type = item.type;
    const typed = typeof type === "string" && (SYMBOL_TYPES as readonly string[]).includes(type);
    if (!typed) fail(ctx, `${path}.type`, `must be one of: ${SYMBOL_TYPES.join(", ")}`);
    const text = item.value;
    if (typeof text !== "string" || text.length === 0 || text.length > LIMITS.symbolChars) {
      fail(ctx, `${path}.value`, `must be a string of 1 to ${LIMITS.symbolChars} characters`);
    } else {
      const multiline = type === "quote" || type === "code";
      if (multiline ? CONTROL_EXCEPT_NEWLINE_TAB.test(text) : CONTROL.test(text)) {
        fail(ctx, `${path}.value`, multiline ? "contains control characters" : "must be a single line");
      }
      if (INVISIBLE.test(text)) fail(ctx, `${path}.value`, "contains invisible formatting characters");
      if (!text.isWellFormed() || text !== text.normalize("NFC")) {
        fail(ctx, `${path}.value`, "must be well-formed Unicode in NFC");
      }
    }
    return typed ? (type as SymbolType) : null;
  });
}

function checkEvidence(ctx: Context, value: unknown): (number | null)[] {
  return list(ctx, "evidence", value, 0, LIMITS.evidence).map((item, i) => {
    const path = `evidence[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object");
      return null;
    }
    onlyKeys(ctx, path, item, ["kind", "sha256", "bytes", "captured_at", "captured_by", "source"]);
    if (typeof item.kind !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(item.kind)) {
      fail(ctx, `${path}.kind`, `must be one of: ${EVIDENCE_KINDS.join(", ")}`);
    }
    if (typeof item.sha256 !== "string" || !SHA256.test(item.sha256)) {
      fail(ctx, `${path}.sha256`, "must be 64 lowercase hex characters (the tree fills it in when the content is submitted)");
    }
    if (item.bytes !== undefined && !(typeof item.bytes === "number" && Number.isSafeInteger(item.bytes) && item.bytes >= 0)) {
      fail(ctx, `${path}.bytes`, "must be a whole number");
    }
    checkTime(ctx, `${path}.captured_at`, item.captured_at);
    if (item.captured_by !== "tree" && item.captured_by !== "writer") {
      fail(ctx, `${path}.captured_by`, 'must be "tree" or "writer"');
    }
    if (item.source === undefined) return null;
    const source = item.source;
    const type = typeof source === "number" && Number.isInteger(source) ? ctx.symbols[source] : undefined;
    if (type === undefined || type === null || !SOURCE_TYPES.includes(type)) {
      fail(ctx, `${path}.source`, `must refer to a symbol of type: ${SOURCE_TYPES.join(", ")}`);
      return null;
    }
    return source as number;
  });
}

function checkLinks(ctx: Context, value: unknown): number {
  let valid = 0;
  list(ctx, "links", value, 0, LIMITS.links).forEach((item, i) => {
    const path = `links[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object with rel and target");
      return;
    }
    onlyKeys(ctx, path, item, ["rel", "target"]);
    const relOk = typeof item.rel === "string" && (LINK_RELS as readonly string[]).includes(item.rel);
    const targetOk = typeof item.target === "string" && ID_PATTERN.test(item.target);
    if (!relOk) fail(ctx, `${path}.rel`, `must be one of: ${LINK_RELS.join(", ")}`);
    if (!targetOk) fail(ctx, `${path}.target`, "must be a full record id (m: followed by 64 hex characters)");
    if (relOk && targetOk) valid += 1;
  });
  return valid;
}

function checkScope(ctx: Context, value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    fail(ctx, "scope", "must be an object of key: value pairs");
    return;
  }
  const keys = Object.keys(value);
  if (keys.length > LIMITS.scopeKeys) fail(ctx, "scope", `allows at most ${LIMITS.scopeKeys} keys`);
  for (const key of keys) {
    const item = value[key];
    if (!SCOPE_KEY.test(key)) fail(ctx, `scope.${key}`, "keys are lowercase words such as os or tool_version");
    if (typeof item !== "string" || !SCOPE_VALUE.test(item)) {
      fail(ctx, `scope.${key}`, "values are lowercase tokens such as windows-11 or 5.1");
    }
  }
}

function checkAttempts(ctx: Context, value: unknown): void {
  list(ctx, "attempts", value, 1, LIMITS.attempts).forEach((item, i) => {
    const path = `attempts[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object with action, outcome and result");
      return;
    }
    onlyKeys(ctx, path, item, ["reason", "action", "outcome", "result"]);
    checkClaims(ctx, `${path}.reason`, item.reason, 0, LIMITS.reasons, KNOWN);
    checkStatements(ctx, `${path}.action`, item.action, 1, LIMITS.actions);
    checkClaims(ctx, `${path}.outcome`, item.outcome, 1, LIMITS.claims, ["ran", "read"]);
    if (typeof item.result !== "string" || !(RESULTS as readonly string[]).includes(item.result)) {
      fail(ctx, `${path}.result`, `must be one of: ${RESULTS.join(", ")}`);
    }
  });
}

function checkChecks(ctx: Context, value: unknown): void {
  list(ctx, "checks", value, 0, LIMITS.checks).forEach((item, i) => {
    const path = `checks[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object");
      return;
    }
    onlyKeys(ctx, path, item, ["op", "url", "expect"]);
    if (item.op !== "fetch") fail(ctx, `${path}.op`, 'must be "fetch"');
    const url = item.url;
    if (!(typeof url === "number" && Number.isInteger(url) && ctx.symbols[url] === "url")) {
      fail(ctx, `${path}.url`, "must refer to a symbol of type url");
    }
    const expect = item.expect;
    if (!isRecord(expect) || Object.keys(expect).length === 0) {
      fail(ctx, `${path}.expect`, "must state at least one expectation");
      return;
    }
    onlyKeys(ctx, `${path}.expect`, expect, ["status", "contains", "not_contains", "sha256", "json"]);
    const status = expect.status;
    if (status !== undefined && !(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599)) {
      fail(ctx, `${path}.expect.status`, "must be an HTTP status code");
    }
    for (const key of ["contains", "not_contains"]) {
      const picked = indexes(ctx, `${path}.expect.${key}`, expect[key], ctx.symbols.length, "a symbol");
      picked.forEach((index, j) => {
        if (ctx.symbols[index] !== "quote") fail(ctx, `${path}.expect.${key}[${j}]`, "must refer to a quote symbol");
      });
    }
    if (expect.sha256 !== undefined && !(typeof expect.sha256 === "string" && SHA256.test(expect.sha256))) {
      fail(ctx, `${path}.expect.sha256`, "must be 64 lowercase hex characters");
    }
    if (expect.json !== undefined) {
      const json = expect.json;
      const equals = isRecord(json) ? json.equals : undefined;
      const equalsOk =
        equals === null ||
        (typeof equals === "string" && equals.length <= LIMITS.textChars && PRINTABLE_ASCII.test(equals)) ||
        typeof equals === "boolean" ||
        (typeof equals === "number" && Number.isSafeInteger(equals));
      const pathOk =
        isRecord(json) &&
        typeof json.path === "string" &&
        json.path.length > 0 &&
        json.path.length <= 100 &&
        PRINTABLE_ASCII.test(json.path);
      if (!pathOk || !equalsOk) {
        fail(ctx, `${path}.expect.json`, "must be { path, equals } in printable ASCII, with a text, whole number, boolean or null value");
      }
    }
  });
}

function checkProbes(ctx: Context, value: unknown): void {
  list(ctx, "probes", value, 0, LIMITS.probes).forEach((item, i) => {
    const path = `probes[${i}]`;
    if (!isRecord(item)) {
      fail(ctx, path, "must be an object with q and a");
      return;
    }
    onlyKeys(ctx, path, item, ["q", "a"]);
    for (const key of ["q", "a"]) {
      const text = item[key];
      if (
        typeof text !== "string" ||
        text.length === 0 ||
        text.length > LIMITS.probeChars ||
        !PRINTABLE_ASCII.test(text)
      ) {
        fail(ctx, `${path}.${key}`, `must be one line of 1 to ${LIMITS.probeChars} printable ASCII characters`);
      }
    }
  });
}

/** Structural rules of SPEC.md chapters 3 to 5. An empty result means the value is a Memory. */
export function validateMemory(value: unknown, now: Date = new Date()): Issue[] {
  const ctx: Context = { issues: [], now, symbols: [], evidenceSource: [], links: 0 };
  if (!isRecord(value)) {
    fail(ctx, "", "a record must be a JSON object");
    return ctx.issues;
  }
  onlyKeys(ctx, "", value, TOP_KEYS);
  if (value.v !== VERSION) fail(ctx, "v", `must be "${VERSION}"`);
  if (value.lang !== "en") fail(ctx, "lang", 'must be "en"');
  checkTime(ctx, "observed_at", value.observed_at);
  checkWriter(ctx, value.writer);
  ctx.symbols = checkSymbols(ctx, value.symbols);
  ctx.evidenceSource = checkEvidence(ctx, value.evidence);
  ctx.links = checkLinks(ctx, value.links);
  checkStatements(ctx, "situation", value.situation, 1, LIMITS.situation);
  checkScope(ctx, value.scope);
  checkClaims(ctx, "expectation", value.expectation, 0, LIMITS.claims, KNOWN);
  checkAttempts(ctx, value.attempts);
  checkClaims(ctx, "interpretation", value.interpretation, 0, LIMITS.claims, KNOWN);
  const surprise = value.surprise;
  if (!(typeof surprise === "number" && Number.isInteger(surprise) && surprise >= 0 && surprise <= 3)) {
    fail(ctx, "surprise", "must be 0, 1, 2 or 3");
  }
  checkChecks(ctx, value.checks);
  checkProbes(ctx, value.probes);
  return ctx.issues;
}
