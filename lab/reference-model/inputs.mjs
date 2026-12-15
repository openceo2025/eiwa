import * as ort from "onnxruntime-node";
import { embed, loadSession, loadTokenizer, PREFIXES } from "./model.mjs";

// Which inputs the export needs for text-only use.
const session = await loadSession();
console.log(JSON.stringify({ inputs: session.inputNames, outputs: session.outputNames }));
console.log(JSON.stringify(session.inputMetadata));
const tokenizer = loadTokenizer();
const text = `${PREFIXES.similarity}reading the text of a web page`;
const ids = tokenizer.encode(text).ids;
const tensor = (values) => new ort.Tensor("int64", BigInt64Array.from(values.map(BigInt)), [1, values.length]);
try {
  await session.run({ input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)) });
  console.log("run with input_ids and attention_mask only: returned");
} catch (error) {
  console.log(`run with input_ids and attention_mask only: ${error.message}`);
}
const [vector] = await embed(session, tokenizer, [text]);
const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
console.log(`run with image_features, video_features and audio_features as empty float32 tensors of shape [0, 512]: sentence_embedding of ${vector.length} values, norm ${norm.toFixed(6)}`);
