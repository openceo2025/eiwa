import assert from "node:assert/strict";
import { test } from "node:test";
import { CanonicalError, canonicalize, normalizeNfc, sha256Hex } from "../src/canonical.ts";

test("sorts keys, keeps list order, drops undefined, adds no whitespace", () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, "x"], c: undefined }), '{"a":[true,null,"x"],"b":1}');
});

test("orders keys by UTF-16 code units, as in the RFC 8785 example", () => {
  const input = {
    "€": "Euro Sign",
    "\r": "Carriage Return",
    "דּ": "Hebrew Letter Dalet With Dagesh",
    "1": "One",
    "😀": "Emoji: Grinning Face",
    "\u0080": "Control",
    "ö": "Latin Small Letter O With Diaeresis",
  };
  const order = Object.values(JSON.parse(canonicalize(input)) as Record<string, string>);
  // JSON.parse puts the integer-like key "1" first whatever the text says, so compare as sets of positions.
  const text = canonicalize(input);
  const positions = [
    "Carriage Return",
    "One",
    "Control",
    "Latin Small Letter O With Diaeresis",
    "Euro Sign",
    "Emoji: Grinning Face",
    "Hebrew Letter Dalet With Dagesh",
  ].map((value) => text.indexOf(value));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal(order.length, 7);
});

test("escapes strings the way JSON.stringify does", () => {
  assert.equal(canonicalize('a"b\\c\n\u0001é'), '"a\\"b\\\\c\\n\\u0001é"');
});

test("refuses numbers that are not whole", () => {
  assert.throws(() => canonicalize(1.5), CanonicalError);
  assert.throws(() => canonicalize(Number.NaN), CanonicalError);
  assert.throws(() => canonicalize(2 ** 60), CanonicalError);
  assert.equal(canonicalize(-7), "-7");
});

test("refuses a lone surrogate", () => {
  assert.throws(() => canonicalize("\ud83d"), CanonicalError);
  assert.throws(() => canonicalize({ "\udc00": 1 }), CanonicalError);
});

test("the same content gives the same bytes whatever order it was built in", () => {
  const a = canonicalize({ situation: ["x"], surprise: 1, writer: { model: "m", harness: "h" } });
  const b = canonicalize({ writer: { harness: "h", model: "m" }, surprise: 1, situation: ["x"] });
  assert.equal(a, b);
  assert.equal(sha256Hex(a), sha256Hex(b));
});

test("sha256Hex matches the published test vector", () => {
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(new Uint8Array([0x61, 0x62, 0x63])), sha256Hex("abc"));
});

test("normalizeNfc composes characters in keys and values", () => {
  assert.deepEqual(normalizeNfc({ "é": ["café", 3, null] }), { "é": ["café", 3, null] });
});
