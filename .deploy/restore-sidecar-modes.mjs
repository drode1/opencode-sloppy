import { chmodSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const matrix = JSON.parse(readFileSync(join(root, ".deploy", "sidecar-platform-matrix.json"), "utf8"));

let restored = 0;
for (const entry of matrix) {
  if (entry.platform.startsWith("win32-")) continue;
  const path = resolve(join(root, "dist", "sidecar", entry.platform, entry.binary));
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`Missing sidecar artifact: ${path}`);
  chmodSync(path, 0o755);
  restored += 1;
}

console.log(`Restored executable modes for ${restored} sidecar paths`);
