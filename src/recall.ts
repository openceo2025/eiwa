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

/** How nearness was measured: by the reference model's vectors, or by words (lex/0, the stand-in kept as the baseline). */
export type RecallMethod = "meaning" | "lex/0";

/**
 * Below this cosine between a question and a record's situation, the record is not near
 * (provisional, 2026-12-15). Measured with lab/reference-model/query-scores.mjs on 24 situations:
 * a question and the record of its own situation 0.70 to 0.88; the nearest record of another
 * situation 0.62 to 0.74; questions about things no record is about at most 0.63.
 */
export const MEANING_NEAR = 0.66;
/** The cosine that counts as no likeness at all, and the span that counts as full likeness, for the score. */
const MEANING_FLOOR = 0.6;
const MEANING_SPAN = 0.2;

export interface RecallHit {
  id: string;
  memory: Memory;
  score: number;
  /** By meaning: the cosine between the question and the record's situation. By words: word overlap, 0 to 1. */
  similarity: number;
  /** Symbols of the record that matched an asked string exactly. */
  keys: string[];
  standing: Standing;
}

/** The records recall can return: witness reports are counted on the record they are about and are not returned on their own. */
export function recallCandidates(records: StoredRecord[]): StoredRecord[] {
  const live = new Set(records.map((record) => record.id));
  return records.filter((record) => witnessTarget(record.memory, live) === null);
}

/**
 * Finds the records nearest to a situation.
 *
 * With `meaning` (the cosine between the question and each candidate's situation, by the reference
 * model), nearness is by meaning; without it, by words (lex/0). Exact keys (SPEC.md 6.3), standing
 * and scope count the same way in both.
 *
 * By meaning, every candidate is compared, so the near branches are always seen together (SPEC.md
 * 6.2). When the dictionary gives addresses, the candidates will be narrowed by the address
 * prefix, and the neighbouring prefixes have to stay in (docs/reference-model-candidates.md 9.7).
 */
export function recall(records: StoredRecord[], query: RecallQuery, meaning?: ReadonlyMap<string, number>): RecallHit[] {
  const candidates = recallCandidates(records);
  if (candidates.length === 0) return [];
  if (meaning !== undefined) return byMeaning(records, candidates, query, meaning);
  const situations = candidates.map((record) => terms(record.memory.situation.join(" ")));
  const wholes = candidates.map((record) => terms(fullText(record.memory)));
  const situationWeight = rarity(situations);
  const wholeWeight = rarity(wholes);
  const askedSituation = terms(query.situation);
  const askedWhole = terms([query.situation, ...query.symbols].join(" "));

  const found: Found[] = [];
  candidates.forEach((record, i) => {
    const similarity = cosine(askedSituation, situations[i] ?? new Map(), situationWeight);
    const overall = cosine(askedWhole, wholes[i] ?? new Map(), wholeWeight);
    const keys = keysOf(record.memory, query);
    const blended = 0.7 * similarity + 0.3 * overall;
    if (similarity < 0.2 && blended < 0.25 && keys.length === 0) return;
    found.push({ record, similarity, base: blended, keys });
  });
  return rank(records, found, query);
}

interface Found {
  record: StoredRecord;
  similarity: number;
  /** Likeness on a scale where 0 is none and about 1 is the same situation. */
  base: number;
  keys: string[];
}

function keysOf(memory: Memory, query: RecallQuery): string[] {
  return (memory.symbols ?? [])
    .filter((symbol) => query.symbols.some((asked) => matchesKey(symbol, asked)))
    .map((symbol) => `${symbol.type} ${JSON.stringify(symbol.value)}`);
}

function byMeaning(records: StoredRecord[], candidates: StoredRecord[], query: RecallQuery, meaning: ReadonlyMap<string, number>): RecallHit[] {
  const found: Found[] = [];
  for (const record of candidates) {
    const similarity = meaning.get(record.id);
    const keys = keysOf(record.memory, query);
    if ((similarity === undefined || similarity < MEANING_NEAR) && keys.length === 0) continue;
    const base = similarity === undefined ? 0 : Math.max(0, (similarity - MEANING_FLOOR) / MEANING_SPAN);
    found.push({ record, similarity: similarity ?? 0, base, keys });
  }
  return rank(records, found, query);
}

/** Exact keys, standing and scope on top of the likeness, then the best first. */
function rank(records: StoredRecord[], found: Found[], query: RecallQuery): RecallHit[] {
  const standing = standings(records);
  const hits: RecallHit[] = found.map(({ record, similarity, base, keys }) => {
    const { id, memory } = record;
    const own = standing.get(id) ?? noStanding();
    let score = base + 0.5 * Math.min(keys.length, 2);
    score += 0.1 * Math.min(own.confirms, 3) + 0.03 * Math.min(own.sameOperatorConfirms, 2);
    score -= 0.05 * Math.min(own.contradicts, 3);
    score += 0.02 * memory.surprise;
    for (const [key, value] of Object.entries(query.scope)) {
      const theirs = memory.scope?.[key];
      if (theirs !== undefined) score += theirs === value.toLowerCase() ? 0.05 : -0.1;
    }
    if (own.supersededBy.length > 0) score *= 0.5;
    return { id, memory, score, similarity, keys, standing: own };
  });

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.memory.observed_at < b.memory.observed_at ? 1 : a.memory.observed_at > b.memory.observed_at ? -1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );
  return hits.slice(0, query.limit);
}
