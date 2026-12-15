import { readdirSync, readFileSync } from "node:fs";
import { embed, loadSession, loadTokenizer } from "./model.mjs";
import { TEXTS } from "./texts.mjs";

// Does the graph optimization level change the graph that runs? Counts the operators executed in one run.
const prefix = process.argv[2];
const tokenizer = loadTokenizer();
for (const opt of ["disabled", "basic", "extended", "all"]) {
  const session = await loadSession({ graphOptimizationLevel: opt, enableProfiling: true, profileFilePrefix: `${prefix}/ort-${opt}` });
  await embed(session, tokenizer, [TEXTS[0]]);
  session.endProfiling();
  const name = readdirSync(prefix).filter((f) => f.startsWith(`ort-${opt}`) && f.endsWith(".json")).sort().at(-1);
  const file = `${prefix}/${name}`;
  const events = JSON.parse(readFileSync(file, "utf8")).filter((e) => e.cat === "Node" && e.name.endsWith("_kernel_time"));
  const ops = new Map();
  for (const e of events) ops.set(e.args.op_name, (ops.get(e.args.op_name) ?? 0) + 1);
  console.log(JSON.stringify({ opt, nodesRun: events.length, ops: Object.fromEntries([...ops].sort((a, b) => b[1] - a[1]).slice(0, 8)) }));
  await session.release();
}
