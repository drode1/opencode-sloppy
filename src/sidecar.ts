import { accessSync, constants } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import type { Query, Reference } from "./symbol.js";

const PROTOCOL = "v1";
// Far above the time for the largest accepted file. No answer by then means the sidecar is stuck.
const REQUEST_LIMIT_MS = 30_000;
let selectedSidecar: string | undefined;
let client: SidecarClient | undefined;

export type SidecarSource = {
  current: string;
  base?: string;
  seen?: (first: number, last: number) => boolean;
};

export type Change = { path: string; before: string; after: string };

function sidecarPath() {
  const configured = process.env.OPENCODE_SLOPPY_SIDECAR?.trim();
  if (configured) return configured;
  const here = dirname(fileURLToPath(import.meta.url));
  const root = dirname(here);
  const executable = process.platform === "win32" ? "opencode-sloppy-sidecar.exe" : "opencode-sloppy-sidecar";
  const candidates = [
    join(here, "sidecar", `${process.platform}-${process.arch}`, executable),
    join(root, "dist", "sidecar", `${process.platform}-${process.arch}`, executable),
    join(root, "target", "release", executable),
    join(root, "target", "debug", executable),
  ];
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch {}
  }
  throw new Error("OpenCode Sloppy Rust sidecar is unavailable; install a package with its platform binary");
}

function encode(value: unknown) {
  return Buffer.from(String(value ?? ""), "utf8").toString("base64");
}
function decode(value: string) {
  return Buffer.from(value, "base64").toString("utf8");
}

class SidecarClient {
  private readonly child;
  private readonly lines;
  private pending: { command: string; timer: ReturnType<typeof setTimeout>; resolve: (value: string[]) => void; reject: (error: unknown) => void } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private errorText = "";
  dead = false;

  constructor(executable: string) {
    this.child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on("line", line => this.onLine(line));
    this.child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.errorText = (this.errorText + text).slice(-2048);
    });
    this.child.stdin.on("error", () => {
      // The exit handler reports why the sidecar stopped reading.
    });
    this.child.on("error", error => {
      this.dead = true;
      this.fail(error);
    });
    this.child.on("exit", (code, signal) => {
      this.dead = true;
      this.fail(new Error(this.errorText || `Sloppy sidecar exited (${code ?? signal ?? "unknown"})`));
    });
  }

  private onLine(line: string) {
    const pending = this.pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending = undefined;
    try {
      const parts = line.split("\t");
      if (parts[0] !== PROTOCOL) throw new Error("Sloppy sidecar returned an unsupported protocol");
      if (parts[1] === "error") throw new Error(decode(parts[2] ?? "") || "Sloppy sidecar rejected the request");
      if (parts[1] === "need-lsp") {
        if (parts[2] !== pending.command || parts.length !== 6) throw new Error("Sloppy sidecar returned an invalid LSP request");
        pending.resolve(parts);
        return;
      }
      if (parts[1] !== "ok" || parts[2] !== pending.command)
        throw new Error("Sloppy sidecar returned an invalid response status");
      pending.resolve(parts.slice(3).map(decode));
    } catch (error) {
      pending.reject(error);
    }
  }

  private fail(error: unknown) {
    const pending = this.pending;
    this.pending = undefined;
    clearTimeout(pending?.timer);
    pending?.reject(error);
  }

  call(command: string, fields: string[]) {
    const run = () => this.perform(command, fields);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  private perform(command: string, fields: string[]): Promise<string[]> {
    if (this.dead) return Promise.reject(new Error("Sloppy sidecar is closed"));
    const request = [PROTOCOL, command, ...fields].join("\t") + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error("Sloppy sidecar did not answer in time")), REQUEST_LIMIT_MS);
      this.pending = { command, timer, resolve, reject };
      this.child.stdin.write(request);
    });
  }

  close(reason = new Error("Sloppy sidecar closed")) {
    if (this.dead) return;
    this.dead = true;
    this.fail(reason);
    this.lines.close();
    this.child.kill();
  }
}

function ensureClient() {
  // One that stopped is started again, so a crash does not end editing until OpenCode restarts.
  if (!client || client.dead) client = new SidecarClient(sidecarPath());
  return client;
}

function recordsText(records: Array<{path: string; current: string; base: string; seen?: [number, number]}>) {
  return records.map(record => [
    encode(record.path), encode(record.current), encode(record.base),
    record.seen ? String(record.seen[0]) : "", record.seen ? String(record.seen[1]) : "",
  ].join("\t")).join("\n");
}

function answersText(answers: Array<{path: string; line: number; column: number; references: Reference[]}>) {
  return answers.map(answer => {
    const refs = answer.references.map(reference => [
      encode(reference.uri), String(reference.range.start.line), String(reference.range.start.character),
      String(reference.range.end.line), String(reference.range.end.character),
    ].join("\t")).join("\n");
    return [encode(answer.path), String(answer.line), String(answer.column), encode(refs)].join("\t");
  }).join("\n");
}

export async function plan(
  text: string,
  sources: Array<{path: string; current: string; base: string; seen?: [number, number]}>,
  query?: Query,
): Promise<Change[]> {
  const answers: Array<{path: string; line: number; column: number; references: Reference[]}> = [];
  while (true) {
    const response = await ensureClient().call("plan", [
      encode(text), "1", encode(recordsText(sources)), encode(answersText(answers)),
    ]);
    if (response[0] === "v1" && response[1] === "need-lsp") {
      if (!query) throw new Error("Enable Mason for rename");
      const path = decode(response[3]!);
      const line = Number(response[4]);
      const column = Number(response[5]);
      if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1)
        throw new Error("Sloppy sidecar returned an invalid LSP position");
      answers.push({path, line, column, references: await query(path, line, column)});
      continue;
    }
    if (response.length % 3 !== 0) throw new Error("Sloppy sidecar returned invalid changes");
    const changes: Change[] = [];
    for (let index = 0; index < response.length; index += 3) {
      changes.push({path: response[index]!, before: response[index + 1]!, after: response[index + 2]!});
    }
    return changes;
  }
}

process.once("exit", () => client?.close());