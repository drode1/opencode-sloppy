import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A sidecar carries the hash of the Rust sources it was built from, so an outdated binary cannot be released.
export function sidecarSource(root) {
  const hash = createHash("sha256");
  for (const name of readdirSync(join(root, "src")).filter(name => name.endsWith(".rs")).sort())
    hash.update(`${name}\0${readFileSync(join(root, "src", name), "utf8").replaceAll("\r\n", "\n")}\0`);
  return `sloppy-source:${hash.digest("hex")}`;
}

export function requireCurrentSidecar(root, path) {
  if (!readFileSync(path).includes(sidecarSource(root)))
    throw new Error(`Outdated sidecar: ${path}. Run "npm run sidecar:build" on that platform and commit dist/sidecar.`);
}
