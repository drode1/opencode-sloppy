import { test, expect } from "bun:test";
import { plan } from "../src/engine.js";
import { Snapshots, editArgs, Metrics, lock } from "../src/state.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { wasmGrammarFor } from "@oh-my-pi/pi-natives";

const edit = (s:string, op:string, base?:string, path="a.txt") =>
  plan(`@@:open ${path}\n${op}`, async () => ({current:s,base})).then(([c])=>c.after);
const replace = "@@:find\nold\n@@:rep\nnew";

test("coordinates and ambiguity advice",async()=>{
  const s = "old\nx\nold\n";
  await expect(edit(s,replace)).rejects.toThrow("@@:find 3");
  for (const range of ["3","2-3"])
    expect(await edit(s,replace.replace("find",`find ${range}`))).toBe("old\nx\nnew\n");
  for (const range of ["0","2","3-1","3-9"])
    await expect(edit(s,replace.replace("find",`find ${range}`))).rejects.toThrow();
});
test("preserve an unrelated external insertion, reject overlap and stale repn", async()=>{
  const base = "x\nold\ny\n";
  expect(await edit("external\n"+base,replace,base)).toBe("external\nx\nnew\ny\n");
  for (const current of ["x\nchanged\ny\n","x\nold!\ny\n","old\n"+base])
    await expect(edit(current,replace,base)).rejects.toThrow("changed");
  await expect(edit("external\n"+base,replace.replace("rep","repn"),base)).rejects.toThrow("changed");
});
test("recover indentation with CRLF",async()=>{
  expect(await edit("  old\r\n    child\r\n","@@:find\nold\n  child\n@@:rep\nnew")).toBe("  new\r\n");
});
test("safe syntax and operation limits",async()=>{
  await expect(edit("function old() {}\n",replace.replace("new","("),undefined,"a.ts")).rejects.toThrow();
  await expect(edit("old",Array(129).fill(replace).join("\n"))).rejects.toThrow("Split");
  await expect(edit("old",replace+"\n@@:rep\nhidden")).rejects.toThrow();
});
test("large exact and native edits, small reversible edit args",async()=>{
  const s = Array.from({length:10000},(_,i)=>`value ${i}`).join("\n");
  for (const op of ["rep","repn"]) {
    const after = await edit(s,`@@:find\nvalue 5678\n@@:${op}\nupdated`);
    expect(after).toBe(s.replace("value 5678","updated"));
    const args = editArgs({path:"a",before:s,after});
    expect(args.oldString.length).toBeLessThan(100);
    expect(s.replace(args.oldString,args.newString)).toBe(after);
  }
});
test("per-session pages, conflict detection, release",()=>{
  const c = new Snapshots();
  c.remember("a",{type:"text",offset:1,content:"old",next:2});
  expect(()=>c.base("a","changed\nrest")).toThrow();
  c.remember("a",{type:"text",offset:2,content:"rest"});
  expect(c.base("a","changed\nrest")).toBe("old\nrest");
  expect(c.base("b","changed")).toBe("changed");
  const unlock = lock("shared");
  expect(()=>lock("shared")).toThrow("Concurrent");
  unlock();
  lock("shared")();
});
test("metrics do not retain paths and adaptive profiles are model-specific",()=>{
  const m = new Metrics();
  expect(m.bind("s","one","auto")).toBe("standard");
  for (let i=0;i<10;i++) m.record("s","edit",10,1,false,false,[]);
  expect(m.bind("s","one","auto")).toBe("compact");
  expect(m.bind("s","two","auto")).toBe("standard");
  for (let i=0;i<5;i++) m.record("s","patch",10,1,false,false,[],"ambiguous: personal.txt");
  expect(m.bind("s","two","auto")).toBe("guided");
  const result = m.record("s","edit",10,1,true,false,[]);
  expect(result.totals).toMatchObject({failures:5,success:1,retries:5,legacy:1,errors:{ambiguous:5}});
  expect(JSON.stringify(result)).not.toContain("personal");
});
for (const [path,s,comment] of [
  ["a.ts","export function run() {}\n","// hi"],
  ["a.go","package main\nfunc run() {}\n","// hi"],
  ["a.py","def run():\n    pass\n","# hi"],
  ["a.php","<?php\nclass A {\n public function run() {}\n}\n","// hi"],
]) test(`structural insertion: ${path}`,async()=>{
  const task = edit(s,`@@:symbol ${path.endsWith("php")?"A::":""}run\n@@:before\n${comment}`,undefined,path);
  if (path.endsWith("php") && !existsSync(`${homedir()}/.omp/natives/grammars/${wasmGrammarFor({path})!.file}`))
    await expect(task).rejects.toThrow("grammar");
  else expect(await task).toContain(comment+"\n");
});
test("reject ambiguous declarations, stale references and collisions",async()=>{
  const code = "class A {\n run() {}\n}\nclass B {\n run() {}\n}\n";
  await expect(edit(code,"@@:symbol run\n@@:after\n// hi",undefined,"a.ts")).rejects.toThrow("found 2");
  expect(await edit(code,"@@:symbol A::run\n@@:after\n// hi",undefined,"a.ts")).toContain(" run() {}\n // hi\n}");
  const rename = (name:string)=>plan(`@@:open a.ts\n@@:symbol A::run\n@@:rename ${name}`,async()=>code,true,async()=>[]);
  await expect(rename("B")).rejects.toThrow("fresh");
  await expect(rename("renamed")).rejects.toThrow("Missing declaration");
});

test("reject overlapping anchors even when their minimal diffs are adjacent",async()=>{
  await expect(edit("old\n",replace+"\n@@:find\nold\n@@:rep\nold2")).rejects.toThrow("Overlapping");
});

test("recover only a unique common indent",async()=>{
  const op = "@@:find\n\ta\n\tb\n@@:rep\n\tc";
  const s = "   a\n   b\n";
  expect(await edit(s,op)).toBe("   c\n");
  await expect(edit(s+s,op)).rejects.toThrow();
});

test("recover model insertion formats only at a unique line",async()=>{
  const s = "export function foo() {\n  return 2;\n}\n";
  for (const op of ["@@:before export function foo","@@:before\nexport function foo()","@@:find export function foo() {\n@@:before"])
    expect(await edit(s,op+"\n// public\n",undefined,"service.ts")).toBe("// public\n"+s);
  await expect(edit(s+s,"@@:before export function foo\n// public")).rejects.toThrow();
  await expect(edit(s,"@@:before export function fo\n// public")).rejects.toThrow();
});

test("strict short rename pairs, original coordinates and identifier boundaries",async()=>{
  const s="drain drainAll drain\nold\nend\n";
  const op="@@:repn\ndrain\nflush";
  expect(await edit(s,op+"\n")).toBe("flush drainAll flush\nold\nend\n");
  expect(await edit(s,"@@:repn\nold\nOLD\n@@:repn\nend\nEND\n")).toBe("drain drainAll drain\nOLD\nEND\n");
  for(const bad of [op+"\nmore",op+"\n@@:repn\nflush\nthird",op+"\n@@:find\nold\n@@:rep\nx",
    "@@:repn\nold\nend", "@@:repn\nold\nold","@@:repn\ndrai\nflush","@@:repn\nold\na b"])
    await expect(edit(s,bad)).rejects.toThrow();
  await expect(edit("x\n"+s,op,s)).rejects.toThrow("changed");
});
