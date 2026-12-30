import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
for (const entry of packageJson.files ?? []) {
  if (!/[?*]/.test(entry) && !existsSync(join(root, entry))) throw Error(`Missing package entry: ${entry}`);
}
const executable = process.platform === "win32" ? "opencode-sloppy-sidecar.exe" : "opencode-sloppy-sidecar";
const binary = join(root, "dist", "sidecar", `${process.platform}-${process.arch}`, executable);
if (!existsSync(binary)) throw Error(`Missing packaged Sloppy sidecar: ${binary}`);
console.log(`Package contains ${binary}`);