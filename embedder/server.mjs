import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The resident process of the reference model (SPEC.md 6.2, 13.2; docs/reference-model-candidates.md 9.9).
 *
 * One process per machine holds EmbeddingGemma 2 (about 1 GB) and answers every connection of the
 * tree, so that each MCP connection does not load its own copy. It listens on 127.0.0.1 only, asks
 * for a token that it writes into the run folder, computes one text per run (no batches: a batch
 * changes the last bits), and exits by itself after a while without requests.
 *
 *   node embedder/server.mjs [--run-dir <dir>] [--models-dir <dir>] [--idle-minutes <n>]
 *
 * Files in the run folder (default: run/ next to embedder/, or EIWA_RUN_DIR):
 *   embedder.json    where to reach it: port, token, pid, and the model version it runs
 *   embedder.error   why the last start failed
 *   verified.json    file hashes already checked, by path, size and time, so a restart skips the 1 GB hash
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = "onnx-community/embeddinggemma-2-ONNX";
const REVISION = "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
/** docs/reference-model-candidates.md chapter 6. */
const FILES = {
  "onnx/model.onnx": "bc47de15f81208a5c99e5ab10f746d5e33b51ea228b7dc0bef9c133a94f1c1c3",
  "onnx/model.onnx_data": "9fd452bfc6916e5a92f080f8dada35598ca4512b21c65897d4c5974d5f9630a2",
  "tokenizer.json": "4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4",
  "tokenizer_config.json": "17bd5d6e9364ca49a534e1502076593317c298d4a663623091ed45388f004874",
};

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
}

const runDir = resolve(option("run-dir", process.env.EIWA_RUN_DIR ?? join(HERE, "..", "run")));
const modelsDir = resolve(option("models-dir", process.env.EIWA_MODELS_DIR ?? join(HERE, "..", "models")));
const idleMs = Number(option("idle-minutes", process.env.EIWA_EMBEDDER_IDLE_MINUTES ?? "30")) * 60_000;
const modelDir = join(modelsDir, `${REPOSITORY.replace("/", "--")}`, REVISION);
const endpointPath = join(runDir, "embedder.json");
const errorPath = join(runDir, "embedder.error");

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function fail(message) {
  mkdirSync(runDir, { recursive: true });
  writeAtomic(errorPath, `${new Date().toISOString()} ${message}\n`);
  console.error(message);
  process.exit(1);
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Checks the pinned files, hashing a file again only when its size or time changed since the last check. */
async function verifyFiles() {
  const cachePath = join(runDir, "verified.json");
  let cache = {};
  try {
    cache = JSON.parse(readFileSync(cachePath, "utf8"));
  } catch {
    cache = {};
  }
  const next = {};
  for (const [name, want] of Object.entries(FILES)) {
    const path = join(modelDir, name);
    if (!existsSync(path)) fail(`missing model file ${path}; see docs/reference-model-candidates.md chapter 6`);
    const { size, mtimeMs } = statSync(path);
    const seen = cache[path];
    const sha256 = seen && seen.size === size && seen.mtimeMs === mtimeMs ? seen.sha256 : await sha256File(path);
    if (sha256 !== want) fail(`${name} has sha256 ${sha256}, not the pinned ${want}`);
    next[path] = { size, mtimeMs, sha256 };
  }
  writeAtomic(cachePath, `${JSON.stringify(next, null, 2)}\n`);
}

mkdirSync(runDir, { recursive: true });
rmSync(errorPath, { force: true });
process.on("uncaughtException", (error) => fail(`the embedder failed: ${error.message}`));
process.on("unhandledRejection", (error) => fail(`the embedder failed: ${error instanceof Error ? error.message : error}`));
await verifyFiles();

let ort;
let Tokenizer;
try {
  ort = await import("onnxruntime-node");
  ({ Tokenizer } = await import("@huggingface/tokenizers"));
} catch (error) {
  fail(`the embedder's packages are not installed (cd embedder; npm install --ignore-scripts): ${error.message}`);
}
const packageVersion = (name) => JSON.parse(readFileSync(join(HERE, "node_modules", ...name.split("/"), "package.json"), "utf8")).version;

/** The version the tree keys its vectors by. Anything that can change a value is in it. */
const version = {
  model: REPOSITORY,
  revision: REVISION,
  files: FILES,
  onnxruntime: packageVersion("onnxruntime-node"),
  tokenizers: packageVersion("@huggingface/tokenizers"),
  tokenizer: "added_tokens removed; stop if a control token falls inside the text",
  run: "cpu, fp32, one text per run, graph optimization all",
  output: "sentence_embedding, 768 values",
};

// The tokenizer without its list of added tokens: "<|image|>" written in a text stays text
// (docs/reference-model-candidates.md 9.3).
const tokenizerJson = JSON.parse(readFileSync(join(modelDir, "tokenizer.json"), "utf8"));
const special = new Set(tokenizerJson.added_tokens.filter((t) => t.special).map((t) => t.id));
const tokenizer = new Tokenizer({ ...tokenizerJson, added_tokens: [] }, JSON.parse(readFileSync(join(modelDir, "tokenizer_config.json"), "utf8")));
const session = await ort.InferenceSession.create(join(modelDir, "onnx", "model.onnx"), {
  executionProviders: ["cpu"],
  intraOpNumThreads: Math.max(1, Math.min(4, Number(process.env.EIWA_EMBEDDER_THREADS ?? 4))),
  interOpNumThreads: 1,
  executionMode: "sequential",
  graphOptimizationLevel: "all",
});

async function embed(text) {
  const ids = tokenizer.encode(text).ids;
  const inside = ids.slice(1, -1).filter((id) => special.has(id));
  if (ids[0] !== 2 || ids.at(-1) !== 1 || inside.length > 0) throw new Error("a control token fell inside the text");
  const tensor = (values) => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), [1, values.length]);
  const empty = () => new ort.Tensor("float32", new Float32Array(0), [0, 512]);
  const output = await session.run({
    input_ids: tensor(ids),
    attention_mask: tensor(ids.map(() => 1)),
    image_features: empty(),
    video_features: empty(),
    audio_features: empty(),
  });
  return Float32Array.from(output.sentence_embedding.data);
}

// One run at a time, in the order asked.
let queue = Promise.resolve();
const serial = (work) => {
  const run = queue.then(work, work);
  queue = run.catch(() => {});
  return run;
};

const token = randomBytes(24).toString("hex");
let idle;
const touch = () => {
  clearTimeout(idle);
  idle = setTimeout(() => stop("idle"), idleMs);
};

function stop(why) {
  try {
    const current = JSON.parse(readFileSync(endpointPath, "utf8"));
    if (current.pid === process.pid) rmSync(endpointPath, { force: true });
  } catch {
    // Nothing to remove.
  }
  console.error(`eiwa embedder stopped: ${why}`);
  process.exit(0);
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  if (req.headers["x-eiwa-token"] !== token) return send(res, 403, { error: "token" });
  touch();
  if (req.method === "GET" && req.url === "/health") return send(res, 200, { version, pid: process.pid });
  if (req.method === "POST" && req.url === "/stop") {
    send(res, 200, { stopping: true });
    setImmediate(() => stop("asked"));
    return;
  }
  if (req.method !== "POST" || req.url !== "/embed") return send(res, 404, { error: "not found" });
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 64 * 1024) req.destroy();
  });
  req.on("end", () => {
    let text;
    try {
      text = JSON.parse(body).text;
    } catch {
      return send(res, 400, { error: "a JSON body with text" });
    }
    if (typeof text !== "string" || text.length === 0 || text.length > 8000) return send(res, 400, { error: "text of 1 to 8000 characters" });
    serial(() => embed(text)).then(
      (vector) => send(res, 200, { vector: Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64") }),
      (error) => send(res, 422, { error: error.message }),
    );
  });
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  writeAtomic(endpointPath, `${JSON.stringify({ port, token, pid: process.pid, started_at: new Date().toISOString(), version }, null, 2)}\n`);
  touch();
  console.error(`eiwa embedder listening on 127.0.0.1:${port}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(signal));
