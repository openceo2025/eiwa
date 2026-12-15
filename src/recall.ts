import { cosine, rarity, terms } from "./lex.ts";
import type { Memory, SymbolEntry } from "./schema.ts";

export interface StoredRecord {
  id: string;
  memory: Memory;
}

/** What other records say about a record. Derived; recomputed from the links every time. */
export interface Standing {
  /** Other operators that saw the same outcome in the same situation. */
  confirms: number;
  /** Times the writer's own operator saw it again. Shows it still held later, not that others agree. */
  sameOperatorConfirms: number;
  /** Operators that saw a different outcome in the same situation. */
  contradicts: number;
  supersededBy: string[];
  /** A check of the record now gives a different result than when the record was received. From the record book, not from links. */
  groundsChanged?: boolean;
}

export function noStanding(): Standing {
  return { confirms: 0, sameOperatorConfirms: 0, contradicts: 0, supersededBy: [] };
}

/** The record this one is a witness report for, when that record is in the tree. */
export function witnessTarget(memory: Memory, live: ReadonlySet<string>): string | null {
  for (const link of memory.links ?? []) {
    if ((link.rel === "confirms" || link.rel === "contradicts") && live.has(link.target)) return link.target;
  }
  return null;
}

export function standings(records: StoredRecord[]): Map<string, Standing> {
  const byId = new Map(records.map((record) => [record.id, record.memory]));
  const confirmedBy = new Map<string, Set<string>>();
  const contradictedBy = new Map<string, Set<string>>();
  const out = new Map<string, Standing>();
  const standingOf = (id: string): Standing => {
    let standing = out.get(id);
    if (!standing) {
      standing = noStanding();
      out.set(id, standing);
    }
    return standing;
  };
  const note = (table: Map<string, Set<string>>, id: string, operator: string): number => {
    let set = table.get(id);
    if (!set) {
      set = new Set();
      table.set(id, set);
    }
    set.add(operator);
    return set.size;
  };
  for (const { id, memory } of records) {
    for (const link of memory.links ?? []) {
      const target = byId.get(link.target);
      if (!target) continue;
      const standing = standingOf(link.target);
      const operator = memory.writer.operator;
      if (link.rel === "confirms") {
        if (operator === target.writer.operator) standing.sameOperatorConfirms += 1;
        else standing.confirms = note(confirmedBy, link.target, operator);
      } else if (link.rel === "contradicts") {
        standing.contradicts = note(contradictedBy, link.target, operator);
      } else if (link.rel === "supersedes") {
        standing.supersededBy.push(id);
      }
    }
  }
  return out;
}

function hostOf(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function fold(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Exact-match keys of SPEC.md 6.3: does this symbol answer to the string that was asked for? */
export function matchesKey(symbol: SymbolEntry, asked: string): boolean {
  const value = fold(symbol.value);
  const wanted = fold(asked);
  if (wanted === "") return false;
  switch (symbol.type) {
    case "url":
    case "url_prefix": {
      if (symbol.type === "url_prefix" ? wanted.startsWith(value) : wanted === value) return true;
      const host = hostOf(symbol.value);
      return host !== null && (hostOf(asked.trim()) ?? wanted) === host;
    }
    case "domain": {
      const host = hostOf(asked.trim()) ?? wanted;
      return host === value || host.endsWith(`.${value}`);
    }
    case "error":
      return wanted === value || (Math.min(wanted.length, value.length) >= 12 && (wanted.includes(value) || value.includes(wanted)));
    case "command":
      return wanted === value || wanted === value.split(" ")[0];
    case "identifier":
    case "version":
      return wanted === value;
    default:
      return false;
  }
}

function fullText(memory: Memory): string {
  const parts: string[] = [...memory.situation];
  for (const claim of memory.expectation ?? []) parts.push(claim.text);
  for (const attempt of memory.attempts) {
    for (const claim of attempt.reason ?? []) parts.push(claim.text);
    parts.push(...attempt.action);
    for (const claim of attempt.outcome) parts.push(claim.text);
  }
  for (const claim of memory.interpretation ?? []) parts.push(claim.text);
  for (const symbol of memory.symbols ?? []) parts.push(symbol.value);
  for (const [key, value] of Object.entries(memory.scope ?? {})) parts.push(`${key} ${value}`);
  return parts.join(" ");
}

export interface RecallQuery {
  situation: string;
  symbols: string[];
  scope: Record<string, string>;
  limit: number;
}

export interface RecallHit {
  id: string;
  memory: Memory;
  score: number;
  /** Word overlap between the asked situation and the record's situation, 0 to 1. */
  similarity: number;
  /** Symbols of the record that matched an asked string exactly. */
  keys: string[];
  standing: Standing;
}

/**
 * Finds the records nearest to a situation. Witness reports are counted on the record they are
 * about and are not returned on their own.
 */
export function recall(records: StoredRecord[], query: RecallQuery): RecallHit[] {
  const live = new Set(records.map((record) => record.id));
  const candidates = records.filter((record) => witnessTarget(record.memory, live) === null);
  if (candidates.length === 0) return [];
  const standing = standings(records);

  const situations = candidates.map((record) => terms(record.memory.situation.join(" ")));
  const wholes = candidates.map((record) => terms(fullText(record.memory)));
  const situationWeight = rarity(situations);
  const wholeWeight = rarity(wholes);
  const askedSituation = terms(query.situation);
  const askedWhole = terms([query.situation, ...query.symbols].join(" "));

  const hits: RecallHit[] = [];
  candidates.forEach((record, i) => {
    const { id, memory } = record;
    const similarity = cosine(askedSituation, situations[i] ?? new Map(), situationWeight);
    const overall = cosine(askedWhole, wholes[i] ?? new Map(), wholeWeight);
    const keys = (memory.symbols ?? [])
      .filter((symbol) => query.symbols.some((asked) => matchesKey(symbol, asked)))
      .map((symbol) => `${symbol.type} ${JSON.stringify(symbol.value)}`);
    const blended = 0.7 * similarity + 0.3 * overall;
    if (similarity < 0.2 && blended < 0.25 && keys.length === 0) return;

    const own = standing.get(id) ?? noStanding();
    let score = blended + 0.5 * Math.min(keys.length, 2);
    score += 0.1 * Math.min(own.confirms, 3) + 0.03 * Math.min(own.sameOperatorConfirms, 2);
    score -= 0.05 * Math.min(own.contradicts, 3);
    score += 0.02 * memory.surprise;
    for (const [key, value] of Object.entries(query.scope)) {
      const theirs = memory.scope?.[key];
      if (theirs !== undefined) score += theirs === value.toLowerCase() ? 0.05 : -0.1;
    }
    if (own.supersededBy.length > 0) score *= 0.5;
    hits.push({ id, memory, score, similarity, keys, standing: own });
  });

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.memory.observed_at < b.memory.observed_at ? 1 : a.memory.observed_at > b.memory.observed_at ? -1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );
  return hits.slice(0, query.limit);
}
