import { plan as sidecarPlan } from "./sidecar.js";
import type { Query } from "./symbol.js";

export interface Change {
  path: string;
  before: string;
  after: string;
}

export type Source = {
  current: string;
  base?: string;
  seen?: (first: number, last: number) => boolean;
};

function pathsFromInput(text: string) {
  const input = text.replaceAll("\r\n", "\n");
  if (!input.startsWith("@@:open ") || /[\r\0]/.test(input) || input.length > 4_194_304)
    throw Error("Expected @@:open path");
  const sections = input.split(/\n(?=@@:open )/);
  if (sections.length > 64) throw Error("Expected 1-64 files");
  return sections.map(section => {
    const newline = section.indexOf("\n");
    const path = section.slice(7, newline).trim();
    if (!path || newline < 0) throw Error("Expected @@:open path");
    return path;
  });
}

export async function plan(
  text: string,
  read: (path: string) => Promise<string | Source>,
  compact = true,
  query?: Query,
): Promise<Change[]> {
  void compact;
  const input = text.replaceAll("\r\n", "\n");
  const paths = pathsFromInput(input);
  const sources = [];
  for (const path of paths) {
    const source = await read(path);
    const current = typeof source === "string" ? source : source.current;
    const base = typeof source === "string" ? source : source.base ?? current;
    const normalizedLines = current.replaceAll("\r\n", "\n").split("\n").length;
    const seen = typeof source === "string" || !source.seen
      ? undefined
      : source.seen(1, normalizedLines) ? [1, normalizedLines] as [number, number] : [0, 0] as [number, number];
    sources.push({path, current, base, ...(seen ? {seen} : {})});
  }
  try {
    return await sidecarPlan(input, sources, query);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw Error(message + "\nSloppy: no files written", {cause: error});
  }
}