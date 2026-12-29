import { createHash } from "node:crypto";
import { diffLineRunsWithin } from "@oh-my-pi/pi-natives";
import type { Change } from "./engine.js";

const locks = new Set<string>();
export function lock(key: string) {
  if (locks.has(key)) throw Error("Concurrent Sloppy edit. Read again.");
  locks.add(key);
  return () => locks.delete(key);
}

function bounded<K,V>(map: Map<K,V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key,value);
  if (map.size > limit) map.delete(map.keys().next().value!);
  return value;
}

type Page = { offset: number; content: string; next?: number; oversized?: boolean; type: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Snapshot = {shown: boolean; text: string; digest: string; offset: number; next?: number};
export class Snapshots {
  private cache = new Map<string, Snapshot>();
  private size = 0;
  forget(key: string) {
    this.size -= this.cache.get(key)?.text.length ?? 0;
    this.cache.delete(key);
  }
  remember(key: string, page: Page, shown = true) {
    const old = this.cache.get(key);
    this.forget(key);
    if (page.type !== "text" || page.oversized || typeof page.content !== "string") return;
    const append = old && old.next === page.offset;
    const text = append ? old.text + "\n" + page.content : page.content;
    if (text.length > 4194304) return;
    while (this.cache.size >= 256 || this.size + text.length > 8388608)
      this.forget(this.cache.keys().next().value!);
    this.size += text.length;
    this.cache.set(key,{shown,text, digest:hash(text), offset:append ? old.offset : page.offset, next:page.next});
  }
  seen(key:string,first:number,last:number) {
    const page = this.cache.get(key);
    return !!page?.shown && first >= page.offset && (!page.next || last < page.next);
  }
  base(key: string, current: string) {
    const old = this.cache.get(key);
    if (!old) return current;
    if (old.offset === 1 && !old.next) return hash(current) === old.digest ? current : old.text;
    const lines = current.split("\n");
    if (hash(lines.slice(old.offset-1,old.next ? old.next-1 : undefined).join("\n")) !== old.digest)
      throw Error("File changed in the last page read. Read again.");
    return current;
  }
}

function stats() {
  return { success:0, failures:0, retries:0, legacy:0, previews:0, lines:0, bytes:0, ms:0,
    errors:{conflict:0, permission:0, ambiguous:0, other:0} };
}
export class Metrics {
  private sessions = new Map<string,string>();
  private totals = new Map<string,ReturnType<typeof stats>>();
  private failed = new Set<string>();
  bind(session: string, model: string, profile: unknown) {
    bounded(this.sessions,session,model,512);
    if (profile !== "auto") return profile;
    const s = this.totals.get(model);
    if (!s || s.success+s.failures < 5) return "standard";
    if (s.failures > s.success/5 || s.legacy > s.success/2) return "guided";
    return s.success >= 10 && !s.failures ? "compact" : "standard";
  }
  record(session: string, tool: string, bytes: number, ms: number, legacy: boolean, preview: boolean, changes: Change[], error?: string) {
    const model = this.sessions.get(session) ?? "unknown";
    const s = bounded(this.totals,model,this.totals.get(model) ?? stats(),128);
    let lines = 0;
    for (const {before,after} of changes) {
      const runs = diffLineRunsWithin(before,after,4096);
      if (runs) for (const run of runs) if (run.added || run.removed) lines += run.count;
    }
    s.bytes += bytes; s.ms += ms; s.lines += lines;
    if (legacy) s.legacy++;
    if (preview) s.previews++;
    if (this.failed.delete(session)) s.retries++;
    if (error !== undefined) {
      s.failures++;
      s.errors[/changed|overlap|concurrent/i.test(error) ? "conflict" : /denied|permission/i.test(error) ?
        "permission" : /ambiguous/i.test(error) ? "ambiguous" : "other"]++;
      if (this.failed.size >= 512) this.failed.delete(this.failed.values().next().value!);
      this.failed.add(session);
    } else s.success++;
    return {model,tool,bytes,ms,legacy,preview,files:changes.length,lines,totals:{...s,errors:{...s.errors}}};
  }
}

// Shrink only when both directions have a unique anchor with context.
export function editArgs({path,before,after}: Change) {
  if (before.length > 32768) {
    const a = before.split("\n"), b = after.split("\n");
    let first = 0, last = 0;
    while (first < Math.min(a.length,b.length) && a[first] === b[first]) first++;
    while (last < Math.min(a.length,b.length)-first && a[a.length-last-1] === b[b.length-last-1]) last++;
    first = Math.max(0, first-2);
    last = Math.max(0, last-2);
    const oldString = a.slice(first,a.length-last).join("\n"), newString = b.slice(first,b.length-last).join("\n");
    if (oldString.trim() && newString.trim() && before.indexOf(oldString) === before.lastIndexOf(oldString) &&
        after.indexOf(newString) === after.lastIndexOf(newString) && before.replace(oldString,()=>newString) === after)
      return {path,oldString,newString};
  }
  return {path,oldString:before,newString:after};
}
