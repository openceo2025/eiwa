/**
 * Text of a fetched or submitted body, as a reader of the page would see it: decoded with the
 * right character set and, for HTML, without markup. Quotes and checks are matched against this.
 */

export function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function charsetOf(contentType: string | null): string | null {
  const match = /;\s*charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType ?? "");
  return match?.[1] ?? null;
}

function sniffMetaCharset(bytes: Uint8Array): string | null {
  const head = Buffer.from(bytes.subarray(0, 2048)).toString("latin1");
  const direct = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return direct?.[1] ?? null;
}

function decodeWith(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return null;
  }
}

/** Bytes to text: a byte order mark first, then the declared character set, then UTF-8. */
export function decodeBody(bytes: Uint8Array, contentType: string | null = null): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  const declared = charsetOf(contentType) ?? (looksLikeHtml(contentType, bytes) ? sniffMetaCharset(bytes) : null);
  return (declared === null ? null : decodeWith(declared, bytes)) ?? new TextDecoder("utf-8").decode(bytes);
}

function looksLikeHtml(contentType: string | null, bytes: Uint8Array): boolean {
  if (contentType !== null) return /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
  const start = Buffer.from(bytes.subarray(0, 512)).toString("latin1").trimStart().toLowerCase();
  return start.startsWith("<!doctype html") || start.startsWith("<html");
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "­",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  plusmn: "±",
  times: "×",
  divide: "÷",
  sect: "§",
  para: "¶",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  le: "≤",
  ge: "≥",
  ne: "≠",
  minus: "−",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  zwj: "‍",
  zwnj: "‌",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
    }
    return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Elements that run inside a line of text: removing their tags must not split the words around them. */
const INLINE = new Set(
  `a abbr b bdi bdo cite code data del dfn em font i ins kbd mark q s samp small span strong sub sup time tt u var wbr`.split(" "),
);

/** Elements whose content is not text a reader sees. */
const HIDDEN = ["script", "style", "template"];

/**
 * The text of an HTML document. One pass from left to right, so that a page cannot make it slow
 * with markup that never closes; what is left open at the end is dropped.
 */
export function htmlToText(html: string): string {
  // Lowercasing only ASCII keeps every index the same as in the original.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      out.push(html.slice(at));
      break;
    }
    out.push(html.slice(at, open));
    const skipTo = (marker: string, from: number): number => {
      const found = lower.indexOf(marker, from);
      return found < 0 ? -1 : found + marker.length;
    };
    let next: number;
    if (lower.startsWith("<!--", open)) {
      next = skipTo("-->", open + 4);
      out.push(" ");
    } else if (lower.startsWith("<![cdata[", open)) {
      next = skipTo("]]>", open + 9);
      out.push(" ");
    } else if (lower[open + 1] === "!" || lower[open + 1] === "?") {
      next = skipTo(">", open + 2);
      out.push(" ");
    } else {
      const name = /^<\/?([a-z][a-z0-9-]*)/.exec(lower.slice(open, open + 40))?.[1];
      if (name === undefined) {
        // A "<" that starts no tag is text.
        out.push("<");
        at = open + 1;
        continue;
      }
      const end = skipTo(">", open + 1);
      const closing = lower[open + 1] === "/";
      if (!closing && HIDDEN.includes(name) && end >= 0) {
        const close = lower.indexOf(`</${name}`, end);
        next = close < 0 ? -1 : skipTo(">", close);
      } else {
        next = end;
      }
      out.push(INLINE.has(name) ? "" : " ");
    }
    if (next < 0) break;
    at = next;
  }
  return decodeEntities(out.join(""));
}

/** What the page says, in one line: decoded, without markup, in NFC, with whitespace collapsed. */
export function pageText(bytes: Uint8Array, contentType: string | null = null): string {
  const text = decodeBody(bytes, contentType);
  const visible = looksLikeHtml(contentType, bytes) ? htmlToText(text) : text;
  return squash(visible.normalize("NFC"));
}

function loose(text: string): string {
  return text
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[­​-‍⁠﻿]/g, "");
}

export type QuoteMatch = "found" | "punctuation" | "missing";

/** Whether the exact quote appears in a page text; "punctuation" when it would with plain quotes and dashes. */
export function matchQuote(text: string, quote: string): QuoteMatch {
  const wanted = squash(quote.normalize("NFC"));
  if (wanted === "") return "missing";
  if (text.includes(wanted)) return "found";
  return squash(loose(text)).includes(squash(loose(wanted))) ? "punctuation" : "missing";
}
