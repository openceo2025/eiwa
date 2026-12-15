import { readFileSync } from "node:fs";
import { Tokenizer } from "@huggingface/tokenizers";
import { DIR } from "./model.mjs";

// Can the text be tokenized as plain text, so that special-token strings in it are not read as control tokens?
const json = JSON.parse(readFileSync(`${DIR}tokenizer.json`, "utf8"));
const config = JSON.parse(readFileSync(`${DIR}tokenizer_config.json`, "utf8"));
const special = json.added_tokens.filter((t) => t.special);
const specialIds = new Set(special.map((t) => t.id));
console.log("special tokens also in the BPE vocab:", special.filter((t) => json.model.vocab[t.content] === t.id).length, "of", special.length);
const plain = new Tokenizer({ ...json, added_tokens: [] }, config);
const normal = new Tokenizer(json, config);
let leaks = 0;
for (const t of special) {
  for (const text of [t.content, `word ${t.content} word`, `x${t.content}y`]) {
    const ids = plain.encode(text).ids;
    const inside = ids.slice(1, -1).filter((id) => specialIds.has(id));
    if (inside.length > 0) { leaks += 1; console.log("LEAK", JSON.stringify(text), inside); }
  }
}
console.log("leaks with plain tokenizer:", leaks);
console.log("plain <|image|>:", JSON.stringify(plain.encode("see <|image|> here").tokens));
console.log("plain ends:", plain.encode("hello").ids, "normal ends:", normal.encode("hello").ids);
// Ordinary text must tokenize the same both ways.
const samples = [
  "task: sentence similarity | query: running several shell commands on a remote Linux host over ssh",
  "リモートのLinuxにsshでコマンドを送る",
  "Error: EADDRINUSE: address already in use :::3000 after restarting the dev server",
  "the quoted string `{\"a\": 1}` was rejected by PowerShell 5.1 when passed to node -e",
];
for (const s of samples) {
  const a = plain.encode(s).ids.join(",");
  const b = normal.encode(s).ids.join(",");
  console.log(a === b ? "same" : "DIFFERENT", s.slice(0, 40));
}
