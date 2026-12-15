/**
 * robots.txt as RFC 9309 defines it: the group for the most specific matching product token,
 * otherwise the group for "*", and within it the longest matching rule, allow winning ties.
 */

export const PRODUCT_TOKEN = "eiwa";

interface Rule {
  allow: boolean;
  /** Length of the pattern, after percent-encoding; the longest match wins. */
  length: number;
  /** The pattern cut at each "*". */
  parts: string[];
  /** The pattern ended in "$": the path must end where it does. */
  anchored: boolean;
}

function rule(allow: boolean, pattern: string): Rule {
  const anchored = pattern.endsWith("$");
  return { allow, length: pattern.length, parts: (anchored ? pattern.slice(0, -1) : pattern).split("*"), anchored };
}

/**
 * Whether a rule matches a path. Taking the leftmost place for each part between the "*"s is
 * enough for patterns with no other wildcard, and keeps the time linear for any pattern a site writes.
 */
function matches(rule: Rule, path: string): boolean {
  const [first = "", ...rest] = rule.parts;
  if (!path.startsWith(first)) return false;
  let at = first.length;
  if (rest.length === 0) return !rule.anchored || at === path.length;
  const last = rest.pop() ?? "";
  for (const part of rest) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  if (!rule.anchored) return path.indexOf(last, at) >= 0;
  return path.length - last.length >= at && path.endsWith(last);
}

/** Percent-encodes what RFC 9309 compares in encoded form, so that "/a b" and "/a%20b" match alike. */
function normalizePath(path: string): string {
  return path.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase()).replace(/[^\x21-\x7e]/g, (char) => encodeURIComponent(char));
}

export function parseRobots(text: string, agent: string = PRODUCT_TOKEN): (path: string) => boolean {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf("#");
    const line = (hash < 0 ? raw : raw.slice(0, hash)).trim();
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!lastWasAgent || current === null) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current !== null) {
      lastWasAgent = false;
      if (value !== "") current.rules.push(rule(key === "allow", normalizePath(value)));
    } else {
      lastWasAgent = false;
    }
  }
  const token = agent.toLowerCase();
  const own = groups.filter((group) => group.agents.includes(token));
  const chosen = own.length > 0 ? own : groups.filter((group) => group.agents.includes("*"));
  const rules = chosen.flatMap((group) => group.rules);

  return (path: string) => {
    const target = normalizePath(path === "" ? "/" : path);
    if (target === "/robots.txt") return true;
    let best: Rule | null = null;
    for (const candidate of rules) {
      if (!matches(candidate, target)) continue;
      if (
        best === null ||
        candidate.length > best.length ||
        (candidate.length === best.length && candidate.allow && !best.allow)
      ) {
        best = candidate;
      }
    }
    return best === null || best.allow;
  };
}
