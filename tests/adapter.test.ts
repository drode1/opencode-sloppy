import { expect, test } from "bun:test";
import plugin from "../src/index.js";
import { editInput } from "../src/input.js";

async function harness(read: (path: string, offset?: number) => object, options = {}, onEdit?: (args:{path:string;newString:string})=>void) {
  let after: Function;
  const hooks:Record<string,Function>={};
  const edits: unknown[] = [];
  const make = (id: string) => ({
    description: id,
    options: { permission: "edit", codemode: { pinned: true, description: id } },
    execute: async (input: unknown, context: object): Promise<unknown> => {
      if (id === "edit") { edits.push(input); onEdit?.(input as {path:string;newString:string}); }
      return { legacy: input, metadata: { files: ["diff"] } };
    },
  });
  const tools = { edit: make("edit"), patch: make("patch"), write: make("write") };
  await plugin.setup({
    options,
    location: { directory: import.meta.dir },
    permission: { assert() {} }, session: { hook(name:string,cb:Function) { hooks[name]=cb; } },
    tool: { hook(_name:string,fn:Function) { after=fn; }, transform(fn: Function) {
      fn({
        get: (id: keyof typeof tools | "read") => id === "read"
          ? { execute: async ({ path, offset }: { path: string; offset?: number }) => ({ output: read(path, offset) }) }
          : tools[id],
        update: (id: keyof typeof tools, update: Function) => update(tools[id]),
      });
    } },
  } as unknown as Parameters<typeof plugin.setup>[0]);
  return { edits, tools, hooks, observe:(path:string,content:string)=>after({tool:"read",status:"completed",input:{path},result:{output:{type:"text",offset:1,content}}}), run: (patchText: string) => tools.patch.execute({ patchText }, {}) };
}
const request = "@@:open adapter.test.ts\n@@:find\nold\n@@:rep\nnew";
test("join pages and forward native diff metadata", async () => {
  const { run, edits } = await harness((_, offset) => offset
    ? { type: "text", offset, content: "old" }
    : { type: "text", offset: 1, content: "first", next: 2 });
  expect(await run(request)).toMatchObject({ metadata: { files: ["diff"], engine: "sloppy" } });
  expect(edits).toEqual([{ path: "adapter.test.ts", oldString: "first\nold", newString: "first\nnew" }]);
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
    output: "Sloppy updated: adapter.test.ts",
    metadata: { engine: "sloppy", files: ["diff"], sloppy: { tool: "edit", files: 1, bytes: Buffer.byteLength(request) } },
  });
  expect(edits).toEqual([{ path: "adapter.test.ts", oldString: "old\n", newString: "new\n" }]);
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
    input: request + "\n@@:open engine.test.ts\n@@:find\nmissing\n@@:rep\nother",
  }, {})).rejects.toThrow("no files written");
  expect(edits).toEqual([]);
});
test("a read denial propagates through edit", async () => {
  const { tools, edits } = await harness(() => { throw Error("read denied"); });
  await expect(tools.edit.execute({ input: request }, {})).rejects.toThrow("read denied");
  expect(edits).toEqual([]);
});

test("preview returns diff with zero edit calls",async()=>{
  const {run,edits} = await harness(fixture);
  const result = await run("@@:preview\n"+request);
  expect(result).toMatchObject({output:{preview:expect.stringContaining("+1|new")}});
  expect(edits).toEqual([]);
});
test("legacy profile leaves tools intact",async()=>{
  const {tools} = await harness(fixture,{profile:"legacy"});
  expect(tools.edit.description).toBe("edit");
  expect(tools.patch.description).toBe("patch");
});
test("a physical alias makes the entire batch fail",async()=>{
  const {run,edits} = await harness(fixture);
  await expect(run(request+"\n"+request.replace("adapter","./adapter"))).rejects.toThrow("Duplicate target");
  expect(edits).toEqual([]);
});
for (const external of [true,false]) test(`journal rollback, external change=${external}`,async()=>{
  let text = "old\n";
  const {run,edits} = await harness(path=>({type:"text",offset:1,content:path==="adapter.test.ts"?text:"old\n"}),{},
    ({path,newString})=>{
      if (path === "engine.test.ts") {
        if (external) text = "third party\n";
        throw Error("failed second");
      }
      text = newString;
    });
  await expect(run(request+"\n"+request.replace("adapter","engine"))).rejects.toThrow(external?"Rollback incomplete":"failed second");
  expect(text).toBe(external?"third party\n":"old\n");
  expect(edits).toHaveLength(external?2:3);
});
test("coordinates require a matching session read, including preview",async()=>{
  const {run,observe,edits} = await harness(fixture);
  const op = request.replace("find","find 1");
  await expect(run(op)).rejects.toThrow("Read the requested");
  await observe("adapter.test.ts","changed\n");
  await expect(run(op)).rejects.toThrow("mismatch");
  await observe("adapter.test.ts","old\n");
  await run("@@:preview\n"+op);
  expect(edits).toEqual([]);
  await run(op);
  expect(edits).toHaveLength(1);
});

test("help returns optional syntax without reading or editing",async()=>{
  const {run,edits,tools}=await harness(()=>{throw Error("unexpected read");});
  expect(await run("@@:help")).toMatchObject({output:{preview:expect.stringContaining("@@:symbol")}});
  expect(await tools.edit.execute({input:"@@:help"},{})).toMatchObject({output:expect.stringContaining("@@:preview")});
  expect(edits).toEqual([]);
});
test("syntax recovery does not turn a failed request into a write",async()=>{
  const {run,edits}=await harness(fixture);
  await expect(run(request.replace("@@:find","@@:repn"))).rejects.toThrow("oldName");
  expect(edits).toEqual([]);
});

test("actual context hook renders the configured Code Mode profile",async()=>{
  const {tools,hooks}=await harness(fixture,{profile:"guided",metrics:false});
  const desc=tools.edit.options.codemode.description.replaceAll("\n","\n  // ");
  const event={sessionID:"s",model:{providerID:"p",id:"model"},tools:{execute:{}},
    system:[{type:"text",text:"## Tools\n- tools.edit(input: string): Promise<string> // "+desc}]};
  await hooks.context(event);
  expect(event.system[0].text).toContain("@@:symbol");
  const first=event.system[0].text;
  await hooks.context(event);
  expect(event.system[0].text).toBe(first);
});

test("refuse a block followed by a rename pair before any file is written",async()=>{
  const code="export function drain() {\n  return 1;\n}\n";
  const {run,edits}=await harness(()=>({type:"text",offset:1,content:code}));
  const bad=`@@:open adapter.test.ts\n@@:find\n${code}@@:repn\ndrain\nflush\n`;
  await expect(run(bad)).rejects.toThrow("@@:find\ndrain\n@@:repn\nflush");
  await expect(run("@@:open engine.test.ts\n@@:find\n1\n@@:rep\n2\n"+bad)).rejects.toThrow("Ambiguous");
  expect(edits).toEqual([]);
  await run("@@:open adapter.test.ts\n@@:find\ndrain\n@@:repn\nflush");
  expect(edits).toEqual([{path:"adapter.test.ts",oldString:code,newString:code.replace("drain","flush")}]);
});

test("short rename requires a full read, never writes on preview or ambiguity",async()=>{
  const {run,observe,edits}=await harness(fixture);
  const path="adapter.test.ts";
  const op="@@:open "+path+"\n@@:repn\nold\nnew";
  await expect(run(op)).rejects.toThrow("Read the whole file");
  await observe(path,"old\n");
  await run("@@:preview\n"+op);
  await expect(run(op+"\nextra")).rejects.toThrow();
  expect(edits).toEqual([]);
  await run(op);
  expect(edits).toEqual([{path,oldString:"old\n",newString:"new\n"}]);
});

test("Sloppy keeps Git metadata separate from worktree files, even in preview",async()=>{
  const reads:string[]=[];
  const {run,tools,edits}=await harness(path=>{reads.push(path);return fixture();});
  const batch=request+"\n"+request.replace("adapter.test.ts","../.git");
  await expect(run("@@:preview\n"+batch)).rejects.toThrow("separate");
  await expect(tools.edit.execute({input:batch},{})).rejects.toThrow("separate");
  expect(reads).not.toContain("../.git");
  expect(edits).toEqual([]);
  expect(tools.patch.description).toContain("one repository per call");
  await run(request.replace("adapter.test.ts","../README.md").replace("new","\\@@:open ../.git"));
  expect(edits).toEqual([{path:"../README.md",oldString:"old\n",newString:"@@:open ../.git\n"}]);
});

test("an internal edit snapshot does not expose unseen rows to coordinates or short renames",async()=>{
  let text="old\nhidden\n";
  const {run,observe,edits}=await harness(()=>({...fixture(),content:text}),{},args=>{text=args.newString;});
  await run(request);
  const line=request.replace("find\nold","find 2\nhidden");
  await expect(run(line)).rejects.toThrow("Read the requested");
  await expect(run("@@:open adapter.test.ts\n@@:repn\nhidden\nvisible")).rejects.toThrow("Read the whole");
  expect(edits).toHaveLength(1);
  await observe("adapter.test.ts",text);
  await run(line);
  expect(text).toBe("new\nnew\n");
});
