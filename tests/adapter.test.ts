import { expect, test } from "bun:test";
import plugin from "../src/index.js";
import { editInput } from "../src/input.js";

async function harness(read: (path: string, offset?: number) => object, options = {}) {
  const edits: unknown[] = [];
  const make = (id: string) => ({
    description: id,
    options: { permission: "edit", codemode: { pinned: true, description: id } },
    execute: async (input: unknown, context: object): Promise<unknown> => {
      if (id === "edit") edits.push(input);
      return { legacy: input, metadata: { files: ["diff"] } };
    },
  });
  const tools = { edit: make("edit"), patch: make("patch"), write: make("write") };
  await plugin.setup({
    options,
    location: { directory: "/project" },
    tool: { transform(fn: Function) {
      fn({
        get: (id: keyof typeof tools | "read") => id === "read"
          ? { execute: async ({ path, offset }: { path: string; offset?: number }) => ({ output: read(path, offset) }) }
          : tools[id],
        update: (id: keyof typeof tools, update: Function) => update(tools[id]),
      });
    } },
  } as unknown as Parameters<typeof plugin.setup>[0]);
  return { edits, tools, run: (patchText: string) => tools.patch.execute({ patchText }, {}) };
}
const request = "@@:open file.txt\n@@:find\nold\n@@:rep\nnew";
test("join pages and forward native diff metadata", async () => {
  const { run, edits } = await harness((_, offset) => offset
    ? { type: "text", offset, content: "old" }
    : { type: "text", offset: 1, content: "first", next: 2 });
  expect(await run(request)).toMatchObject({ metadata: { files: ["diff"], engine: "sloppy" } });
  expect(edits).toEqual([{ path: "file.txt", oldString: "first\nold", newString: "first\nnew" }]);
});
test("stale read stops before edit", async () => {
  let reads = 0;
  const { run, edits } = await harness(() => ({ type: "text", offset: 1, content: reads++ ? "changed" : "old" }));
  await expect(run(request)).rejects.toThrow("File changed");
  expect(edits).toHaveLength(0);
});
test("legacy input passed through unchanged", async () => {
  const { run } = await harness(() => { throw Error("unexpected read"); });
  const patchText = "*** Begin Patch\n*** Add File: new.txt\n+hello\n*** End Patch";
  expect(await run(patchText)).toMatchObject({ legacy: { patchText } });
});

const fixture = () => ({ type: "text", offset: 1, content: "old\n" });
test("edit accepts Sloppy and keeps string result, metadata and native permission", async () => {
  const { tools, edits } = await harness(fixture);
  expect(tools.edit.options.permission).toBe("edit");
  expect(tools.edit.options.codemode.description).toContain("@@:open");
  expect(tools.write.description).toContain("intentional full rewrite");
  expect(await tools.edit.execute({ input: request }, {})).toMatchObject({
    output: "Sloppy updated: file.txt",
    metadata: { engine: "sloppy", files: ["diff"], sloppy: { tool: "edit", files: 1, bytes: Buffer.byteLength(request) } },
  });
  expect(edits).toEqual([{ path: "file.txt", oldString: "old\n", newString: "new\n" }]);
});
test("legacy edit keeps exact substring and replaceAll semantics", async () => {
  const { tools, edits } = await harness(() => { throw Error("must not plan"); });
  const args = { path: "a", oldString: "a", newString: "", replaceAll: true };
  expect(editInput(true)["~standard"].validate(args)).toEqual({ value: args });
  expect(await tools.edit.execute(args, {})).toMatchObject({ legacy: args });
  expect(edits).toEqual([args]);
  for (const invalid of [{ ...args, input: request }, { ...args, replaceAll: "false" }, {}, null])
    expect(editInput(true)["~standard"].validate(invalid)).toHaveProperty("issues");
  expect(editInput(false)["~standard"].validate(args)).toHaveProperty("issues");
});
test("independent flags preserve write, patch and disable metrics", async () => {
  const { tools } = await harness(fixture, { patch: false, preferEditOverWrite: false, metrics: false });
  expect(tools.patch.description).toBe("patch");
  expect(tools.write.description).toBe("write");
  const result = await tools.edit.execute({ input: request }, {});
  expect(result).not.toHaveProperty("metadata.sloppy");
  const other = await harness(fixture, { edit: false });
  expect(other.tools.edit.description).toBe("edit");
  expect(other.tools.write.description).toBe("write");
  expect(other.tools.patch.description).toContain("@@:open");
});
test("cancellation stops before writing", async () => {
  const { tools, edits } = await harness(fixture);
  await expect(tools.edit.execute({ input: request }, { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(edits).toHaveLength(0);
});
test("Cursor can submit native edit, Code Mode advertises just one required string", () => {
  const direct = editInput(true)["~standard"].jsonSchema.input();
  expect(direct.required).not.toContain("input");
  expect(direct.properties).toHaveProperty("oldString");
  const cm = editInput(true, true)["~standard"].jsonSchema.input();
  expect(Object.keys(cm.properties)).toEqual(["input"]);
  expect(cm.required).toEqual(["input"]);
});
test("a partial rejection on a later file makes zero writes", async () => {
  const { tools, edits } = await harness(fixture);
  await expect(tools.edit.execute({
    input: request + "\n@@:open other.txt\n@@:find\nmissing\n@@:rep\nother",
  }, {})).rejects.toThrow("no files written");
  expect(edits).toEqual([]);
});
test("a read denial propagates through edit", async () => {
  const { tools, edits } = await harness(() => { throw Error("read denied"); });
  await expect(tools.edit.execute({ input: request }, {})).rejects.toThrow("read denied");
  expect(edits).toEqual([]);
});
