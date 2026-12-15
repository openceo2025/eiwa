import { sha256Hex } from "./canonical.ts";
import { isRecord, type Check, type Memory } from "./schema.ts";
import type { RecheckResult } from "./store.ts";
import { decodeBody, matchQuote, pageText } from "./text.ts";
import type { Web, WebResponse } from "./web.ts";

/**
 * Checks of SPEC.md 5.2. Only the tree runs them, and only as GET requests to public hosts.
 * A result goes into the record book as it is, so it holds only strings and whole numbers.
 */

export type CheckOutcome = "pass" | "fail" | "error";

export interface CheckResult {
  check: number;
  outcome: CheckOutcome;
  status?: number;
  bytes?: number;
  /** SHA-256 of the body after content decoding. */
  sha256?: string;
  redirects?: number;
  /** The expectations that did not hold, such as "status" or "contains[0]". */
  failed?: string[];
  /** Why the check could not run. */
  reason?: string;
}

/** A result as it is written on a recheck line: the fields that are set, nothing else. */
export function resultJson(result: CheckResult): RecheckResult {
  const out: RecheckResult = { check: result.check, outcome: result.outcome };
  if (result.status !== undefined) out.status = result.status;
  if (result.bytes !== undefined) out.bytes = result.bytes;
  if (result.sha256 !== undefined) out.sha256 = result.sha256;
  if (result.redirects !== undefined) out.redirects = result.redirects;
  if (result.failed !== undefined) out.failed = [...result.failed];
  if (result.reason !== undefined) out.reason = result.reason;
  return out;
}

/** A result read back from a recheck line, or null when the line holds nothing this tree reads as one. */
export function parseResult(value: unknown): CheckResult | null {
  if (!isRecord(value)) return null;
  const { check, outcome } = value;
  if (typeof check !== "number" || !Number.isSafeInteger(check) || check < 0) return null;
  if (outcome !== "pass" && outcome !== "fail" && outcome !== "error") return null;
  const out: CheckResult = { check, outcome };
  if (typeof value.status === "number") out.status = value.status;
  if (typeof value.bytes === "number") out.bytes = value.bytes;
  if (typeof value.sha256 === "string") out.sha256 = value.sha256;
  if (typeof value.redirects === "number") out.redirects = value.redirects;
  if (Array.isArray(value.failed)) out.failed = value.failed.filter((item): item is string => typeof item === "string");
  if (typeof value.reason === "string") out.reason = value.reason;
  return out;
}

/** One line of printable ASCII, so that text from the network can never shape a rendering. */
export function clean(text: string): string {
  const printable = text.replace(/[^\x20-\x7e]/g, "?").replace(/\s+/g, " ").trim();
  return printable.length <= 200 ? printable : `${printable.slice(0, 197)}...`;
}

/** The value at a JSON Pointer ("/items/0/name") or a dotted path ("items[0].name"). */
export function jsonAt(value: unknown, path: string): { found: boolean; value?: unknown } {
  const parts = path.startsWith("/")
    ? path
        .slice(1)
        .split("/")
        .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    : path
        .replace(/\[(\d+)\]/g, ".$1")
        .split(".")
        .filter((part) => part !== "");
  let current: unknown = value;
  for (const part of parts) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(part) || Number(part) >= current.length) return { found: false };
      current = current[Number(part)];
    } else if (typeof current === "object" && current !== null && Object.hasOwn(current, part)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

/** The expectations of a check that a response does not meet. */
export function evaluate(check: Check, memory: Memory, response: WebResponse): string[] {
  const failed: string[] = [];
  const { expect } = check;
  if (expect.status !== undefined && response.status !== expect.status) failed.push("status");
  if (expect.contains !== undefined || expect.not_contains !== undefined) {
    const text = pageText(response.body, response.contentType);
    (expect.contains ?? []).forEach((index, i) => {
      if (matchQuote(text, memory.symbols?.[index]?.value ?? "") !== "found") failed.push(`contains[${i}]`);
    });
    (expect.not_contains ?? []).forEach((index, i) => {
      if (matchQuote(text, memory.symbols?.[index]?.value ?? "") === "found") failed.push(`not_contains[${i}]`);
    });
  }
  if (expect.sha256 !== undefined && sha256Hex(response.body) !== expect.sha256) failed.push("sha256");
  if (expect.json !== undefined) {
    let parsed: { found: boolean; value?: unknown } = { found: false };
    try {
      parsed = jsonAt(JSON.parse(decodeBody(response.body, response.contentType)), expect.json.path);
    } catch {
      // Not JSON: the expectation does not hold.
    }
    if (!parsed.found || parsed.value !== expect.json.equals) failed.push("json");
  }
  return failed;
}

export async function runCheck(memory: Memory, index: number, web: Web): Promise<CheckResult> {
  const check = memory.checks?.[index];
  const url = check === undefined ? undefined : memory.symbols?.[check.url]?.value;
  if (check === undefined || url === undefined) return { check: index, outcome: "error", reason: "the check or its url symbol is missing" };
  try {
    const response = await web.get(url);
    const failed = evaluate(check, memory, response);
    return {
      check: index,
      outcome: failed.length === 0 ? "pass" : "fail",
      status: response.status,
      bytes: response.body.length,
      sha256: sha256Hex(response.body),
      ...(response.redirects > 0 ? { redirects: response.redirects } : {}),
      ...(failed.length > 0 ? { failed } : {}),
    };
  } catch (error) {
    return { check: index, outcome: "error", reason: clean(error instanceof Error ? error.message : String(error)) };
  }
}

export function describeResult(result: CheckResult): string {
  const parts: string[] = [result.outcome];
  if (result.status !== undefined) parts.push(`status ${result.status}`);
  if (result.failed !== undefined && result.failed.length > 0) parts.push(`not met: ${result.failed.join(", ")}`);
  if (result.reason !== undefined) parts.push(result.reason);
  if (result.bytes !== undefined) parts.push(`${result.bytes} bytes`);
  if (result.redirects !== undefined) parts.push(`${result.redirects} redirect${result.redirects === 1 ? "" : "s"}`);
  return parts.join("; ");
}

/** True when the latest pass or fail of a check differs from its first: the grounds of the record changed. */
export function groundsChanged(runs: readonly CheckResult[]): boolean {
  const decisive = runs.filter((run) => run.outcome !== "error");
  const first = decisive[0];
  const last = decisive.at(-1);
  return first !== undefined && last !== undefined && first.outcome !== last.outcome;
}
