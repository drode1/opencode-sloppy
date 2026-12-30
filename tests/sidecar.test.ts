import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("edits work again after the sidecar stops", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sloppy-sidecar-"));
  const executable = join(root, "sidecar");
  // Answers one request and exits.
  writeFileSync(executable, "#!/bin/sh\nread line\nprintf 'v1\\tok\\tplan\\n'\n");
  chmodSync(executable, 0o755);
  // A separate process keeps the stand-in away from the other tests.
  const script = `
    const { plan } = await import(${JSON.stringify(join(import.meta.dir, "../src/sidecar.ts"))});
    const ask = () => plan("@@:open a", []);
    console.log((await ask()).length);
    await Bun.sleep(300);
    console.log((await ask()).length);`;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OPENCODE_SLOPPY_SIDECAR: executable }, stdout: "pipe" });
    expect((await new Response(child.stdout).text()).trim()).toBe("0\n0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
