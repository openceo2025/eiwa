import { canonicalize, sha256Hex } from "../../src/canonical.ts";
import { Store } from "../../src/store.ts";

// Appends <count> distinct bodies to the record book in <dir>, as one of several competing processes.
const [dir, label, count] = process.argv.slice(2);
if (dir === undefined || label === undefined || count === undefined) throw new Error("usage: append-many <dir> <label> <count>");

const store = new Store(dir);
for (let i = 0; i < Number(count); i += 1) {
  const body = canonicalize({ label, i });
  store.append(`m:${sha256Hex(body)}`, body, new Map(), new Date());
}
