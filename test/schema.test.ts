import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTime, validateMemory } from "../src/schema.ts";
import { NOW, validBody } from "./helpers.ts";

const TARGET = `m:${"a".repeat(64)}`;

function paths(body: unknown): string[] {
  return validateMemory(body, NOW).map((issue) => issue.path);
}

test("the example of SPEC.md 14.1 is a valid record", () => {
  assert.deepEqual(validateMemory(validBody(), NOW), []);
});

test("unknown fields are refused at every level", () => {
  assert.deepEqual(paths({ ...validBody(), mood: "good" }), ["mood"]);
  const body = validBody();
  body.attempts[0].outcome[0].confidence = 1;
  body.writer.team = "x";
  assert.deepEqual(paths(body).sort(), ["attempts[0].outcome[0].confidence", "writer.team"]);
});

test("version and language are fixed", () => {
  assert.deepEqual(paths({ ...validBody(), v: "eiwa/1" }), ["v"]);
  assert.deepEqual(paths({ ...validBody(), lang: "ja" }), ["lang"]);
});

test("a claim known by running needs evidence", () => {
  const body = validBody();
  delete body.attempts[0].outcome[0].evidence;
  assert.deepEqual(paths(body), ["attempts[0].outcome[0].evidence"]);
});

test("an outcome is known only by ran or read", () => {
  const body = validBody();
  body.attempts[1].outcome[0] = { text: "the text was probably readable", known: "inferred" };
  assert.deepEqual(paths(body), ["attempts[1].outcome[0].known"]);
});

test("a claim known by reading needs a url source and a quote", () => {
  const body = validBody();
  body.attempts[1].outcome[0] = { text: "the documentation said the text loads late", known: "read", evidence: [1] };
  assert.deepEqual(paths(body), ["attempts[1].outcome[0].evidence", "attempts[1].outcome[0].text"]);

  body.symbols.push({ type: "url", value: "https://example.com/docs" }, { type: "quote", value: "The text loads late." });
  body.evidence[1].source = 2;
  body.attempts[1].outcome[0].text = "the documentation at {2} said {3}";
  assert.deepEqual(paths(body), []);
});

test("a claim that was heard needs a link", () => {
  const body = validBody();
  body.interpretation[0].known = "heard";
  assert.deepEqual(paths(body), ["interpretation[0].known"]);
  body.links = [{ rel: "derives", target: TARGET }];
  assert.deepEqual(paths(body), []);
});

test("links name a relation and a full id", () => {
  assert.deepEqual(paths({ ...validBody(), links: [{ rel: "likes", target: TARGET }] }), ["links[0].rel"]);
  assert.deepEqual(paths({ ...validBody(), links: [{ rel: "confirms", target: "m:abc" }] }), ["links[0].target"]);
});

test("placeholders refer to symbols, and braces are for nothing else", () => {
  const body = validBody();
  body.situation = ["reading the page {2}"];
  assert.deepEqual(paths(body), ["situation[0]"]);
  body.situation = ["reading the page {name}"];
  assert.deepEqual(paths(body), ["situation[0]"]);
});

test("statements are one line of printable ASCII, at most 200 characters", () => {
  for (const text of ["the café page was empty", "the page’s text was empty", "line one\nline two", "hidden​character", "x".repeat(201), "", " padded"]) {
    const body = validBody();
    body.situation = [text];
    assert.deepEqual(paths(body), ["situation[0]"], JSON.stringify(text));
  }
});

test("times are UTC, real, and not in the future", () => {
  for (const good of ["2026", "2026-09", "2026-09-15", "2026-09-15T04:12Z", "2026-09-15T04:12:30Z", "2026-12-08"]) {
    assert.deepEqual(paths({ ...validBody(), observed_at: good }), [], good);
  }
  for (const bad of ["2026-13", "2026-02-30", "2026-9-5", "2026-09-15T04:12:30+09:00", "2026-09-15 04:12", "yesterday", "2026-12-09", "2027"]) {
    assert.deepEqual(paths({ ...validBody(), observed_at: bad }), ["observed_at"], bad);
  }
  assert.equal(parseTime("2026-09")?.toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(parseTime("2026-02-30"), null);
});

test("symbols carry exact strings, but nothing invisible", () => {
  const withSymbol = (type: string, value: string): string[] => {
    const body = validBody();
    body.symbols.push({ type, value });
    return paths(body);
  };
  assert.deepEqual(withSymbol("quote", "first line\nsecond line\twith a tab"), []);
  assert.deepEqual(withSymbol("identifier", "日本語の名前"), []);
  assert.deepEqual(withSymbol("error", "two\nlines"), ["symbols[2].value"]);
  assert.deepEqual(withSymbol("quote", "zero​width"), ["symbols[2].value"]);
  assert.deepEqual(withSymbol("quote", "right‮to left"), ["symbols[2].value"]);
  assert.deepEqual(withSymbol("quote", "café"), ["symbols[2].value"]);
  assert.deepEqual(withSymbol("quote", "x".repeat(301)), ["symbols[2].value"]);
  assert.deepEqual(withSymbol("spell", "x"), ["symbols[2].type"]);
});

test("evidence carries a well-formed hash and a known kind", () => {
  const body = validBody();
  body.evidence[0].sha256 = "ABC";
  body.evidence[1].kind = "rumour";
  assert.deepEqual(paths(body), ["evidence[0].sha256", "evidence[1].kind"]);
});

test("an evidence source is a url, domain or command symbol", () => {
  const body = validBody();
  body.evidence[0].source = 0;
  assert.deepEqual(paths(body), []);
  body.evidence[0].source = 1;
  assert.deepEqual(paths(body), ["evidence[0].source"]);
});

test("sizes and enumerations are enforced", () => {
  assert.deepEqual(paths({ ...validBody(), surprise: 4 }), ["surprise"]);
  assert.deepEqual(paths({ ...validBody(), surprise: 1.5 }), ["surprise"]);
  assert.deepEqual(paths({ ...validBody(), attempts: [] }), ["attempts"]);
  assert.deepEqual(paths({ ...validBody(), situation: [] }), ["situation"]);
  assert.deepEqual(paths({ ...validBody(), scope: { OS: "windows-11" } }), ["scope.OS"]);
  assert.deepEqual(paths({ ...validBody(), scope: { os: "Windows 11" } }), ["scope.os"]);
  const body = validBody();
  body.writer.model = "claude opus";
  body.attempts[0].result = "meh";
  assert.deepEqual(paths(body).sort(), ["attempts[0].result", "writer.model"]);
});

test("checks are fetches of a url symbol with at least one expectation", () => {
  const body = validBody();
  body.symbols.push({ type: "url", value: "https://example.com/status" }, { type: "quote", value: "all systems operational" });
  body.checks = [{ op: "fetch", url: 2, expect: { status: 200, contains: [3] } }];
  assert.deepEqual(paths(body), []);
  body.checks = [{ op: "run", url: 0, expect: {} }];
  assert.deepEqual(paths(body), ["checks[0].op", "checks[0].url", "checks[0].expect"]);
  body.checks = [{ op: "fetch", url: 2, expect: { contains: [1] } }];
  assert.deepEqual(paths(body), ["checks[0].expect.contains[0]"]);
});

test("anything that is not an object is refused outright", () => {
  assert.deepEqual(paths("a record"), [""]);
  assert.deepEqual(paths(null), [""]);
  assert.deepEqual(paths([]), [""]);
});
