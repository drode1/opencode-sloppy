import { accessSync, constants } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// One frame is a header row, `v2 <name> <byte length>...`, followed by the fields without separators.
const PROTOCOL = "v2";
// Far above the time for the largest accepted file. No frame by then means the sidecar is stuck.
const REQUEST_LIMIT_MS = 30_000;
const LF = 10;

// The question itself was answered, and the answer is no: the sidecar may use the message.
export class Refusal extends Error {}
export type Answers = Record<string, (...fields: string[]) => Promise<string[]> | string[]>;
type Frame = { name: string; fields: string[] };
type Waiting = { timer: ReturnType<typeof setTimeout>; resolve: (frame: Frame) => void; reject: (error: unknown) => void };

export function sidecarPath() {
  const configured = process.env.OPENCODE_SLOPPY_SIDECAR?.trim();
  if (configured) return configured;
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const executable = process.platform === "win32" ? "opencode-sloppy-sidecar.exe" : "opencode-sloppy-sidecar";
  const candidate = join(root, "dist", "sidecar", `${process.platform}-${process.arch}`, executable);
  try { accessSync(candidate, constants.X_OK); return candidate; } catch { return undefined; }
}

class Sidecar {
  dead = false;
  private readonly child: ChildProcessWithoutNullStreams;
  private chunks: Buffer[] = [];
  private size = 0;
  private header: { name: string; lengths: number[]; total: number } | undefined;
  private waiting: Waiting | undefined;
  private errorText = "";

  constructor(executable: string) {
    this.child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.dead) return;
      this.chunks.push(chunk);
      this.size += chunk.length;
      try { this.parse(); } catch (error) { this.stop(error); }
    });
    this.child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.errorText = (this.errorText + text).slice(-2048);
    });
    this.child.stdin.on("error", () => {
      // The close handler reports why the sidecar stopped reading.
    });
    this.child.on("error", error => this.stop(error));
    // Not "exit": it can come before the last output has been read.
    this.child.on("close", (code, signal) =>
      this.stop(Error(this.errorText.trim() || `Sloppy sidecar exited (${code ?? signal ?? "unknown"})`)));
  }

  private parse() {
    if (!this.header) {
      const data = this.joined();
      const end = data.indexOf(LF);
      if (end < 0 && data.length < 4096) return;
      const [protocol, name, ...lengths] = data.toString("latin1", 0, Math.max(end, 0)).split(" ");
      if (protocol !== PROTOCOL || !name) throw Error("Sloppy sidecar does not match this plugin version. Reinstall the plugin.");
      const sizes = lengths.map(Number);
      if (!sizes.every(Number.isSafeInteger)) throw Error("Sloppy sidecar sent an invalid frame");
      this.header = { name, lengths: sizes, total: sizes.reduce((sum, size) => sum + size, 0) };
      this.keep(data.subarray(end + 1));
    }
    const { name, lengths, total } = this.header;
    if (this.size < total) return;
    const data = this.joined();
    let at = 0;
    const fields = lengths.map(length => data.toString("utf8", at, at += length));
    this.header = undefined;
    this.keep(data.subarray(total));
    const waiting = this.waiting;
    this.waiting = undefined;
    clearTimeout(waiting?.timer);
    waiting?.resolve({ name, fields });
  }

  private joined() {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0] ?? Buffer.alloc(0);
  }

  private keep(rest: Buffer) {
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
  }

  exchange(name: string, fields: string[]) {
    const data = fields.map(field => Buffer.from(field, "utf8"));
    return new Promise<Frame>((resolve, reject) => {
      if (this.dead) return reject(Error("Sloppy sidecar is closed"));
      const timer = setTimeout(() => this.stop(Error("Sloppy sidecar did not answer in time")), REQUEST_LIMIT_MS);
      this.waiting = { timer, resolve, reject };
      this.child.stdin.write(Buffer.concat([Buffer.from([PROTOCOL, name, ...data.map(field => field.length)].join(" ") + "\n"), ...data]));
    });
  }

  stop(reason: unknown) {
    if (this.dead) return;
    this.dead = true;
    const waiting = this.waiting;
    this.waiting = undefined;
    clearTimeout(waiting?.timer);
    waiting?.reject(reason);
    // Closing the pipes ends it even when it ignores the signal or left a process of its own behind.
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.kill();
  }
}

// Every plan has a process of its own. An answer may wait for a permission prompt while other edits go on, a crash
// ends one edit only, and nothing is left running that would keep the host from exiting.
export async function run(text: string, answers: Answers): Promise<string[]> {
  const path = sidecarPath();
  if (!path) throw Error(`Sloppy has no sidecar for ${process.platform}-${process.arch}`);
  const sidecar = new Sidecar(path);
  try {
    let frame = await sidecar.exchange("plan", [text]);
    while (true) {
      if (frame.name === "done") return frame.fields;
      if (frame.name === "error") throw Error(frame.fields[0]);
      const answer = answers[frame.name];
      if (!answer) throw Error(`Sloppy sidecar asked an unknown question: ${frame.name}`);
      let reply: string[], name = "answer";
      try { reply = await answer(...frame.fields); }
      catch (error) {
        // Any other error goes to the caller as it is: a declined permission has to end the step, not become a message.
        if (!(error instanceof Refusal)) throw error;
        [reply,name] = [[error.message],"failed"];
      }
      frame = await sidecar.exchange(name, reply);
    }
  } finally {
    sidecar.stop(Error("Sloppy sidecar closed"));
  }
}
