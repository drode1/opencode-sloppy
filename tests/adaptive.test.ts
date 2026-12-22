import {test,expect} from "bun:test";
import {Adaptive} from "../src/adaptive.js";
import {catalog,instructions} from "../src/prompts.js";
import {editInput} from "../src/input.js";

function memory() {
  const data = new Map();
  return {data, get:async (k:string)=>data.get(k), set:async (k:string,v:unknown)=>{data.set(k,v);}};
}
const tokens = (input:number) => async()=>({input,output:10,reasoning:2,cache:{read:50,write:5}});
const model="provider/model";
test("cold profiles, provider isolation and pinned session",async()=>{
  const store=memory(), a=new Adaptive(store,"auto",true);
  for(const id of ["gpt-6.3-astra","claude-opus-5-5","claude-sonnet-5-5","grok-4.7"])
    expect(await a.bind(id,"provider/"+id,"code",tokens(0))).toBe("compact");
  expect(await a.bind("s",model,"code",tokens(1))).toBe("standard");
  for(let i=0;i<5;i++) a.observe("s",false,10,true);
  await a.finish("s",tokens(50));
  expect(await a.bind("s",model,"code",tokens(1))).toBe("standard");
  const b=new Adaptive(store,"auto",true);
  expect(await b.bind("s",model,"code",tokens(1))).toBe("standard");
  expect(await b.bind("fresh",model,"code",tokens(1))).toBe("guided");
  expect(await b.bind("new",model,"direct",tokens(1))).toBe("standard");
  expect(await b.bind("other","other/model","code",tokens(1))).toBe("standard");
  expect(JSON.stringify([...store.data])).not.toContain("provider");
});
test("fallback requires both methods, enough samples and savings, respects opt-out",async()=>{
  const store=memory(), a=new Adaptive(store,"auto",true);
  for(let i=0;i<10;i++) {
    const id="s"+i;
    expect(await a.bind(id,model,"code",tokens(0))).not.toBe("native");
    a.observe(id,i>=5,100,false);
    await a.finish(id,tokens(i<5?100:60));
  }
  expect(await a.bind("new",model,"code",tokens(0))).toBe("native");
  expect(await new Adaptive(store,"auto",false).bind("new",model,"code",tokens(0))).toBe("compact");
});
test("aggregate deltas, concurrent sessions, mixed and empty turns",async()=>{
  const store=memory(), a=new Adaptive(store,"auto",true);
  await Promise.all(["a","b","c","d"].map(async id=>{
    await a.bind(id,model,"code",tokens(10));
    if(id!=="d") {
      a.observe(id,false,2,true);
      a.observe(id,id==="c",5,false);
    }
    await a.finish(id,async()=>({input:12,output:15,reasoning:4,cache:{read:60,write:9}}));
  }));
  expect([...store.data.values()].find(row=>row.sloppy).sloppy).toEqual({tasks:2,success:2,calls:4,failures:2,retries:2,bytes:14,
    input:4,output:10,reasoning:4,read:20,write:8});
});
test("no storage reads or token queries when metrics disabled",async()=>{
  const a=new Adaptive(undefined,"auto",true);
  let reads=0;
  const read=async()=>{reads++;return tokens(0)();};
  await a.bind("s",model,"code",read);
  await a.finish("s",read);
  expect(reads).toBe(0);
});
test("rewrite only exact owned Code Mode descriptions; preserve neighboring tools",()=>{
  for(const id of ["patch","edit"]) {
    const text=`head\n- tools.${id}(text): Promise<{}> // ${instructions(id,"compact",true).replaceAll("\n","\n  // ")}\n- tools.read({})`;
    expect(catalog(text,"standard")).toContain("oldName");
    expect(catalog(text,"compact")).toBe(text);
    expect(catalog(text,"native")).not.toContain("@@:find");
    expect(catalog(text,"guided")).toEndWith("\n- tools.read({})");
    expect(catalog("unrelated "+instructions(id,"compact",true),"guided")).toBe("unrelated "+instructions(id,"compact",true));
  }
});
test("disabled legacy inputs stay disabled and help uses the text channel",()=>{
  const schema=editInput(false,true)["~standard"];
  expect(schema.validate({path:"a",oldString:"old",newString:"new"})).toHaveProperty("issues");
  expect(schema.validate({input:"@@:help"})).toHaveProperty("value");
  expect(schema.validate({input:'{"path":"a","oldString":"old","newString":"new"}'})).toHaveProperty("issues");
});
test("skip unrelated file operations, mixed models and missing stats",async()=>{
  const store=memory(), a=new Adaptive(store,"auto",true);
  await a.bind("add",model,"code",tokens(0));
  a.observe("add",true,9,false,true);
  await a.finish("add",tokens(42));
  await a.bind("mixed",model,"code",tokens(0));
  await a.bind("mixed","other/test","code",tokens(1));
  a.observe("mixed",false,9,false);
  await a.finish("mixed",tokens(50));
  await a.bind("empty",model,"code",tokens(10));
  a.observe("empty",false,9,false);
  await a.finish("empty",tokens(10));
  expect([...store.data.keys()].filter(k=>!k.startsWith("pin-v1-"))).toEqual([]);
  expect(store.data.size).toBe(4);
});
test("native code mode describes the validated legacy object",()=>{
  const text="\n- tools.edit(/** Edit text */ input: string): Promise<string> // "+
    instructions("edit","compact",true).replaceAll("\n","\n  // ");
  expect(catalog(text,"native")).toContain("input: {path:string,oldString:string");
  expect(catalog(text,"guided")).toContain("@@:symbol");
});

for (const [id,profile] of [
  ["cursor/composer-2.5","composer"],
  ["opencode/deepseek-v4.1-flash-free","deepseek"]
] as const) {
  test(`${id}: use compact from the first task and after five successes; respect explicit settings`,async()=>{
    const store=memory();
    const a=new Adaptive(store,"auto",true);
    for (let i=0;i<7;i++) {
      const session=`s${i}`;
      expect(await a.bind(session,id,"code",tokens(0))).toBe("compact");
      a.observe(session,false,100,false);
      await a.finish(session,tokens(100));
    }
    expect(await new Adaptive(store,"auto",true).bind("new",id,"code",tokens(0))).toBe("compact");
    expect(await new Adaptive(store,"compact",true).bind("manual",id,"code",tokens(0))).toBe("compact");
    expect(await new Adaptive(store,"standard",true).bind("manual",id,"direct",tokens(0))).toBe("standard");
    expect(await a.bind("unrelated",profile+"/model","code",tokens(0))).toBe("standard");
    expect(await a.bind("similar","provider/"+profile+"extra","code",tokens(0))).toBe("standard");
    for(let i=0;i<5;i++){
      const session=`n${i}`;
      await a.bind(session,id,"code",tokens(0));
      a.observe(session,true,10,false);
      await a.finish(session,tokens(50));
    }
    expect(await a.bind("native",id,"code",tokens(0))).toBe("native");
  });
}
