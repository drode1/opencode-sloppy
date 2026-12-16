import { __ompSetGrammarDir, nodeChainAt, parseCodeStatus, wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

type Point = { line: number; character: number };
export type Reference = { uri: string; range: { start: Point; end: Point } };
export type Query = (path: string, line: number, column: number) => Promise<Reference[]>;

async function grammar(path: string) {
  const info = wasmGrammarFor({path});
  if (!info || info.installed || info.language !== "php") return;
  const dir = join(homedir(), ".omp/natives/grammars");
  const bytes = await readFile(join(dir, info.file)).catch(() => null);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== info.sha256)
    throw Error("Verified OMP PHP grammar required");
  __ompSetGrammarDir(dir);
}

export async function structural(path: string, code: string, op: string, query?: Query) {
  const match = /^@@:symbol (?:(\w+)::)?([A-Za-z_]\w*)\n@@:(?:(before|after)\n([\s\S]+)|rename ([A-Za-z_]\w*))$/.exec(op);
  if (!match || /\n@@:/.test(match[4] ?? "")) throw Error("Expected @@:symbol name followed by before, after or rename");
  const [, owner, name, direction, body, replacement] = match;
  await grammar(path);
  if (!parseCodeStatus({code,path}).parsed) throw Error("Symbol requires a supported, parseable file");
  const lines = code.split("\n");
  const hits = [];
  const pattern = new RegExp(`^\\s*(?:(?:export|default|public|protected|private|static|abstract|async|final|override|readonly)\\s+)*(?:(?:class|function|def|func)\\s+)?(?:\\(\\w+\\s+\\*?\\w+\\)\\s*)?(${name})\\b(?=\\s*[(<{:]|\\s+extends\\b)`);
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]);
    if (!m) continue;
    const nodes = nodeChainAt({code,path,line:i+1}) ?? [];
    const decl = nodes.find(n => n.startLine === i+1 &&
      (/^(function|class|method)_(declaration|definition)$/.test(n.kind) ||
        (n.kind === "export_statement" && /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class)\s+/.test(lines[i]))));
    if (!decl) continue;
    if (owner && !nodes.some(n => /^class_/.test(n.kind) && new RegExp(`\\bclass\\s+${owner}\\b`).test(lines[n.startLine-1]))
      && !new RegExp(`^\\s*func\\s+\\(\\w+\\s+\\*?${owner}\\)`).test(lines[i])) continue;
    hits.push({i, col:m[0].length-name.length, end:decl.endLine});
  }
  if (hits.length !== 1) throw Error(`Expected one declaration of ${name}; found ${hits.length}`);
  const {i,col,end} = hits[0];
  if (direction) {
    const indent = lines[i].match(/^[ \t]*/)![0];
    const eol = code.includes("\r\n") ? "\r\n" : "\n";
    const insert = body.split("\n").map(s => s ? indent + s : "").join(eol);
    if (direction === "after" && end === lines.length) return code + eol + insert;
    lines.splice(direction === "before" ? i : end, 0, insert + eol.slice(0,-1));
    return lines.join("\n");
  }
  if (!query || new RegExp(`\\b${replacement}\\b`).test(code)) throw Error("Rename requires Mason and a fresh identifier");
  const refs = await query(path, i+1, Array.from(lines[i].slice(0,col)).length+1);
  const positions = new Set<string>();
  for (const {range:{start:a,end:b}} of refs) {
    const line = lines[a.line];
    if (!Number.isInteger(a.line) || !Number.isInteger(a.character) || a.character < 0 ||
        !line || a.line !== b.line || b.character !== a.character + name.length ||
        line.slice(a.character,b.character) !== name || /\w/.test(line[a.character-1] ?? "") ||
        /\w/.test(line[b.character] ?? "")) throw Error("Stale or invalid reference");
    positions.add(`${a.line}:${a.character}`);
  }
  if (!positions.has(`${i}:${col}`)) throw Error("Missing declaration in Mason references");
  for (const [line,at] of [...positions].map(s => s.split(":").map(Number)).sort((a,b) => b[1]-a[1]))
    lines[line] = lines[line].slice(0,at) + replacement + lines[line].slice(at+name.length);
  return lines.join("\n");
}
