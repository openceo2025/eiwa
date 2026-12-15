import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };

export class CanonicalError extends Error {}

/**
 * RFC 8785 (JSON Canonicalization Scheme), restricted to what an eiwa record may hold:
 * numbers must be safe integers, so none of the float formatting rules apply.
 */
export function canonicalize(value: Json): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new CanonicalError(`not a safe integer: ${value}`);
    return String(value);
  }
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const parts: string[] = [];
    // The default sort compares UTF-16 code units, which is the order RFC 8785 asks for.
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${quote(key)}:${canonicalize(item)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new CanonicalError(`unsupported value of type ${typeof value}`);
}

function quote(text: string): string {
  if (!text.isWellFormed()) throw new CanonicalError("string contains a lone surrogate");
  return JSON.stringify(text);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Returns a copy with every string, keys included, in Unicode NFC. */
export function normalizeNfc(value: Json): Json {
  if (typeof value === "string") return value.normalize("NFC");
  if (Array.isArray(value)) return value.map(normalizeNfc);
  if (typeof value === "object" && value !== null) {
    const out: { [key: string]: Json } = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key.normalize("NFC")] = normalizeNfc(item);
    }
    return out;
  }
  return value;
}
