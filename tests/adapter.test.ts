import { expect, test } from "bun:test";
import plugin from "../src/index.js";

async function harness(read: (path: string, offset?: number) => object) {
  const edits: unknown[] = [];
  const patch = {
    options: { permission: "edit", codemode: { pinned: true, description: "" } },
    execute: async (input: unknown, context: object): Promise<unknown> => ({ legacy: input }),
  };
  await plugin.setup({
    location: { directory: "/project" },
    tool: { transform(fn: Function) {
      fn({
        get: (id: string) => id === "read"
          ? { execute: async ({ path, offset }: { path: string; offset?: number }) => ({ output: read(path, offset) }) }
          : { execute: async (input: unknown) => { edits.push(input); return { metadata: { files: ["diff"] } }; } },
        update: (id: string, update: Function) => { expect(id).toBe("patch"); update(patch); },
      });
    } },
  } as unknown as Parameters<typeof plugin.setup>[0]);
  expect(patch.options.permission).toBe("edit");
  expect(patch.options.codemode.description).toContain("@@:open");
  return { edits, run: (patchText: string) => patch.execute({ patchText }, {}) };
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
  expect(await run(patchText)).toEqual({ legacy: { patchText } });
});
