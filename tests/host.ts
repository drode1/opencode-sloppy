import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import plugin from "../src/index.js";

type Setup = Parameters<typeof plugin.setup>[0];
export type Permission = { action: string; resources: string[] };
type Options = {
  options?: Record<string, unknown>;
  page?: number;
  format?: (path: string, text: string) => string;
  onRead?: (path: string) => void | Promise<void>;
  onEdit?: (path: string) => void;
  onAssert?: (permission: Permission) => void;
  lsp?: (path: string, line: number, column: number) => unknown[];
};

const profile = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

// OpenCode's side of the plugin with real files: read returns pages, edit replaces one exact match, and a formatter
// may run after the write. The plugin sees nothing but these tools, hooks and permissions.
export async function open(files: Record<string, string>, setup: Options = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "sloppy-host-")));
  const at = (path: string) => resolve(directory, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  const text = (path: string) => readFileSync(at(path), "utf8");
  const put = (path: string, content: string) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), content);
  };
  for (const [path, content] of Object.entries(files)) put(path, content);

  const permissions: Permission[] = [];
  const writes: string[] = [];
  const native: unknown[] = [];
  const hooks: Record<string, (event: any) => Promise<void>> = {};
  const page = (path: string, offset = 1, limit = setup.page ?? Infinity) => {
    const lines = text(path).split("\n");
    const next = offset - 1 + limit;
    return { type: "text", offset, content: lines.slice(offset - 1, next).join("\n"), ...(next < lines.length ? { next: next + 1 } : {}) };
  };
  const tool = (id: string, execute: (input: any, context: any) => Promise<any>) => ({
    description: `built-in ${id}`, input: {}, execute,
    options: { permission: id === "read" ? "read" : "edit", codemode: { pinned: true, description: `built-in ${id}` } },
  }) as Record<string, any>;
  const tools: Record<string, ReturnType<typeof tool>> = {
    read: tool("read", async ({ path, offset, limit }) => {
      await setup.onRead?.(path);
      return { output: page(path, offset, limit) };
    }),
    edit: tool("edit", async ({ path, oldString, newString }) => {
      setup.onEdit?.(path);
      const before = text(path);
      if (before.split(oldString).length !== 2) throw Error("oldString must match once");
      const after = before.replace(oldString, () => newString);
      put(path, setup.format?.(path, after) ?? after);
      writes.push(path);
      return { output: "edited", metadata: { files: [{ path }] } };
    }),
    patch: tool("patch", async input => { native.push(input); return { output: {}, metadata: { files: [] } }; }),
    write: tool("write", async () => ({})),
  };
  if (setup.lsp) tools.lsp = tool("lsp", async ({ path, line, column }) =>
    ({ content: JSON.stringify({ result: setup.lsp!(at(path), line, column) }) }));

  const storage = new Map<string, unknown>();
  await plugin.setup({
    options: setup.options ?? {}, location: { directory },
    permission: { async assert({ action, resources }: Permission) {
      permissions.push({ action, resources });
      setup.onAssert?.({ action, resources });
    } },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { storage.set(key, value); } },
    session: { get: async () => ({ tokens: profile }), hook: async (name: string, run: any) => { hooks[name] = run; } },
    tool: {
      hook: async (name: string, run: any) => { hooks[name] = run; },
      transform: async (run: any) => run({ get: (id: string) => tools[id], update: (id: string, change: any) => tools[id] && change(tools[id]) }),
    },
  } as unknown as Setup);

  // A call as the model makes it, with the hook OpenCode runs after it.
  const call = async (id: string, input: Record<string, unknown>, context: Record<string, unknown> = {}) => {
    const result = await tools[id]!.execute(input, { sessionID: "session", agent: "build", messageID: "message", id: "call", ...context });
    await hooks["execute.after"]?.({ tool: id, status: "completed", sessionID: "session", input, result });
    return result;
  };
  // What the model is told about the tools in one kind of request.
  const request = async (kind: string, model = "model", system = "") => {
    const event = {
      sessionID: "session", model: { providerID: "provider", id: model }, messages: [], options: {},
      system: system ? [{ type: "text", text: system }] : [],
      tools: Object.fromEntries(Object.entries(tools).map(([id, { description }]) => [id, { description, input: {} }])),
    };
    await hooks[kind]?.(event);
    return event;
  };
  return {
    directory, tools, text, put, permissions, writes, native, call, request,
    patch: (patchText: string, context?: Record<string, unknown>) => call("patch", { patchText }, context),
    read: (path: string, offset?: number, limit?: number) => call("read", { path, offset, limit }),
    [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }),
  };
}

export const change = (path: string, from: string, to: string, range = "") =>
  `@@:open ${path}\n@@:find${range && " " + range}\n${from}\n@@:rep\n${to}`;
