import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { editInput } from "../src/input.js";
import { change, open } from "./host.js";

const old = change("a.txt", "old", "new");
const both = (path: string) => old + "\n" + change(path, "old", "new");

test("edit a file read in pages", async () => {
  using host = await open({ "a.txt": "1\n2\n3\nold\n5\n" }, { page: 2 });
  const result = await host.patch(old);
  expect(host.text("a.txt")).toBe("1\n2\n3\nnew\n5\n");
  expect(result.metadata.files).toEqual([{ path: "a.txt" }]);
});
for (const id of ["edit", "patch"] as const) test(`${id} takes Sloppy text`, async () => {
  using host = await open({ "a.txt": "old\n" });
  const { metadata } = await host.call(id, id === "edit" ? { input: old } : { patchText: old });
  expect(host.text("a.txt")).toBe("new\n");
  expect(metadata.sloppy).toMatchObject({ files: 1, bytes: Buffer.byteLength(old) });
  expect(host.tools[id]!.options.permission).toBe("edit");
});
test("built-in formats go to the built-in tools as they are", async () => {
  using host = await open({ "a.txt": "a b a\n" });
  const patchText = "*** Begin Patch\n*** Add File: new.txt\n+hello\n*** End Patch";
  await host.patch(patchText);
  expect(host.native).toEqual([{ patchText }]);
  await host.call("edit", { path: "a.txt", oldString: "b", newString: "" });
  expect(host.text("a.txt")).toBe("a  a\n");
});

const nativeEdit = { path: "a", oldString: "a", newString: "", replaceAll: true };
test("edit input: either Sloppy text or the built-in object, never a mix", () => {
  const accepts = (legacy: boolean, value: unknown) => !("issues" in (editInput(legacy)["~standard"].validate(value) as object));
  expect(accepts(true, nativeEdit)).toBe(true);
  expect(accepts(true, { input: old })).toBe(true);
  for (const invalid of [{ ...nativeEdit, input: old }, { ...nativeEdit, replaceAll: "false" }, {}, null]) expect(accepts(true, invalid)).toBe(false);
  expect(accepts(false, nativeEdit)).toBe(false);
  expect(accepts(false, { input: old })).toBe(true);
});
test("the schema for direct calls allows both forms, the one for Code Mode a single text", () => {
  const direct = editInput(true)["~standard"].jsonSchema.input();
  expect(direct.required).not.toContain("input");
  expect(direct.properties).toHaveProperty("oldString");
  const code = editInput(true, true)["~standard"].jsonSchema.input();
  expect([Object.keys(code.properties), code.required]).toEqual([["input"], ["input"]]);
});
for (const [options, replaced] of [
  [{}, ["edit", "patch", "write"]],
  [{ patch: false }, ["edit", "write"]],
  [{ patch: false, preferEditOverWrite: false }, ["edit"]],
  [{ edit: false }, ["patch"]],
  [{ edit: false, patch: false }, []],
  [{ profile: "legacy" }, []],
] as const) test(`options ${JSON.stringify(options)} change only ${replaced.join(", ") || "nothing"}`, async () => {
  using host = await open({}, { options });
  expect(Object.keys(host.tools).filter(id => host.tools[id]!.description !== `built-in ${id}`).sort()).toEqual([...replaced]);
});
test("metrics can be switched off", async () => {
  using host = await open({ "a.txt": "old\n" }, { options: { metrics: false } });
  expect((await host.patch(old)).metadata).not.toHaveProperty("sloppy");
});
test("without a sidecar for this platform the built-in tools stay", async () => {
  // The plugin copied without its binaries, as an install for an unsupported platform.
  const script = `
    const { cpSync, mkdtempSync, symlinkSync } = require("node:fs"); const { join } = require("node:path");
    const root = mkdtempSync(join(require("node:os").tmpdir(), "sloppy-bare-"));
    cpSync("src", join(root, "src"), { recursive: true }); symlinkSync(process.cwd() + "/node_modules", join(root, "node_modules"));
    const { default: plugin } = await import(join(root, "src/index.ts")); const used = [];
    const note = name => async () => { used.push(name); };
    await plugin.setup({ options: {}, location: { directory: root }, session: { hook: note("session") }, tool: { hook: note("hook"), transform: note("transform") } });
    require("node:fs").rmSync(root, { recursive: true }); process.stdout.write(JSON.stringify(used));`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, OPENCODE_SLOPPY_SIDECAR: "" }, stderr: "ignore" });
  expect(await new Response(child.stdout).text()).toBe("[]");
});

test("a file changed between planning and writing stops the batch before the first write", async () => {
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { onAssert: () => host.put("b.txt", "old\nexternal\n") });
  await expect(host.patch(both("b.txt"))).rejects.toThrow();
  expect([host.text("a.txt"), host.text("b.txt"), host.writes]).toEqual(["old\n", "old\nexternal\n", []]);
});
test("a file changed during the batch is left alone, and the files before it are undone", async () => {
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { onEdit: path => { if (path === "a.txt") host.put("b.txt", "old\nexternal\n"); } });
  await expect(host.patch(both("b.txt"))).rejects.toThrow();
  expect([host.text("a.txt"), host.text("b.txt")]).toEqual(["old\n", "old\nexternal\n"]);
});
test("a cancelled call writes nothing", async () => {
  using host = await open({ "a.txt": "old\n" });
  await expect(host.patch(old, { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(host.text("a.txt")).toBe("old\n");
});
test("a cancel during the batch undoes the files already written", async () => {
  const stop = new AbortController();
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { onEdit: () => stop.abort() });
  await expect(host.patch(both("b.txt"), { signal: stop.signal })).rejects.toThrow();
  expect([host.text("a.txt"), host.text("b.txt")]).toEqual(["old\n", "old\n"]);
});
for (const [name, batch] of [
  ["a later file has no such text", old + "\n" + change("b.txt", "missing", "x")],
  ["a later file is the same one under another name", old + "\n" + change("./a.txt", "old", "other")],
  ["a later file is the same one through a link", old + "\n" + change("link.txt", "old", "other")],
  ["a later file is Git metadata", old + "\n" + change(".git/config", "old", "new")],
  ["a later file does not exist", old + "\n" + change("none.txt", "old", "new")],
] as const) test(`nothing is written when ${name}`, async () => {
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n", ".git/config": "old\n" });
  symlinkSync(join(host.directory, "a.txt"), join(host.directory, "link.txt"));
  await expect(host.patch(batch)).rejects.toThrow();
  await expect(host.patch("@@:preview\n" + batch)).rejects.toThrow();
  expect(["a.txt", "b.txt", ".git/config"].map(host.text)).toEqual(["old\n", "old\n", "old\n"]);
  expect(host.writes).toEqual([]);
});
test("files of two repositories need two calls", async () => {
  using host = await open({ "one/a.txt": "old\n", "two/b.txt": "old\n" });
  for (const name of ["one", "two"]) Bun.spawnSync(["git", "init", "-q", join(host.directory, name)]);
  const [one, two] = [change("one/a.txt", "old", "new"), change("two/b.txt", "old", "new")];
  await expect(host.patch(one + "\n" + two)).rejects.toThrow();
  expect(host.writes).toEqual([]);
  await host.patch(one);
  await host.patch(two);
  expect(host.writes).toEqual(["one/a.txt", "two/b.txt"]);
});
test("a quoted header is text of the file, not another file", async () => {
  using host = await open({ "a.txt": "old\n", ".git/config": "old\n" });
  await host.patch(change("a.txt", "old", "\\@@:open .git/config"));
  expect(host.text("a.txt")).toBe("@@:open .git/config\n");
});
for (const id of ["read", "edit"]) test(`a declined ${id} ends the call with the host's own error`, async () => {
  const declined = new Error("declined");
  using host = await open({ "a.txt": "old\n" }, { [id === "read" ? "onRead" : "onEdit"]: () => { throw declined; } });
  expect(await host.patch(old).catch(error => error)).toBe(declined);
  expect(host.text("a.txt")).toBe("old\n");
});
test("several files are asked for together, before the first write", async () => {
  const declined = new Error("declined");
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { onAssert: () => { throw declined; } });
  expect(await host.patch(both("b.txt")).catch(error => error)).toBe(declined);
  expect(host.permissions).toEqual([{ action: "edit", resources: ["a.txt", "b.txt"] }]);
  expect(host.writes).toEqual([]);
});

for (const [name, format] of [["", undefined], [" after a formatter", (_: string, text: string) => text === "new\n" ? "formatted new\n" : text]] as const)
  test(`a failed second file undoes the first${name}`, async () => {
    using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { format, onEdit: path => { if (path === "b.txt") throw Error("disk"); } });
    await expect(host.patch(both("b.txt"))).rejects.toThrow("disk");
    expect(host.text("a.txt")).toBe("old\n");
  });
test("undoing never overwrites somebody else's change, and names the file", async () => {
  using host = await open({ "a.txt": "old\n", "b.txt": "old\n" }, { onEdit: path => {
    if (path !== "b.txt") return;
    host.put("a.txt", "new\nthird party\n");
    throw Error("disk");
  } });
  await expect(host.patch(both("b.txt"))).rejects.toThrow("a.txt");
  expect(host.text("a.txt")).toBe("new\nthird party\n");
});

test("a preview shows the change and writes nothing", async () => {
  using host = await open({ "a.txt": "one\nold\n" });
  const { output } = await host.patch("@@:preview\n" + old);
  expect(output.preview.split("\n")).toEqual(expect.arrayContaining(["-2|old", "+2|new"]));
  expect([host.text("a.txt"), host.permissions]).toEqual(["one\nold\n", []]);
});
test("help touches no file", async () => {
  using host = await open({ "a.txt": "old\n" }, { onRead: () => { throw Error("unexpected read"); } });
  expect((await host.patch("@@:help")).output.preview).not.toBeEmpty();
  expect((await host.call("edit", { input: "@@:help" })).output).not.toBeEmpty();
  expect(host.writes).toEqual([]);
});

test("line numbers work only for lines the model has read, as they are now", async () => {
  using host = await open({ "a.txt": "x\nold\ny\nold\n" });
  const second = change("a.txt", "old", "new", "4");
  await expect(host.patch(second)).rejects.toThrow();
  await host.read("a.txt", 1, 2);
  await expect(host.patch(second)).rejects.toThrow();
  await host.read("a.txt", 3, 2);
  await host.patch("@@:preview\n" + second);
  expect(host.writes).toEqual([]);
  await host.patch(second);
  expect(host.text("a.txt")).toBe("x\nold\ny\nnew\n");
});
test("a session has no use of what another one has read", async () => {
  using host = await open({ "a.txt": "old\n" });
  await host.read("a.txt");
  await expect(host.patch(change("a.txt", "old", "new", "1"), { sessionID: "other" })).rejects.toThrow();
  await host.patch(change("a.txt", "old", "new", "1"));
  expect(host.text("a.txt")).toBe("new\n");
});
test("Sloppy's own reads do not count as the model's", async () => {
  using host = await open({ "a.txt": "old\nhidden\n" });
  await host.patch(old);
  const byLine = change("a.txt", "hidden", "seen", "2"), rename = "@@:open a.txt\n@@:repn\nhidden\nseen";
  await expect(host.patch(byLine)).rejects.toThrow();
  await expect(host.patch(rename)).rejects.toThrow();
  await host.read("a.txt");
  await host.patch(rename);
  expect(host.text("a.txt")).toBe("new\nseen\n");
});
test("an outside change is kept when the edited lines are as the model saw them", async () => {
  using host = await open({ "a.txt": "x\nold\ny\n" });
  await host.read("a.txt");
  host.put("a.txt", "external\nx\nold\ny\n");
  await host.patch(change("a.txt", "old", "new", "2"));
  expect(host.text("a.txt")).toBe("external\nx\nnew\ny\n");
  await host.read("a.txt");
  host.put("a.txt", "external\nx\nnewer\ny\n");
  await expect(host.patch(change("a.txt", "new", "z", "3"))).rejects.toThrow();
  expect(host.text("a.txt")).toBe("external\nx\nnewer\ny\n");
});

test("a block followed by a rename pair never becomes these two lines", async () => {
  const code = "export function drain() {\n  return 1;\n}\n";
  using host = await open({ "a.ts": code, "b.ts": "const b = 1;\n" });
  const bad = `@@:open a.ts\n@@:find\n${code}@@:repn\ndrain\nflush\n`;
  await expect(host.patch(bad)).rejects.toThrow();
  await expect(host.patch(change("b.ts", "1", "2") + "\n" + bad)).rejects.toThrow();
  expect(host.writes).toEqual([]);
  await host.patch("@@:open a.ts\n@@:find\ndrain\n@@:repn\nflush");
  expect(host.text("a.ts")).toBe(code.replace("drain", "flush"));
});
test("a path from the home directory is the file the built-in tools open", async () => {
  mkdirSync(homedir(), { recursive: true });
  const folder = mkdtempSync(join(homedir(), ".sloppy-test-"));
  try {
    const path = `~/${basename(folder)}/a.txt`;
    using host = await open({ [path]: "old\n" });
    await host.read(path);
    await host.patch(change(path, "old", "new", "1"));
    expect(host.text(join(folder, "a.txt"))).toBe("new\n");
  } finally { rmSync(folder, { recursive: true }); }
});

test("rename by the language server: asks for its permission and changes only references", async () => {
  const code = "class A {\n run() {}\n}\nnew A().run(); // run\n";
  const at = (line: number, character: number) => (path: string) =>
    ({ uri: Bun.pathToFileURL(path).href, range: { start: { line, character }, end: { line, character: character + 3 } } });
  const rename = "@@:open a.ts\n@@:symbol A::run\n@@:rename go";
  using host = await open({ "a.ts": code }, { lsp: path => [at(1, 1)(path), at(3, 8)(path)] });
  await host.patch(rename);
  expect(host.text("a.ts")).toBe("class A {\n go() {}\n}\nnew A().go(); // run\n");
  expect(host.permissions[0]).toEqual({ action: "lsp", resources: ["a.ts"] });

  using cross = await open({ "a.ts": code }, { lsp: path => [at(1, 1)(path), at(3, 8)(path + "x")] });
  await expect(cross.patch(rename)).rejects.toThrow();
  using without = await open({ "a.ts": code });
  await expect(without.patch(rename)).rejects.toThrow();
  expect([cross.writes, without.writes]).toEqual([[], []]);
});

test("the main request, compaction and generate carry the same tool texts, so the prompt cache holds", async () => {
  using host = await open({}, { options: { profile: "guided", metrics: false } });
  const code = `- tools.edit(input: string): Promise<string> // ${host.tools.edit!.options.codemode.description.replaceAll("\n", "\n  // ")}`;
  const original = await host.request("none", "model", code);
  const early = await host.request("compaction", "model", code);
  expect(early).toEqual(original);
  const main = await host.request("context", "model", code);
  expect(main).not.toEqual(original);
  for (const kind of ["context", "compaction", "generate"]) expect(await host.request(kind, "model", code)).toEqual(main);
});
