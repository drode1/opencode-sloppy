import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plan } from "../src/engine.js";
import { sidecarPath } from "../src/sidecar.js";
import { change, open } from "./host.js";

const old = change("a.txt", "old", "new");
const real = sidecarPath()!;
const folder = mkdtempSync(join(tmpdir(), "sloppy-sidecar-"));
const configured = process.env.OPENCODE_SLOPPY_SIDECAR;
afterEach(() => {
  if (configured === undefined) delete process.env.OPENCODE_SLOPPY_SIDECAR;
  else process.env.OPENCODE_SLOPPY_SIDECAR = configured;
});
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
// Another program in place of the sidecar.
function pretend(script: string) {
  const path = join(folder, "fake");
  writeFileSync(path, "#!/bin/sh\n" + script);
  chmodSync(path, 0o755);
  process.env.OPENCODE_SLOPPY_SIDECAR = path;
}
const posix = test.skipIf(process.platform === "win32");

test("protocol v2, byte by byte", async () => {
  const frame = (name: string, ...fields: string[]) => ["v2", name, ...fields.map(field => Buffer.byteLength(field))].join(" ") + "\n" + fields.join("");
  const child = Bun.spawn([real], { stdin: "pipe", stdout: "pipe" });
  const reader = child.stdout.getReader();
  const answer = async (sent: string, expected: string) => {
    child.stdin.write(sent);
    await child.stdin.flush();
    let got = Buffer.alloc(0);
    while (got.length < Buffer.byteLength(expected)) {
      const { value, done } = await reader.read();
      if (done) break;
      got = Buffer.concat([got, value]);
    }
    expect(got.toString()).toBe(expected);
  };
  await answer(frame("plan", "@@:open я.txt\n@@:find\nold\n@@:rep\nновое"), frame("read", "я.txt"));
  await answer(frame("answer", "old\n"), frame("edit", "я.txt", "1", "old\n@@:rep\nновое"));
  await answer(frame("answer", "новое\n"), frame("syntax", "я.txt", "новое\n"));
  await answer(frame("answer", "0"), frame("done", "я.txt", "новое\n"));
  expect(await child.exited).toBe(0);
});
test("a large text with letters of several bytes comes through whole", async () => {
  const body = "я🙂".repeat(80_000);
  expect((await plan(old, async () => `old\n${body}\n`))[0]!.after).toBe(`new\n${body}\n`);
});

for (const [name, script] of [
  ["of the previous version", `printf '{"ok":true,"files":[]}\\n'; cat >/dev/null`],
  ["of another version with an answer that looks right", "printf 'v3 read 5\\na.txt'; grep -q answer; printf 'v3 done 5 4\\na.txtnew\\n'"],
  ["that is another program", "yes"],
  ["that crashes", "exit 3"],
  ["that stops halfway through an answer", "printf 'v2 done 5 9\\na.txt'"],
  ["that asks what the plugin does not know", "printf 'v2 other 0\\n'; cat >/dev/null"],
] as const) posix(`a sidecar ${name}: nothing is written, the next edit works`, async () => {
  using host = await open({ "a.txt": "old\n" });
  pretend(script);
  await expect(host.patch(old)).rejects.toThrow();
  expect(host.text("a.txt")).toBe("old\n");
  delete process.env.OPENCODE_SLOPPY_SIDECAR;
  await host.patch(old);
  expect(host.text("a.txt")).toBe("new\n");
});
posix("an answer that arrives after the process has ended still counts", async () => {
  using host = await open({ "a.txt": "old\n" });
  pretend("(sleep 0.1; printf 'v2 error 4\\nlate') &");
  await expect(host.patch(old)).rejects.toThrow("late");
});

test("an edit that waits for a permission does not hold up the others", async () => {
  let allow = () => {};
  const asked = new Promise<void>(resolve => { allow = resolve; });
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.txt`, "old\n"]));
  using host = await open(files, { onRead: path => path === "0.txt" ? asked : undefined });
  const waiting = host.patch(change("0.txt", "old", "new"));
  await Promise.all(Array.from({ length: 11 }, (_, i) => host.patch(change(`${i + 1}.txt`, "old", "new"))));
  expect(host.text("0.txt")).toBe("old\n");
  allow();
  await waiting;
  expect(host.text("0.txt")).toBe("new\n");
});
test("nothing keeps the host from exiting", async () => {
  const script = `const { plan } = await import("./src/engine.ts"); await plan(${JSON.stringify(old)}, async () => "old\\n");
    await plan(${JSON.stringify(old)}, async () => { throw Error("declined"); }).catch(() => {});`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stderr: "inherit" });
  const timer = setTimeout(() => child.kill(), 4000);
  expect(await child.exited).toBe(0);
  clearTimeout(timer);
});
