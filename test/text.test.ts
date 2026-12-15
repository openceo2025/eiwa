import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, groundsChanged, jsonAt, parseResult, resultJson, type CheckResult } from "../src/checks.ts";
import { parseRobots } from "../src/robots.ts";
import type { Check } from "../src/schema.ts";
import { decodeBody, decodeEntities, htmlToText, matchQuote, pageText } from "../src/text.ts";
import type { WebResponse } from "../src/web.ts";
import { asMemory, validBody } from "./helpers.ts";

test("robots.txt rules follow RFC 9309", () => {
  const allows = parseRobots(
    [
      "# comment",
      "User-agent: *",
      "Disallow: /example/",
      "Allow: /example/allowed.gif",
      "Disallow: /*.pdf$",
      "Disallow: /a*b",
      "Disallow: /q?x= # a comment after the rule",
      "Allow: /folder",
      "Disallow: /folder",
      "Disallow: /café",
      "Disallow: /enc%3cd",
    ].join("\n"),
  );
  assert.equal(allows("/"), true);
  assert.equal(allows("/example/page"), false);
  assert.equal(allows("/example/allowed.gif"), true);
  assert.equal(allows("/docs/file.pdf"), false);
  assert.equal(allows("/docs/file.pdf?download=1"), true);
  assert.equal(allows("/axxb"), false);
  assert.equal(allows("/ab"), false);
  assert.equal(allows("/a"), true);
  assert.equal(allows("/q?x=1"), false);
  assert.equal(allows("/folder/page"), true, "allow wins a tie");
  assert.equal(allows("/caf%C3%A9"), false);
  assert.equal(allows("/enc%3Cd"), false);
  assert.equal(allows("/robots.txt"), true);
});

test("robots.txt groups: the own product token first, consecutive agents share a group", () => {
  const text = "User-agent: other\nUser-Agent: EIWA\nDisallow: /x\n\nUser-agent: *\nDisallow: /\n";
  assert.equal(parseRobots(text)("/x/1"), false);
  assert.equal(parseRobots(text)("/y"), true);
  assert.equal(parseRobots(text, "someone-else")("/y"), false);
  assert.equal(parseRobots("User-agent: *\nDisallow:\n")("/anything"), true);
  assert.equal(parseRobots("User-agent: somebot\nDisallow: /\n")("/anything"), true);
  assert.equal(parseRobots("User-agent: *\nDisallow: /\n")("/robots.txt"), true);
  // Rules of two groups for the same agent are combined.
  const split = parseRobots("User-agent: *\nDisallow: /a\n\nUser-agent: *\nDisallow: /b\n");
  assert.equal(split("/a"), false);
  assert.equal(split("/b"), false);
});

test("a pattern with many wildcards is matched quickly", () => {
  const started = Date.now();
  const allows = parseRobots(`User-agent: *\nDisallow: /${"*a".repeat(2_000)}*b\n`);
  assert.equal(allows(`/${"a".repeat(300)}`), true);
  assert.ok(Date.now() - started < 1_000);
});

test("the text of a page leaves out markup, scripts and styles", () => {
  const html = [
    "<!doctype html><html><head><title>net | Node.js</title>",
    '<script>var hidden = "<p>not text</p>";</script><style>p { color: red }</style></head>',
    "<body><h2>net.connect()</h2><p>The <code>lookup</code> option&nbsp;is <em>called</em> with <code>all</code>.</p>",
    "<!-- a comment --><p>A &lt;b&gt; &amp; &#x27;q&#39; &mdash; &unknown; 5 < 6</p></body></html>",
  ].join("\n");
  assert.equal(
    pageText(Buffer.from(html), "text/html"),
    "net | Node.js net.connect() The lookup option is called with all. A <b> & 'q' — &unknown; 5 < 6",
  );
  assert.equal(decodeEntities("&#0; &#x110000; &#xD800;"), "� � �");
  // Markup left open drops the rest instead of taking long.
  assert.equal(htmlToText("before<script>never closed"), "before ");
  assert.equal(htmlToText("before<!-- never closed"), "before ");
  const started = Date.now();
  htmlToText("<a ".repeat(100_000));
  htmlToText("<script>".repeat(100_000));
  assert.ok(Date.now() - started < 1_000);
});

test("bodies are decoded with the character set they declare", () => {
  assert.equal(decodeBody(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "text/plain; charset=iso-8859-1"), "café");
  const sjis = Buffer.concat([Buffer.from('<html><head><meta charset="shift_jis"></head><body>'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from("</body></html>")]);
  assert.equal(pageText(sjis, "text/html"), "日本");
  assert.equal(decodeBody(Buffer.from([0xef, 0xbb, 0xbf, 0x61])), "a");
  assert.equal(pageText(Buffer.from('{"a": "<b>"}'), "application/json"), '{"a": "<b>"}');
});

test("a quote is found exactly, or reported as differing only in punctuation", () => {
  const text = pageText(Buffer.from("<p>He said “hello” — twice…</p>"), "text/html");
  assert.equal(matchQuote(text, "He said “hello” — twice"), "found");
  assert.equal(matchQuote(text, 'He said "hello" - twice...'), "punctuation");
  assert.equal(matchQuote(text, "He said goodbye"), "missing");
  assert.equal(matchQuote(text, "   "), "missing");
});

test("a JSON value is found by pointer or by dotted path", () => {
  const value = { items: [{ name: "a/b", n: 1 }], "x~y": true };
  assert.deepEqual(jsonAt(value, "/items/0/name"), { found: true, value: "a/b" });
  assert.deepEqual(jsonAt(value, "items[0].n"), { found: true, value: 1 });
  assert.deepEqual(jsonAt(value, "/x~0y"), { found: true, value: true });
  assert.deepEqual(jsonAt(value, "/items/1"), { found: false });
  assert.deepEqual(jsonAt(value, "/items/01"), { found: false });
  assert.deepEqual(jsonAt(value, "items.length"), { found: false });
  assert.deepEqual(jsonAt(value, "/constructor"), { found: false });
});

test("a check compares a response with what it expects", () => {
  const body = validBody();
  body.symbols = [
    { type: "url", value: "https://example.org/data.json" },
    { type: "quote", value: "stable" },
    { type: "quote", value: "deprecated" },
  ];
  const memory = asMemory(body);
  const json = Buffer.from('{"status": "stable", "version": 3}');
  const response: WebResponse = { requested: "", url: "", status: 200, contentType: "application/json", body: json, redirects: 0 };
  const check = (expect: Check["expect"]): string[] => evaluate({ op: "fetch", url: 0, expect }, memory, response);
  assert.deepEqual(check({ status: 200, contains: [1], not_contains: [2], json: { path: "/version", equals: 3 } }), []);
  assert.deepEqual(check({ status: 404, contains: [2], not_contains: [1], json: { path: "version", equals: "3" } }), [
    "status",
    "contains[0]",
    "not_contains[0]",
    "json",
  ]);
  assert.deepEqual(check({ sha256: "0".repeat(64) }), ["sha256"]);
});

test("grounds change when the latest pass or fail differs from the first", () => {
  const runs = (...outcomes: CheckResult["outcome"][]): CheckResult[] => outcomes.map((outcome) => ({ check: 0, outcome }));
  assert.equal(groundsChanged(runs("pass")), false);
  assert.equal(groundsChanged(runs("pass", "fail")), true);
  assert.equal(groundsChanged(runs("pass", "error")), false, "a site that is down says nothing about the record");
  assert.equal(groundsChanged(runs("pass", "fail", "error")), true);
  assert.equal(groundsChanged(runs("pass", "fail", "pass")), false);
  const result: CheckResult = { check: 1, outcome: "fail", status: 200, bytes: 10, sha256: "a".repeat(64), failed: ["contains[0]"] };
  assert.deepEqual(parseResult(resultJson(result)), result);
  assert.equal(parseResult({ check: -1, outcome: "pass" }), null);
  assert.equal(parseResult({ check: 0, outcome: "maybe" }), null);
  assert.equal(parseResult("pass"), null);
});
