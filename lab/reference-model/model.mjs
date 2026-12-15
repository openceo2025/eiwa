import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";

/**
 * The candidate reference model (SPEC.md 6.2, 13.2): EmbeddingGemma 2, text part,
 * fp32 ONNX from onnx-community/embeddinggemma-2-ONNX at a pinned revision.
 */

export const REPOSITORY = "onnx-community/embeddinggemma-2-ONNX";
export const REVISION = "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
export const DIR = fileURLToPath(new URL(`../../models/onnx-community--embeddinggemma-2-ONNX/${REVISION}/`, import.meta.url));

export const PREFIXES = {
  similarity: "task: sentence similarity | query: ",
  clustering: "task: clustering | query: ",
  query: "task: search result | query: ",
  document: "title: none | text: ",
  none: "",
};

const tokenizerJson = () => JSON.parse(readFileSync(`${DIR}tokenizer.json`, "utf8"));
const tokenizerConfig = () => JSON.parse(readFileSync(`${DIR}tokenizer_config.json`, "utf8"));

/**
 * The tokenizer. By default ("plain") the list of added tokens is left out, so a string such as
 * "<bos>" or "<|image|>" inside the text is split into ordinary pieces instead of becoming a
 * control token. Ordinary text is tokenized exactly as before; <bos> and <eos> are still put at
 * the two ends by the post-processor. With { plain: false } it is the tokenizer as published.
 */
export function loadTokenizer({ plain = true } = {}) {
  const json = tokenizerJson();
  const special = new Set(json.added_tokens.filter((t) => t.special).map((t) => t.id));
  const tokenizer = new Tokenizer(plain ? { ...json, added_tokens: [] } : json, tokenizerConfig());
  tokenizer.specialIds = special;
  tokenizer.plain = plain;
  return tokenizer;
}

/** Token ids of one text: <bos>, the text, <eos>. In plain mode no control token may appear inside. */
export function encodeIds(tokenizer, text) {
  const ids = tokenizer.encode(text).ids;
  if (tokenizer.plain) {
    const inside = ids.slice(1, -1).filter((id) => tokenizer.specialIds.has(id));
    if (ids[0] !== 2 || ids.at(-1) !== 1 || inside.length > 0) {
      throw new Error(`control token inside the text: ${JSON.stringify(inside)}`);
    }
  }
  return ids;
}

export async function loadSession(options = {}) {
  return ort.InferenceSession.create(`${DIR}onnx/model.onnx`, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: "sequential",
    graphOptimizationLevel: "all",
    ...options,
  });
}

/** Embeds texts as one batch, padding on the right. Returns one Float32Array of 768 values per text. */
export async function embed(session, tokenizer, texts) {
  const encoded = texts.map((text) => encodeIds(tokenizer, text));
  const length = Math.max(...encoded.map((e) => e.length));
  const ids = new BigInt64Array(texts.length * length);
  const mask = new BigInt64Array(texts.length * length);
  encoded.forEach((e, row) => {
    for (let i = 0; i < length; i += 1) {
      ids[row * length + i] = i < e.length ? BigInt(e[i]) : 0n; // 0 is <pad>
      mask[row * length + i] = i < e.length ? 1n : 0n;
    }
  });
  // The export also takes image, video and audio features; text-only use feeds them empty.
  const empty = () => new ort.Tensor("float32", new Float32Array(0), [0, 512]);
  const output = await session.run({
    input_ids: new ort.Tensor("int64", ids, [texts.length, length]),
    attention_mask: new ort.Tensor("int64", mask, [texts.length, length]),
    image_features: empty(),
    video_features: empty(),
    audio_features: empty(),
  });
  const tensor = output.sentence_embedding;
  const width = tensor.dims[1];
  return texts.map((_, row) => tensor.data.slice(row * width, (row + 1) * width));
}

/** Embeds texts one at a time (no padding). */
export async function embedEach(session, tokenizer, texts) {
  const out = [];
  for (const text of texts) out.push((await embed(session, tokenizer, [text]))[0]);
  return out;
}

/** First `dims` values, L2-normalized again (the model card requires this after truncation). */
export function truncate(vector, dims) {
  const out = vector.slice(0, dims);
  let sum = 0;
  for (const value of out) sum += value * value;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < out.length; i += 1) out[i] /= norm;
  return out;
}

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / Math.sqrt(na * nb);
}

export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
