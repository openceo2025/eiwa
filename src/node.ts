import { generateKeyPairSync } from "node:crypto";
import { sha256Hex } from "./canonical.ts";
import { isRecord } from "./schema.ts";

/**
 * A node is one copy of the tree, kept on one machine by its owner (SPEC.md 17.2). Its id is the
 * SHA-256 of its public key, so anyone can check that an id and a key belong together. The key
 * does not sign anything yet (SPEC.md 17.11, 17.13): it is made now so that the id need not
 * change when signing begins.
 */

export const NODE_VERSION = "eiwa-node/0";
export const NODE_PATTERN = /^n:[0-9a-f]{64}$/;

export interface NodeInfo {
  v: typeof NODE_VERSION;
  id: string;
  /** Ed25519 public key, SPKI DER in base64. */
  public_key: string;
  created_at: string;
}

export function nodeIdOf(publicKey: string): string {
  return `n:${sha256Hex(Buffer.from(publicKey, "base64"))}`;
}

/** A new node: what may be shown to others, and the private key, which stays with the owner. */
export function newNode(createdAt: string): { info: NodeInfo; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return {
    info: { v: NODE_VERSION, id: nodeIdOf(key), public_key: key, created_at: createdAt },
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** The node a node.json describes, or null when it is malformed or its id is not its key's. */
export function parseNodeInfo(text: string): NodeInfo | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.v !== NODE_VERSION ||
    typeof value.id !== "string" ||
    !NODE_PATTERN.test(value.id) ||
    typeof value.public_key !== "string" ||
    !/^[A-Za-z0-9+/]{1,200}={0,2}$/.test(value.public_key) ||
    typeof value.created_at !== "string" ||
    value.created_at.length > 40
  ) {
    return null;
  }
  if (nodeIdOf(value.public_key) !== value.id) return null;
  return { v: NODE_VERSION, id: value.id, public_key: value.public_key, created_at: value.created_at };
}

/** The first characters of a node id, as it is shown. */
export function shortNode(id: string): string {
  return id.slice(0, 14);
}
