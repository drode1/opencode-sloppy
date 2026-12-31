import type { Plugin } from "@opencode/plugin";
import { Adaptive, type Profile } from "./adaptive.js";
import { catalog, instructions } from "./prompts.js";
import { editDiffString } from "@oh-my-pi/pi-natives";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Metrics, Snapshots, lock, editArgs } from "./state.js";
import type { Reference } from "./symbol.js";
import { repo } from "@oh-my-pi/pi-natives/vcs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { plan, type Change } from "./engine.js";
import { editInput } from "./input.js";
import { sidecarPath } from "./sidecar.js";

const writeHint = "Use write to create files or for an intentional full rewrite. Prefer edit with Sloppy for changes to existing files.";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Execute = NonNullable<ReturnType<Editor["get"]>>["execute"];
type Context = Parameters<Execute>[1];

type Host = Plugin.Context;
const keyFor = (session:string, path:string) => `${session}\0${path}`;
// The built-in file tools expand a leading ~, so the same text must name the same file here.
const locate = (directory:string, path:string) => resolve(directory,
  path === "~" || path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\")) ? join(homedir(),path.slice(2)) : path);

// A copied @@:open row must not extend a batch into another repository or its Git metadata.
async function place(directory:string, path:string, target:string) {
  for (const name of [target,locate(directory,path)]) {
    const parts = name.split(sep);
    const git = parts.findIndex(part => process.platform === "win32"
      ? /^(?:\.git|git~\d+)[. ]*(?::.*)?$/i.test(part) : part.toLowerCase() === ".git");
    if (git >= 0) return "git:"+parts.slice(0,git+1).join(sep);
  }
  const root = repo(dirname(target))?.primaryRoot();
  if (root) return "repo:"+await realpath(root);
  const base = await realpath(directory);
  const rel = relative(base,target);
  return "dir:"+(isAbsolute(rel) || rel === ".." || rel.startsWith(".."+sep) ? dirname(target) : base);
}

async function apply(text: string, ctx: Host, context: Context, read: Execute, edit: Execute, compact: boolean,
  cache: Snapshots, preview: boolean, lsp?: Execute) {
  const directory = ctx.location.directory;
  const key = (p:string) => keyFor(context.sessionID,targets.get(p) ?? locate(directory,p));
  const physical = (p:string) => realpath(locate(directory,p));
  const assert = (action:string, resources:string[]) => ctx.permission.assert({
    sessionID:context.sessionID, agent:context.agent, action, resources, save:[],
    source:{type:"tool",messageID:context.messageID,id:context.id},
  });
  async function snapshot(path: string, call = context) {
    let offset = 1;
    const pages: string[] = [];
    let size = 0;
    while (true) {
      call.signal?.throwIfAborted();
      const { output } = await read(offset === 1 ? { path } : { path, offset }, { ...call, codemode: true });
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
  let firstPlace: string | undefined;
  try {
    const changes = await plan(text, async path => {
      const firstRead = targets.size ? undefined : await snapshot(path);
      const target = await physical(path);
      if (targets.size) {
        const [first,physicalFirst] = targets.entries().next().value!;
        firstPlace ??= await place(directory,first,physicalFirst);
        if (await place(directory,path,target) !== firstPlace)
          throw Error(`Use a separate call for ${path} outside the repository of ${first}. Escape literal @@:open rows with a leading backslash.`);
      }
      const current = firstRead ?? await snapshot(path);
      if ([...targets.values()].includes(target)) throw Error(`Duplicate target: ${path}`);
      release.push(lock(target));
      targets.set(path,target);
      return {current,base:cache.base(key(path),current),
        seen:(first,last)=>cache.seen(key(path),first,last)};
    }, compact, async (path,line,column) => {
      if (!lsp) throw Error("Enable Mason for rename");
      await assert("lsp",[relative(directory,locate(directory,path))]);
      const response = await lsp({operation:"references",path,line,column},context);
      const refs: Reference[] = JSON.parse(String(response.content)).result;
      if (!Array.isArray(refs) || refs.some(r => fileURLToPath(r.uri) !== targets.get(path)))
        throw Error("Cross-file or unavailable references. Rename cancelled.");
      return refs;
    });
    const files = [];
    if (!preview) {
      const check = async (c: Change, expected: string, call = context) => {
        if (await physical(c.path) !== targets.get(c.path) || await snapshot(c.path,call) !== expected)
          throw Error(`File changed: ${c.path}. Read again.`);
      };
      const journal: Array<Change & {written:string}> = [];
      if (changes.length > 1) {
        await assert("edit",changes.map(c=>relative(directory,locate(directory,c.path))));
        for (const c of changes) await check(c,c.before);
      }
      try {
        for (const c of changes) {
          await check(c,c.before);
          context.signal?.throwIfAborted();
          const result = await edit(editArgs(c),context);
          // A formatter may have changed the text after the write. Rollback must start from what is on disk.
          const entry = {...c,written:c.after};
          journal.push(entry);
          if (changes.length > 1) entry.written = await snapshot(c.path);
          cache.remember(key(c.path),{type:"text",offset:1,content:c.after},false);
          files.push(...(result.metadata?.files ?? []));
        }
      } catch (error) {
        const remaining = [];
        // A cancelled call must still put back the files it has written.
        const undo = {...context,signal:new AbortController().signal};
        for (const c of journal.reverse()) {
          cache.forget(key(c.path));
          try {
            await check(c,c.written,undo);
            if (!c.written.trim()) throw Error("Cannot safely reverse empty file");
            await edit(editArgs({path:c.path,before:c.written,after:c.before}),undo);
            await check(c,c.before,undo);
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

// `Plugin.define` only returns its argument. Doing the same here keeps @opencode/plugin a type-only import:
// OpenCode then neither installs its ~220 packages with the plugin nor loads its module graph on start.
const define = ((plugin: unknown) => plugin) as typeof Plugin.define;

export default define({
  id: "opencode-sloppy",
  async setup(ctx) {
    const options = ctx.options ?? {};
    const cache = new Snapshots();
    const metrics = new Metrics();
    const profile = options.profile ?? "auto";
    if (profile === "legacy" || (options.patch === false && options.edit === false)) return;
    if (!sidecarPath()) {
      console.warn(`Sloppy: no sidecar for ${process.platform}-${process.arch}, the built-in tools stay in place`);
      return;
    }
    await ctx.tool.hook("execute.after", async event => {
      if (event.status !== "completed") return;
      const path = (event.input as {path?:unknown})?.path;
      if (typeof path !== "string") return;
      if (!["read","write","edit"].includes(event.tool)) return;
      const absolute = locate(ctx.location.directory,path);
      const key = keyFor(event.sessionID,await realpath(absolute).catch(()=>absolute));
      if (event.tool === "read" && event.result.output)
        cache.remember(key,event.result.output as Parameters<Snapshots["remember"]>[1]);
      if (event.tool === "write" || (event.tool === "edit" && event.result.metadata?.engine !== "sloppy")) cache.forget(key);
    });
    const legacy = options.legacyCompatibility !== false;
    const adaptive = new Adaptive(options.metrics === false ? undefined : ctx.storage, profile,
      legacy && options.nativeFallback !== false);
    type Request = Parameters<Parameters<typeof ctx.session.hook<"context">>[1]>[0];
    const nameOf = ({model}: Request) => `${model.providerID}/${model.id}`;
    const modeOf = ({tools}: Request) => tools.patch || tools.edit ? "direct" : "code";
    const describe = (event: Request, mode: Profile) => {
      for (const id of ["patch","edit"]) {
        const tool = event.tools[id];
        if (tool?.description === instructions(id,"compact",false)) tool.description = instructions(id,mode,false);
      }
      event.system.forEach((part,i) => {
        if (part.type==="text" && part.text.includes(" // Sloppy"))
          event.system[i]={...part,text:catalog(part.text,mode)};
      });
    };
    await ctx.session.hook("context", async event => {
      const {sessionID} = event, name = nameOf(event);
      const mode = await adaptive.bind(sessionID,name,modeOf(event),
        async () => (await ctx.session.get({sessionID})).tokens);
      metrics.bind(sessionID,name,mode);
      describe(event,mode);
    });
    // OpenCode builds these requests from the original tool texts. Different texts would miss the prompt cache.
    for (const kind of ["compaction","generate"] as const)
      await ctx.session.hook(kind, async event => {
        const mode = await adaptive.pinned(event.sessionID,nameOf(event),modeOf(event));
        if (mode) describe(event,mode);
      });
    await ctx.session.hook("experimental.idle", async ({sessionID}) => {
      await adaptive.finish(sessionID,async () => (await ctx.session.get({sessionID})).tokens);
    });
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
          tool.description = instructions(id,"compact",false);
          if (id === "edit") tool.input = editInput(legacy);
          const patchOutput = {type:"object",properties:{preview:{type:"string"}},additionalProperties:false};
          if (id === "patch") tool.output = patchOutput;
          tool.freeform = id === "edit" ? { type: "text", field: "input" } : { type: "text" };
          const cm = tool.options?.codemode;
          if (cm && typeof cm === "object")
            tool.options = { ...tool.options, codemode: {
              ...cm, description: instructions(id,"compact",true),
              ...(id === "edit" ? { input: editInput(legacy, true) } : {output:patchOutput}),
            } };
          tool.execute = async (input, context) => {
            const args = input as { patchText?: string; input?: string };
            const text = (id === "patch" ? args.patchText : args.input)?.trimStart().replaceAll("\r\n","\n");
            if (text?.trim()==="@@:help") {
              const content=instructions(id,"guided",true);
              return {output:id==="patch"?{preview:content}:content,content};
            }
            const start = performance.now();
            const native = !text?.startsWith("@@:");
            const preview = !!text?.startsWith("@@:preview\n");
            const bytes = Buffer.byteLength(text ?? JSON.stringify(input));
            const fileOp = native && id==="patch" && /^\*\*\* (?:(?:Add|Delete) File|Move to):/m.test(text ?? "");
            const record = (changes:Change[], error?:string) => options.metrics === false ? {} : {
              sloppy: {...metrics.record(context.sessionID,id,bytes,Math.round(performance.now()-start),native,preview,changes,error),
                ...(!preview ? adaptive.observe(context.sessionID,native,bytes,error!==undefined,fileOp) : {})},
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
              if (!native && error instanceof Error && error.message.startsWith("Overlapping") && text?.includes("@@:repn"))
                throw Error(error.message+" Use one @@:repn per identifier: it replaces every whole match.",{cause:error});
              if (!native && error instanceof Error && /^(Expected @@:|Expected one replacement|Expected one declaration|Invalid line range)/.test(error.message))
                throw Error(error.message+"\n"+instructions(id,"guided",true),{cause:error});
              throw error;
            }
          };
        });
      }
    });
  },
});
