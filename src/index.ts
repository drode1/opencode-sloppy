import { Plugin } from "@opencode/plugin";
import { editDescription, editDiffString } from "@oh-my-pi/pi-natives";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Metrics, Snapshots, lock, editArgs } from "./state.js";
import type { Reference } from "./symbol.js";
import { relative, resolve } from "node:path";
import { plan, type Change } from "./engine.js";
import { editInput } from "./input.js";

const summary = `Use Sloppy to edit existing files. Example:
@@:open file.ts
@@:find
old
@@:rep
new
Empty @@:rep deletes. @@:repn replaces all (whole words for identifiers). A literal … line on both sides preserves omitted lines. Insert using separate lines: @@:find, exact line, @@:before or @@:after, new lines. Repeat @@:find or @@:open in one call. No +/- prefixes. After read, @@:find 42 or 40-60 restricts lines. Prefix @@:preview on its own line for a dry run. @@:symbol Name or Class::method then @@:before/after or @@:rename newName (local Mason references).`;
const writeHint = "Use write to create files or for an intentional full rewrite. Prefer edit with Sloppy for changes to existing files.";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Execute = NonNullable<ReturnType<Editor["get"]>>["execute"];
type Context = Parameters<Execute>[1];

type Host = Plugin.Context;
const keyFor = (session:string, path:string) => `${session}\0${path}`;

async function apply(text: string, ctx: Host, context: Context, read: Execute, edit: Execute, compact: boolean,
  cache: Snapshots, preview: boolean, lsp?: Execute) {
  const directory = ctx.location.directory;
  const key = (p:string) => keyFor(context.sessionID,targets.get(p) ?? resolve(directory,p));
  const physical = (p:string) => realpath(resolve(directory,p));
  const assert = (action:string, resources:string[]) => ctx.permission.assert({
    sessionID:context.sessionID, agent:context.agent, action, resources, save:[],
    source:{type:"tool",messageID:context.messageID,id:context.id},
  });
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

  const release: Array<() => void> = [];
  const targets = new Map<string,string>();
  try {
    const changes = await plan(text, async path => {
      const current = await snapshot(path);
      const target = await physical(path);
      if ([...targets.values()].includes(target)) throw Error(`Duplicate target: ${path}`);
      release.push(lock(target));
      targets.set(path,target);
      return {current,base:cache.base(key(path),current),
        seen:(first,last)=>cache.seen(key(path),first,last)};
    }, compact, async (path,line,column) => {
      if (!lsp) throw Error("Enable Mason for rename");
      await assert("lsp",[relative(directory,resolve(directory,path))]);
      const response = await lsp({operation:"references",path,line,column},context);
      const refs: Reference[] = JSON.parse(String(response.content)).result;
      if (!Array.isArray(refs) || refs.some(r => fileURLToPath(r.uri) !== targets.get(path)))
        throw Error("Cross-file or unavailable references. Rename cancelled.");
      return refs;
    });
    const files = [];
    if (!preview) {
      const check = async (c: Change, expected: string) => {
        if (await physical(c.path) !== targets.get(c.path) || await snapshot(c.path) !== expected)
          throw Error(`File changed: ${c.path}. Read again.`);
      };
      const journal: Change[] = [];
      if (changes.length > 1) {
        await assert("edit",changes.map(c=>relative(directory,resolve(directory,c.path))));
        for (const c of changes) await check(c,c.before);
      }
      try {
        for (const c of changes) {
          await check(c,c.before);
          context.signal?.throwIfAborted();
          const result = await edit(editArgs(c),context);
          journal.push(c);
          cache.remember(key(c.path),{type:"text",offset:1,content:c.after});
          files.push(...(result.metadata?.files ?? []));
        }
      } catch (error) {
        const remaining = [];
        for (const c of journal.reverse()) {
          cache.forget(key(c.path));
          try {
            await check(c,c.after);
            if (!c.after.trim()) throw Error("Cannot safely reverse empty file");
            await edit(editArgs({...c,before:c.after,after:c.before}),context);
            await check(c,c.before);
          } catch { remaining.push(c.path); }
        }
        if (remaining.length) throw Error(`Rollback incomplete; check: ${remaining.join(", ")}. ${error}`,{cause:error});
        throw error;
      }
    }
    return {files,changes};
  } finally {
    for (const unlock of release) unlock();
  }
}

export default Plugin.define({
  id: "opencode-sloppy",
  async setup(ctx) {
    const options = ctx.options ?? {};
    const cache = new Snapshots();
    const metrics = new Metrics();
    const profile = options.profile ?? "auto";
    if (profile === "legacy" || (options.patch === false && options.edit === false)) return;
    await ctx.tool.hook("execute.after", async event => {
      if (event.status !== "completed") return;
      const path = (event.input as {path?:unknown})?.path;
      if (typeof path !== "string") return;
      if (!["read","write","edit"].includes(event.tool)) return;
      const absolute = resolve(ctx.location.directory,path);
      const key = keyFor(event.sessionID,await realpath(absolute).catch(()=>absolute));
      if (event.tool === "read" && event.result.output)
        cache.remember(key,event.result.output as Parameters<Snapshots["remember"]>[1]);
      if (event.tool === "write" || (event.tool === "edit" && event.result.metadata?.engine !== "sloppy")) cache.forget(key);
    });
    await ctx.session.hook("context", event => {
      const mode = metrics.bind(event.sessionID,`${event.model.providerID}/${event.model.id}`,profile);
      for (const id of ["patch","edit"]) {
        const tool = event.tools[id];
        if (!tool || !tool.description.includes("@@:open")) continue;
        if (mode === "compact") tool.description = summary + (id === "patch" ? " Use *** Begin Patch for file operations." : "");
        if (mode === "guided") tool.description += "\nRead first. For every whole identifier: @@:open a.ts\n@@:find\noldName\n@@:repn\nnewName";
      }
      if (mode === "guided") event.system.push({type:"text",text:"For Sloppy edits read first. Use @@:repn for whole identifiers; @@:find 42 disambiguates a line. Retry with context."});
    });
    const legacy = options.legacyCompatibility !== false;
    await ctx.tool.transform(editor => {
      // Capture both built-ins before replacing edit. Internal writes must never re-enter Sloppy.
      const lsp = editor.get("lsp")?.execute;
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
          const patchOutput = {type:"object",properties:{preview:{type:"string"}},additionalProperties:false};
          if (id === "patch") tool.output = patchOutput;
          tool.freeform = id === "edit" ? { type: "text", field: "input" } : { type: "text" };
          const cm = tool.options?.codemode;
          if (cm && typeof cm === "object")
            tool.options = { ...tool.options, codemode: {
              ...cm, description: summary + extra,
              ...(id === "edit" ? { input: editInput(legacy, true) } : {output:patchOutput}),
            } };
          tool.execute = async (input, context) => {
            const args = input as { patchText?: string; input?: string };
            const text = (id === "patch" ? args.patchText : args.input)?.trimStart().replaceAll("\r\n","\n");
            const start = performance.now();
            const native = !text?.startsWith("@@:");
            const preview = !!text?.startsWith("@@:preview\n");
            const bytes = Buffer.byteLength(text ?? JSON.stringify(input));
            const record = (changes:Change[], error?:string) => options.metrics === false ? {} : {
              sloppy: metrics.record(context.sessionID,id,bytes,Math.round(performance.now()-start),native,preview,changes,error),
            };
            try {
              if (native) {
                if (id === "edit" && !legacy) throw Error("Expected @@:open path");
                const result = await original(input,context);
                return {...result,metadata:{...result.metadata,...record([])}};
              }
              const {files,changes} = await apply(preview ? text!.slice("@@:preview\n".length) : text!,ctx,context,read,edit,
                options.diagnostics !== "full",cache,preview,lsp);
              const content = preview ? "Sloppy preview (no writes):\n" + changes.map(c =>
                `${c.path}\n${editDiffString(c.before,c.after,c.path).diff.slice(0,3000)}`).join("\n").slice(0,12000)
                : `Sloppy updated: ${changes.map(c=>c.path).join(", ")}`;
              return {output:id === "edit" ? content : preview ? {preview:content} : {},content,
                metadata:{files,engine:"sloppy",...record(changes)}};
            } catch (error) {
              record([],String(error));
              throw error;
            }
          };
        });
      }
    });
  },
});
