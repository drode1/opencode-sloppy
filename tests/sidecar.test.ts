import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { plan } from "../src/sidecar.js";

test("packaged runtime invokes the Rust sidecar", async () => {
  const executable = process.platform === "win32"
    ? "opencode-sloppy-sidecar.exe"
    : "opencode-sloppy-sidecar";
  const binary = join(import.meta.dir, "..", "dist", "sidecar", `${process.platform}-${process.arch}`, executable);
  expect(existsSync(binary)).toBe(true);
  const [change] = await plan("@@:open smoke.txt\n@@:find\nold\n@@:rep\nnew", [
    {path: "smoke.txt", current: "old\n", base: "old\n"},
  ]);
  expect(change).toEqual({path: "smoke.txt", before: "old\n", after: "new\n"});
});