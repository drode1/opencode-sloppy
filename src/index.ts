import { Plugin } from "@opencode/plugin";
import { editDescription } from "@oh-my-pi/pi-natives";
import { resolve } from "node:path";
import { plan } from "./engine.js";

const summary = "Use Sloppy for existing files: @@:open path, @@:find, literal old lines, @@:rep, literal new lines, each on separate lines. Empty @@:rep deletes. @@:repn replaces all matches (whole words for identifiers). Use a literal … line on both sides to preserve omitted lines. @@:before/@@:after insert beside a unique match. Repeat @@:find or @@:open for more edits. No +/- prefixes. For create/delete/move use *** Begin Patch ... *** End Patch.";
export default Plugin.define({
  id: "opencode-sloppy",
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      const edit = editor.get("edit");
      const read = editor.get("read")?.execute;
      if (!edit || !read) return;
      const readFile = read;
      editor.update("patch", tool => {
        const original = tool.execute;
        tool.description = `${summary}\n${editDescription("sloppy")}`;
        tool.freeform = { type: "text" };
        const cm = tool.options?.codemode;
        if (cm && typeof cm === "object")
          tool.options = { ...tool.options, codemode: { ...cm, description: summary } };
        tool.execute = async (input, context) => {
          const { patchText } = input as { patchText: string };
          if (!patchText.trimStart().startsWith("@@:")) return original(input, context);
          const seen = new Set<string>();
          async function snapshot(path: string) {
            let offset = 1;
            let text = "";
            while (true) {
              const { output } = await readFile(offset === 1 ? { path } : { path, offset }, { ...context, codemode: true });
              if (output?.type !== "text" || output.offset !== offset) throw Error(`Expected text: ${path}`);
              if (output.oversized || output.content.includes("\uFFFD")) throw Error("Unsafe read: oversized line or invalid UTF-8");
              text += (offset === 1 ? "" : "\n") + output.content;
              if (text.length > 4_194_304) throw Error(`File exceeds Sloppy limit: ${path}`);
              if (!output.next) return text;
              if (output.next <= offset) throw Error("Invalid read pagination");
              offset = output.next;
            }
          }
          const changes = await plan(patchText.trimStart(), async path => {
            const key = resolve(ctx.location.directory, path);
            if (seen.has(key)) throw Error(`Duplicate target: ${path}`);
            seen.add(key);
            return snapshot(path);
          });
          const files = [];
          const done: string[] = [];
          for (const { path, before, after } of changes) {
            try {
              if (await snapshot(path) !== before) throw Error(`File changed: ${path}. Read again.`);
              const result = await edit.execute({ path, oldString: before, newString: after }, context);
              done.push(path);
              files.push(...(result.metadata?.files ?? []));
            } catch (error) {
              if (!done.length) throw error;
              throw Error(`Completed before failure: ${done.join(", ")}. ${error}`, { cause: error });
            }
          }
          return { output: {}, content: `Sloppy updated: ${done.join(", ")}`, metadata: { files, engine: "sloppy" } };
        };
      });
    });
  },
});
