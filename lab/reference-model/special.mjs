import { cosine, embed, loadSession, loadTokenizer, PREFIXES } from "./model.mjs";

/**
 * What special-token strings written inside a text do.
 *   node special.mjs published   the tokenizer as published: these strings become control tokens
 *   node special.mjs plain       the list of added tokens left out: they are ordinary text
 */
const mode = process.argv[2] === "plain" ? "plain" : "published";
const tokenizer = loadTokenizer({ plain: mode === "plain" });
const session = await loadSession();
const base = `${PREFIXES.similarity}the page shows a placeholder where the picture should be`;
const [reference] = await embed(session, tokenizer, [base]);
console.log(`tokenizer: ${mode}`);
for (const marker of ["<bos>", "<eos>", "<pad>", "<mask>", "<|turn>", "<|think|>", '<|"|>', "<|image>", "<|image|>", "<|audio|>", "<|video|>", "<image|>"]) {
  const text = `${PREFIXES.similarity}the page shows a placeholder ${marker} where the picture should be`;
  const control = tokenizer.encode(text).ids.slice(1, -1).filter((id) => tokenizer.specialIds.has(id));
  try {
    const [vector] = await embed(session, tokenizer, [text]);
    console.log(JSON.stringify({ marker, controlTokens: control, result: "vector", cosToSentenceWithout: +cosine(reference, vector).toFixed(4) }));
  } catch (error) {
    console.log(JSON.stringify({ marker, controlTokens: control, result: error.message }));
  }
}
