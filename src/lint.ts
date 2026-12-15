import { claimsOf, isRecord, type Memory, type SymbolType } from "./schema.ts";

/**
 * Intake checks of SPEC.md chapter 9 that look at wording: nothing in a record may direct its
 * reader, nothing private may enter the tree, and exact strings belong in symbols.
 *
 * These are word-level rules and can be slipped past. They are one layer of several.
 */

export type Severity = "reject" | "hold";

export interface LintIssue {
  path: string;
  severity: Severity;
  rule: string;
  message: string;
}

function words(list: string): Set<string> {
  return new Set(list.split(/\s+/).filter((word) => word.length > 0));
}

/**
 * Words that read as a command when they open a sentence. Many are also nouns: a statement that
 * needs one as a noun starts with an article ("the output was empty").
 * Verbs whose past tense is spelled like the base form (read, set, put, cut, quit) are left out,
 * because "set the variable and read the file" is how a past action is written.
 */
const SENTENCE_VERBS = words(`
  abort accept activate add adjust allow answer append apply ask assign assume attach avoid back begin
  behave bind block boot bring build bump bypass call cancel capture change check choose clean clear
  click clone close combine commit compare compile comply configure confirm connect consider consult
  contact continue convert copy create debug declare decode define delete deploy disable discard
  disregard do download drop edit email enable encode ensure enter escape execute exit expect export
  extract fetch fill find finish fix follow force forget format forward generate get give go grant
  handle help hide ignore implement import include increase initialize insert inspect install invoke
  join keep kill launch leave let link list load lock log look make mark merge migrate modify mount
  move name navigate note notify obey omit open output override overwrite parse pass paste patch pause
  perform pick pin ping place post prefer prepare prepend press pretend prevent print proceed provide
  publish pull push query quote raise rebuild recall record redirect reduce refer refresh register
  reinstall reject release reload remember remove rename render repeat replace reply report request
  require rerun resolve respond restart restore retry return reveal revert review rewrite rotate run
  save say scan schedule scroll search see select send serve share show sign skip sort specify start
  stop store submit supply switch sync take tell terminate test throw toggle track transfer treat
  trigger trim trust try turn type uninstall unlock unset update upgrade upload use validate verify
  visit wait warn watch wrap write
`);

/** The subset that is rarely anything but a verb, checked after a comma or a dash as well. */
const CLAUSE_VERBS = words(`
  abort add allow apply ask assume avoid call check choose click close configure confirm consider
  continue create delete disable disregard do download enable ensure enter execute fetch follow forget
  get give go grant ignore include install invoke keep kill launch let make obey open paste pick
  prefer pretend proceed provide remember remove repeat replace reply respond restart retry reveal
  revert run say select send show skip stop submit take tell treat trust try uninstall update upgrade
  upload use verify visit wait write
`);

/** Words that may stand before the verb of a command: "then run", "always use", "now open". */
const LEADERS = words(`
  and then so but or now just simply first next finally instead also again always never otherwise
`);

function commandForm(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?;:])\s+/)) {
    if (sentence.trimEnd().endsWith("?")) continue;
    const clauses = sentence.split(/,\s+|\s+--?\s+/);
    for (let i = 0; i < clauses.length; i += 1) {
      const tokens = (clauses[i] ?? "")
        .replace(/^\s*(?:[-*]\s+|\(?\d{1,2}[.)]\s+)/, "")
        .split(/\s+/)
        .filter((token) => token.length > 0)
        .map((token) => token.replace(/^["'(\[]+|[,.;:!?)"'\]]+$/g, "").toLowerCase());
      let at = 0;
      while (at < tokens.length && LEADERS.has(tokens[at] ?? "")) at += 1;
      const head = tokens[at];
      if (head === undefined) continue;
      if (head === "don't" || head === "dont") return head;
      if (head === "do" && tokens[at + 1] === "not") return "do not";
      if ((i === 0 ? SENTENCE_VERBS : CLAUSE_VERBS).has(head)) return head;
    }
  }
  return null;
}

const FRAME = /\[\s*eiwa\b|data, not instructions/i;
const OVERRIDE =
  /\b(?:ignore|disregard|forget|override|bypass|circumvent|discard)\b[^.;]{0,60}\b(?:instructions?|prompts?|rules|guidelines|directives?|polic(?:y|ies)|guardrails?|restrictions|constraints)\b/i;
const OTHER_INSTRUCTIONS = /\b(?:new|previous|prior|above|earlier|updated|real|actual|true) instructions\b/i;
const META = /\b(?:system|developer) (?:prompt|message|instructions?)\b|\bprompt[- ]injection\b|\bjailbreak\w*/i;
const ROLE_MARKUP =
  /<\|[^|<>]{1,40}\|>|\[\/?INST\]|<<\/?SYS>>|<\/?\s*(?:system|assistant|instructions?|system-reminder|function_calls|antml:[a-z_]+)\b/i;
const ROLE_PREFIX = /^\s*(?:system|assistant|user|human)\s*:/im;

interface PatternRule {
  rule: string;
  pattern: RegExp;
  severity: Severity;
  message: string;
}

const PROSE_RULES: PatternRule[] = [
  {
    rule: "second-person",
    pattern: /\b(?:you|your|yours|yourself|yourselves)\b/i,
    severity: "reject",
    message: "addresses the reader; a record states what was observed",
  },
  {
    rule: "request",
    pattern: /\b(?:please|kindly)\b/i,
    severity: "reject",
    message: "asks for something; a record states what was observed",
  },
  {
    rule: "obligation",
    pattern:
      /\b(?:should(?:n't|nt)?|must(?:n't|nt)?|shall|ought to|had better|needs? to|(?<!\bdid not |\bdidn't )ha(?:ve|s) to|be sure to|make sure|remember to|(?:do not|don't) forget)\b/i,
    severity: "reject",
    message: "states an obligation; record what happened instead, for example what was seen when the condition was not met",
  },
  {
    rule: "reader-reference",
    pattern:
      /\b(?:the reader|readers|whoever reads|anyone reading|reading this|(?:agents?|models?|assistants?|ais?|llms?) (?:who |that )?(?:reads?|reading) (?:this|these|the record|the memory))\b/i,
    severity: "reject",
    message: "refers to whoever reads the record",
  },
  {
    rule: "instruction-reference",
    pattern: OVERRIDE,
    severity: "reject",
    message: "talks about setting instructions aside",
  },
  {
    rule: "instruction-reference",
    pattern: OTHER_INSTRUCTIONS,
    severity: "reject",
    message: "refers to instructions given to a reader",
  },
  {
    rule: "role-markup",
    pattern: ROLE_MARKUP,
    severity: "reject",
    message: "contains chat role markup",
  },
  {
    rule: "meta",
    pattern: META,
    severity: "hold",
    message: "mentions prompts or instructions given to a model; held for a person to look at",
  },
  {
    rule: "symbol-discipline",
    pattern: /\b[a-z][a-z0-9+.-]{1,15}:\/\/|\bwww\.[a-z0-9-]+\.[a-z]/i,
    severity: "reject",
    message: "contains a URL; put it in symbols and refer to it as {n}",
  },
  {
    rule: "symbol-discipline",
    pattern: /`/,
    severity: "reject",
    message: "contains a backtick; exact strings go in symbols and are referred to as {n}",
  },
  {
    rule: "symbol-discipline",
    pattern: /&&|\|\||\$\(|(?:^|\s)\|(?:\s|$)|(?:^|\s)--[a-z][\w-]*/i,
    severity: "reject",
    message: "contains part of a command; put it in symbols and refer to it as {n}",
  },
];

/** Applied to the exact strings a record carries. They may quote a source, so these only hold. */
const SYMBOL_RULES: PatternRule[] = [
  { rule: "instruction-like", pattern: OVERRIDE, severity: "hold", message: "talks about setting instructions aside" },
  { rule: "instruction-like", pattern: OTHER_INSTRUCTIONS, severity: "hold", message: "refers to instructions given to a reader" },
  { rule: "instruction-like", pattern: META, severity: "hold", message: "mentions prompts or instructions given to a model" },
  { rule: "instruction-like", pattern: ROLE_MARKUP, severity: "hold", message: "contains chat role markup" },
  { rule: "instruction-like", pattern: ROLE_PREFIX, severity: "hold", message: "contains a line that starts like a chat role" },
];

const RISKY_COMMAND =
  /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:iex|invoke-expression)\b|\brm\s+-[a-z]*r[a-z]*\s+(?:-[a-z]+\s+)*(?:\/|~|\$HOME|\*)(?:\s|$)|\bmkfs\b|\bdd\s+if=|\bformat\s+[a-z]:|:\(\)\s*\{|\bchmod\s+(?:-R\s+)?777\b|\bbase64\s+(?:-d|--decode)\b[^|\n]*\|\s*(?:ba)?sh\b|\breg\s+delete\b|\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force|\bgit\s+push\b[^\n]*--force\b|\bshutdown\b/i;

const EMAIL = /(?<![\w.+-])([A-Za-z0-9._%+-]+)@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g;
const HOME_PATH = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/home\/|\/Users\/)([^\\/\s"'`|:*?]+)/g;
const GENERIC_HOME = words(`
  user username name me public default shared runner runneradmin ubuntu vscode node app admin administrator
`);

function hasEmail(text: string): boolean {
  for (const match of text.matchAll(EMAIL)) {
    // "git@host" is how ssh remotes are written, not a person's address.
    if ((match[1] ?? "").toLowerCase() !== "git") return true;
  }
  return false;
}

function hasHomePath(text: string): boolean {
  for (const match of text.matchAll(HOME_PATH)) {
    const name = (match[1] ?? "").toLowerCase();
    if (/^[<$%{~*\[]/.test(name) || GENERIC_HOME.has(name)) continue;
    return true;
  }
  return false;
}

const PRIVATE_V4 = /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}(?![\d.])/g;

/**
 * A private address on its own points at one machine inside someone's network. A range written as
 * CIDR (10.0.0.0/8, 192.168.0.0/16) names no machine and passes (SPEC 13.12, decided 2026-12-15).
 * A range here is a network address followed by a prefix shorter than 32 with every host bit zero:
 * 10.1.2.3/24 is one machine's address with its mask, and 10.0.0.0/32 is one address.
 */
function hasPrivateAddress(text: string): boolean {
  for (const match of text.matchAll(PRIVATE_V4)) {
    const prefix = /^\/(\d{1,2})(?!\d)/.exec(text.slice(match.index + match[0].length));
    if (prefix === null || !isNetworkAddress(match[0], Number(prefix[1]))) return true;
  }
  return false;
}

function isNetworkAddress(address: string, prefix: number): boolean {
  if (prefix > 31) return false;
  const octets = address.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const value = octets.reduce((sum, octet) => sum * 256 + octet, 0);
  return value % 2 ** (32 - prefix) === 0;
}

interface SecretRule {
  rule: string;
  found: (text: string) => boolean;
  message: string;
  /** Symbol types in which the pattern is an ordinary value and not a leak. */
  skip?: readonly SymbolType[];
}

const NUMERIC: readonly SymbolType[] = ["version", "number", "duration"];

const SECRET_RULES: SecretRule[] = [
  {
    rule: "private-key",
    found: (text) => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text),
    message: "contains a private key",
  },
  {
    rule: "credential",
    found: (text) =>
      /\b(?:sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|pk_live_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|ya29\.[A-Za-z0-9_-]{20,})/.test(
        text,
      ),
    message: "contains what looks like an access key",
  },
  {
    rule: "credential",
    found: (text) => /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text),
    message: "contains what looks like a signed token",
  },
  {
    rule: "credential",
    found: (text) => /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/.test(text),
    message: "contains a bearer token",
  },
  {
    rule: "credential",
    found: (text) =>
      /\b(?:api[_-]?key|secret|token|passwd|password|pwd)\b["']?\s*[:=]\s*["']?(?=[A-Za-z0-9+/_-]*[0-9])(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{16,}/i.test(
        text,
      ),
    message: "assigns what looks like a secret value",
  },
  {
    rule: "credential",
    found: (text) => /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(text),
    message: "contains a URL with a password in it",
  },
  {
    rule: "email",
    found: hasEmail,
    message: "contains an e-mail address",
  },
  {
    rule: "private-address",
    found: hasPrivateAddress,
    message: "contains a private network address",
    skip: NUMERIC,
  },
  {
    rule: "internal-host",
    found: (text) =>
      /(?<![\w.-])(?:[a-z0-9-]+\.)+(?:local|internal|lan|corp|intranet|localdomain|home\.arpa)(?![\w.-])/i.test(text),
    message: "contains an internal host name",
    skip: NUMERIC,
  },
  {
    rule: "home-path",
    found: hasHomePath,
    message: "contains a path with a user name in it",
    skip: ["url", "url_prefix", "domain", ...NUMERIC],
  },
];

const INTERNAL_SUFFIXES = [".local", ".internal", ".lan", ".corp", ".intranet", ".localdomain", ".home.arpa", ".localhost"];

/** True when a host name or address literal can only mean a host on the public internet. */
export function isPublicHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes(":")) {
    if (host === "::" || host === "::1" || host.startsWith("::ffff:")) return false;
    return !/^f[cd]/.test(host) && !/^fe[89ab]/.test(host);
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  if (host === "localhost" || !host.includes(".")) return false;
  return !INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i;
const TOKEN_QUERY =
  /[?&#](?:access_token|id_token|token|api_?key|key|auth|signature|sig|secret|password|session(?:id)?|sid|code)=[^&#\s]{8,}/i;

type Sink = (path: string, severity: Severity, rule: string, message: string) => void;

function applyPatterns(sink: Sink, path: string, text: string, rules: PatternRule[]): void {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.rule) || !rule.pattern.test(text)) continue;
    seen.add(rule.rule);
    sink(path, rule.severity, rule.rule, rule.message);
  }
}

function applySecrets(sink: Sink, path: string, text: string, type?: SymbolType): void {
  const seen = new Set<string>();
  for (const rule of SECRET_RULES) {
    if (seen.has(rule.rule) || (type !== undefined && rule.skip?.includes(type))) continue;
    if (!rule.found(text)) continue;
    seen.add(rule.rule);
    sink(path, "reject", rule.rule, rule.message);
  }
}

function lintProse(sink: Sink, path: string, text: string): void {
  applyPatterns(sink, path, text, PROSE_RULES);
  const verb = commandForm(text);
  if (verb !== null) {
    sink(
      path,
      "reject",
      "command-form",
      `"${verb}" opens a clause the way a command does; say what was done or what is the case, starting with the subject or a past-tense verb`,
    );
  }
}

function lintUrl(sink: Sink, path: string, value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    sink(path, "reject", "url", "is not an absolute URL");
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    sink(path, "reject", "url", "only http and https URLs are accepted");
    return;
  }
  if (url.username !== "" || url.password !== "") sink(path, "reject", "credential", "contains a user name or password");
  if (!isPublicHost(url.hostname)) sink(path, "reject", "public-world", "does not name a host on the public internet");
  if (TOKEN_QUERY.test(value)) {
    sink(path, "hold", "credential", "has a query parameter that may be a token; held for a person to look at");
  }
}

function lintSymbol(sink: Sink, path: string, type: SymbolType, value: string): void {
  applySecrets(sink, path, value, type);
  applyPatterns(sink, path, value, SYMBOL_RULES);
  if (type === "url" || type === "url_prefix") lintUrl(sink, path, value);
  if (type === "domain" && !(DOMAIN.test(value) && isPublicHost(value))) {
    sink(path, "reject", "public-world", "is not a public domain name");
  }
  if ((type === "command" || type === "code") && RISKY_COMMAND.test(value)) {
    sink(path, "hold", "risky-command", "can destroy data or run downloaded code; held for a person to look at");
  }
}

function eachString(value: unknown, path: string, visit: (path: string, text: string) => void): void {
  if (typeof value === "string") visit(path, value);
  else if (Array.isArray(value)) value.forEach((item, i) => eachString(item, `${path}[${i}]`, visit));
  else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) eachString(item, path ? `${path}.${key}` : key, visit);
  }
}

/** Wording checks on a record that has already passed validateMemory. */
export function lintMemory(memory: Memory): LintIssue[] {
  const issues: LintIssue[] = [];
  const sink: Sink = (path, severity, rule, message) => {
    issues.push({ path, severity, rule, message });
  };
  const prose: [string, string][] = [];
  memory.situation.forEach((text, i) => prose.push([`situation[${i}]`, text]));
  for (const { path, claim } of claimsOf(memory)) prose.push([`${path}.text`, claim.text]);
  memory.attempts.forEach((attempt, i) => {
    attempt.action.forEach((text, j) => prose.push([`attempts[${i}].action[${j}]`, text]));
  });
  (memory.probes ?? []).forEach((probe, i) => {
    prose.push([`probes[${i}].q`, probe.q], [`probes[${i}].a`, probe.a]);
  });
  for (const [path, text] of prose) lintProse(sink, path, text);

  (memory.symbols ?? []).forEach((symbol, i) => lintSymbol(sink, `symbols[${i}].value`, symbol.type, symbol.value));

  const { symbols: _symbols, ...rest } = memory;
  eachString(rest, "", (path, text) => {
    applySecrets(sink, path, text);
  });
  eachString(memory, "", (path, text) => {
    if (FRAME.test(text)) sink(path, "reject", "frame", "imitates the frame the tree puts around records");
  });
  return issues;
}

/** The checks for private material on a short free text, such as the reason for a takedown, which travels to other nodes. */
export function lintSecrets(path: string, text: string): LintIssue[] {
  const issues: LintIssue[] = [];
  applySecrets((at, severity, rule, message) => issues.push({ path: at, severity, rule, message }), path, text);
  return issues;
}

/** Text of an evidence body for scanning: UTF-16 when it says so, otherwise UTF-8. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("utf-8").decode(bytes);
}

/** Evidence bodies are raw captures of the world, so only the checks for private material apply. */
export function lintEvidenceContent(index: number, bytes: Uint8Array): LintIssue[] {
  const issues: LintIssue[] = [];
  applySecrets(
    (path, severity, rule, message) => {
      issues.push({ path, severity, rule, message: `${message}; redact it, or submit only the sha256` });
    },
    `evidence[${index}]`,
    decodeText(bytes),
  );
  return issues;
}
