import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireCurrentSidecar } from "../.deploy/sidecar-source.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
for (const entry of packageJson.files ?? []) {
  if (!/[?*]/.test(entry) && !existsSync(join(root, entry))) throw Error(`Missing package entry: ${entry}`);
}
const executable = process.platform === "win32" ? "opencode-sloppy-sidecar.exe" : "opencode-sloppy-sidecar";
const binary = join(root, "dist", "sidecar", `${process.platform}-${process.arch}`, executable);
if (!existsSync(binary)) throw Error(`Missing packaged Sloppy sidecar: ${binary}`);
// An install from a Git tag uses the committed binaries of every platform, not only of this one.
const sidecars = join(root, "dist", "sidecar");
for (const platform of readdirSync(sidecars))
  for (const name of readdirSync(join(sidecars, platform))) requireCurrentSidecar(root, join(sidecars, platform, name));
console.log(`Package contains ${binary}`);
