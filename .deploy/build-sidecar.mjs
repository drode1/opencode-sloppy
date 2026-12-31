import { chmodSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireCurrentSidecar, sidecarSource } from "./sidecar-source.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = process.argv.includes("--release");
const targetIndex = process.argv.indexOf("--target");
const target = targetIndex === -1 ? undefined : process.argv[targetIndex + 1];
if (targetIndex !== -1 && !target) throw new Error("--target requires a Rust target triple");
const matrix = JSON.parse(readFileSync(join(root, ".deploy", "sidecar-platform-matrix.json"), "utf8"));
const targetEntry = target ? matrix.find(entry => entry.target === target) : undefined;
if (target && !targetEntry) throw new Error(`Unsupported sidecar target: ${target}`);
const profile = release ? "release" : "debug";
const cargoArgs = [
  "build",
  ...(release ? ["--release"] : []),
  ...(target ? ["--target", target] : []),
  "--locked",
  "--manifest-path",
  join(root, "Cargo.toml"),
  "--bin",
  "opencode-sloppy-sidecar",
];

execFileSync("cargo", cargoArgs, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, SLOPPY_SOURCE: sidecarSource(root) },
});

const platform = targetEntry?.platform ?? `${process.platform}-${process.arch}`;
const executable = targetEntry?.binary ?? (platform.startsWith("win32-") ? "opencode-sloppy-sidecar.exe" : "opencode-sloppy-sidecar");
const source = join(root, "target", ...(target ? [target] : []), profile, executable);
const destinationDirectory = join(root, "dist", "sidecar", platform);
const destination = join(destinationDirectory, executable);
mkdirSync(destinationDirectory, { recursive: true });
copyFileSync(source, destination);
if (!platform.startsWith("win32-")) chmodSync(destination, 0o755);
requireCurrentSidecar(root, destination);
console.log(`Packaged ${destination}`);
