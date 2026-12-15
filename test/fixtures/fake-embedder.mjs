import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

// Speaks the protocol of embedder/server.mjs without a model: the vector of a text counts its letters a to h.
const runDir = process.argv[process.argv.indexOf("--run-dir") + 1];
const endpoint = join(runDir, "embedder.json");
const token = randomBytes(8).toString("hex");
const version = { model: "fake", revision: "1" };
const vectorOf = (text) => Float32Array.from("abcdefgh", (letter) => text.split(letter).length - 1);
const stop = () => {
  rmSync(endpoint, { force: true });
  process.exit(0);
};
const server = createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers["x-eiwa-token"] !== token) return send(403, { error: "token" });
  if (req.url === "/health") return send(200, { version, pid: process.pid });
  if (req.url === "/stop") {
    send(200, { stopping: true });
    return setImmediate(stop);
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const vector = vectorOf(JSON.parse(body).text);
    send(200, { vector: Buffer.from(vector.buffer).toString("base64") });
  });
});
// Loads slowly, as the model does, so that two callers meet while it starts.
setTimeout(() => {
  server.listen(0, "127.0.0.1", () => {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(`${endpoint}.tmp`, JSON.stringify({ port: server.address().port, token, pid: process.pid, version }));
    renameSync(`${endpoint}.tmp`, endpoint);
  });
}, 300);
setTimeout(stop, 60_000);
