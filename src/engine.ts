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

// The pages read so far form one run of lines. Coordinates inside it are valid even when the rest is unread.
function seenRange(seen: NonNullable<Source["seen"]>, lines: number): [number, number] {
  let first = 1;
  while (first <= lines && !seen(first, first)) first += 1;
  if (first > lines) return [0, 0];
  let last = first;
  while (last < lines && seen(first, last + 1)) last += 1;
  return [first, last];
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
      : seenRange(source.seen, normalizedLines);
    sources.push({path, current, base, ...(seen ? {seen} : {})});
  }
  try {
    return await sidecarPlan(input, sources, query);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw Error(message + "\nSloppy: no files written", {cause: error});
  }
}