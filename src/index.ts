import { Plugin } from "@opencode/plugin";
import { editDescription } from "@oh-my-pi/pi-natives";
import { resolve } from "node:path";
import { plan } from "./engine.js";
import { editInput } from "./input.js";

const summary = `Use Sloppy to edit existing files. Example:
@@:open file.ts
@@:find
old
@@:rep
new
Empty @@:rep deletes. @@:repn replaces all (whole words for identifiers). A literal … line on both sides preserves omitted lines. @@:before/@@:after insert beside a unique match. Repeat @@:find or @@:open in one call. No +/- prefixes.`;
const writeHint = "Use write to create files or for an intentional full rewrite. Prefer edit with Sloppy for changes to existing files.";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Execute = NonNullable<ReturnType<Editor["get"]>>["execute"];
type Context = Parameters<Execute>[1];

async function apply(text: string, directory: string, context: Context, read: Execute, edit: Execute, compact: boolean) {
  async function snapshot(path: string) {
    let offset = 1;
    const pages: string[] = [];
    let size = 0;
    while (true) {
      context.signal?.throwIfAborted();
      const { output } = await read(offset === 1 ? { path } : { path, offset }, { ...context, codemode: true });
      if (output?.type !== "text" || output.offset !== offset) throw Error(`Expected text: ${path}`);
      if (output.oversized || output.content.includes("\uFFFD")) throw Error("Unsafe read: oversized line or invalid UTF-8");
      size += output.content.length + Number(offset !== 1);
      if (size > 4_194_304) throw Error(`File exceeds Sloppy limit: ${path}`);
      pages.push(output.content);
      if (!output.next) return pages.join("\n");
      if (output.next <= offset) throw Error("Invalid read pagination");
      offset = output.next;
    }
  }
  const seen = new Set<string>();
  const changes = await plan(text, async path => {
    const key = resolve(directory, path);
    if (seen.has(key)) throw Error(`Duplicate target: ${path}`);
    seen.add(key);
    return snapshot(path);
  }, compact);
  const files = [];
  const done: string[] = [];
  for (const { path, before, after } of changes) {
    try {
      if (await snapshot(path) !== before) throw Error(`File changed: ${path}. Read again.`);
      context.signal?.throwIfAborted();
      const result = await edit({ path, oldString: before, newString: after }, context);
      done.push(path);
      files.push(...(result.metadata?.files ?? []));
    } catch (error) {
      if (!done.length) throw error;
      throw Error(`Completed before failure: ${done.join(", ")}. ${error}`, { cause: error });
    }
  }
  return { files, done };
}

export default Plugin.define({
  id: "opencode-sloppy",
  async setup(ctx) {
    const options = ctx.options ?? {};
    const legacy = options.legacyCompatibility !== false;
    await ctx.tool.transform(editor => {
      // Capture both built-ins before replacing edit. Internal writes must never re-enter Sloppy.
      const edit = editor.get("edit")?.execute;
      const read = editor.get("read")?.execute;
      if (!edit || !read) return;
      if (options.edit !== false && options.preferEditOverWrite !== false)
        editor.update("write", tool => {
          tool.description = writeHint;
          const cm = tool.options?.codemode;
          if (cm && typeof cm === "object")
            tool.options = { ...tool.options, codemode: { ...cm, description: writeHint } };
        });
      for (const id of ["patch", "edit"] as const) {
        if (options[id] === false) continue;
        editor.update(id, tool => {
          const original = tool.execute;
          const extra = id === "patch" ? " For create/delete/move use *** Begin Patch ... *** End Patch." : "";
          tool.description = `${id === "edit" ? "Pass Sloppy text in the input field. " : ""}${summary}${extra}\n${editDescription("sloppy")}`;
          if (id === "edit") tool.input = editInput(legacy);
          tool.freeform = id === "edit" ? { type: "text", field: "input" } : { type: "text" };
          const cm = tool.options?.codemode;
          if (cm && typeof cm === "object")
            tool.options = { ...tool.options, codemode: {
              ...cm, description: summary + extra,
              ...(id === "edit" ? { input: editInput(legacy, true) } : {}),
            } };
          tool.execute = async (input, context) => {
            const args = input as { patchText?: string; input?: string };
            const text = (id === "patch" ? args.patchText : args.input)?.trimStart();
            if (!text?.startsWith("@@:")) {
              if (id === "edit" && !legacy) throw Error("Expected @@:open path");
              return original(input, context);
            }
            const start = performance.now();
            const { files, done } = await apply(text, ctx.location.directory, context, read, edit, options.diagnostics !== "full");
            const content = `Sloppy updated: ${done.join(", ")}`;
            const metrics = options.metrics === false ? {} : {
              sloppy: { tool: id, bytes: Buffer.byteLength(text), files: done.length, ms: Math.round(performance.now() - start) },
            };
            return { output: id === "edit" ? content : {}, content, metadata: { files, engine: "sloppy", ...metrics } };
          };
        });
      }
    });
  },
});
