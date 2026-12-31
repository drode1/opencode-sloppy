import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";

type Store = Pick<Plugin.Context["storage"],"get"|"set">;
export type Profile = "compact"|"standard"|"guided"|"native";
type Tokens = {input:number;output:number;reasoning:number;cache:{read:number;write:number}};
function counters() {
  return {tasks:0, success:0, calls:0, failures:0, retries:0, bytes:0,
    input:0, output:0, reasoning:0, read:0, write:0};
}
type Counts = ReturnType<typeof counters>;
const empty = () => ({sloppy:counters(), native:counters()});
type History = ReturnType<typeof empty>;

function valid(value:unknown):History {
  const h = empty();
  for (const engine of ["sloppy","native"] as const) {
    const row = (value as History)?.[engine];
    if (!row || row.success > row.tasks || !Object.keys(h[engine]).every(k=>Number.isSafeInteger(row[k as keyof Counts]) && row[k as keyof Counts]>=0)) continue;
    for (const k of Object.keys(h[engine]) as (keyof Counts)[]) {
      h[engine][k]=row[k];
    }
  }
  return h;
}
function perSuccess(c:Counts) {
  return c.success ? (c.input+c.output+c.reasoning+c.read+c.write)/c.success : Infinity;
}
export function choose(model:string, h:History, fallback:boolean):Profile {
  const s=h.sloppy, n=h.native;
  if (fallback && s.tasks>=5 && n.tasks>=5 && n.success>=4 &&
      n.success/n.tasks >= s.success/s.tasks && perSuccess(n)<0.85*perSuccess(s)) return "native";
  if (s.calls>=5 && s.failures>s.calls/5) return "guided";
  if (/^(?:composer|deepseek)(?:-|$)/i.test(model.slice(model.indexOf("/")+1))) return "compact";
  if (s.success>=5 && s.failures<=s.calls/10) return "compact";
  return /(?:astra|claude-(?:opus|sonnet)|grok)/i.test(model.split("/").slice(1).join("/")) ? "compact" : "standard";
}

type Turn = {key:string; start?:Tokens; tally:Counts; native?:boolean;
  mixed:boolean; failed:boolean; profile:Profile; history:History};
const hashed = (s:string) => createHash("sha256").update(s).digest("hex");
const profileKey = (model:string,mode:string) => "profiles-v1-"+hashed(JSON.stringify([model,mode]));
const pinKey = (pin:string) => "pin-v1-"+hashed(pin);
const writes = new Map<string,Promise<void>>();
export class Adaptive {
  private turns = new Map<string,Turn>();
  private pins = new Map<string,Profile>();
  constructor(private store:Store|undefined, private profile:unknown, private fallback:boolean) {}

  private async restore(pin:string):Promise<Profile|undefined> {
    const cached = this.pins.get(pin);
    if (cached || this.profile!=="auto") return cached;
    const saved = await this.store?.get(pinKey(pin)).catch(()=>undefined);
    return saved==="compact" || saved==="standard" || saved==="guided" || (saved==="native" && this.fallback) ? saved : undefined;
  }

  // The profile the session already uses with this model. Starts no turn and chooses nothing new.
  pinned(session:string,model:string,mode:string) {
    return this.restore(session+"\0"+profileKey(model,mode));
  }

  async bind(session:string,model:string,mode:string,read:()=>Promise<Tokens>) {
    const current = this.turns.get(session);
    const key = profileKey(model,mode);
    if (current?.key===key) return current.profile;
    const pin = session+"\0"+key;
    const history = valid(await this.store?.get(key).catch(()=>undefined));
    const restored = await this.restore(pin);
    const profile:Profile = restored ?? (this.profile==="auto" ? choose(model,history,this.fallback)
      : this.profile==="native" && this.fallback ? "native" : this.profile==="compact" || this.profile==="guided" ? this.profile : "standard");
    if (this.pins.size>=512) this.pins.delete(this.pins.keys().next().value!);
    this.pins.set(pin,profile);
    if (!restored && this.profile==="auto")
      await this.store?.set(pinKey(pin),profile).catch(()=>console.warn("Sloppy: unable to persist session profile"));
    if (this.turns.size>=512) this.turns.delete(this.turns.keys().next().value!);
    const start = this.store ? await read().catch(()=>undefined) : undefined;
    this.turns.set(session,{key,start,tally:counters(),mixed:!!current,failed:false,profile,history});
    return profile;
  }

  observe(session:string,native:boolean,bytes:number,error:boolean,exclude=false) {
    const t = this.turns.get(session);
    if (!t) return {};
    if (exclude || (t.native!==undefined && t.native!==native)) t.mixed=true;
    t.native=native;
    t.tally.calls++;
    t.tally.bytes+=bytes;
    if (t.failed) t.tally.retries++;
    t.failed=error;
    if (error) t.tally.failures++;
    return {profile:t.profile,history:t.history};
  }

  async finish(session:string,read:()=>Promise<Tokens>) {
    const t=this.turns.get(session);
    this.turns.delete(session);
    const store=this.store;
    if (!store || !t?.start || t.mixed || t.native===undefined) return;
    const end=await read().catch(()=>undefined);
    if (!end) return;
    const delta=t.tally;
    for (const k of ["input","output","reasoning"] as const) delta[k]=end[k]-t.start[k];
    for (const k of ["read","write"] as const) delta[k]=end.cache[k]-t.start.cache[k];
    if (Object.values(delta).some(x=>x<0 || !Number.isSafeInteger(x)) || delta.input+delta.output+delta.reasoning+delta.read+delta.write===0) return;
    delta.tasks=1;
    delta.success=Number(!t.failed);
    // Serialize read/modify/write across locations in this process.
    const task=(writes.get(t.key) ?? Promise.resolve()).then(async()=>{
      const history=valid(await store.get(t.key));
      const row=history[t.native?"native":"sloppy"];
      for (const k of Object.keys(row) as (keyof Counts)[]) row[k]+=delta[k];
      await store.set(t.key,history);
    }).catch(()=>{ console.warn("Sloppy: unable to persist aggregate metrics"); });
    writes.set(t.key,task);
    await task;
    if (writes.get(t.key)===task) writes.delete(t.key);
  }
}
