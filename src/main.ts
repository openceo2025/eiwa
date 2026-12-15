import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** True when the module with this import.meta.url is the file node was started with. */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const started = realpathSync(entry);
    const self = realpathSync(fileURLToPath(metaUrl));
    return process.platform === "win32" ? started.toLowerCase() === self.toLowerCase() : started === self;
  } catch {
    return false;
  }
}
