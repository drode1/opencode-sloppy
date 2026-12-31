import { expect, test } from "bun:test";
import { plan } from "../src/engine.js";
import { editInput } from "../src/input.js";
import { catalog, instructions } from "../src/prompts.js";

const listed = (id: string, signature = "text") => `- tools.${id}(${signature}): Promise<string> // ${instructions(id, "compact", true).replaceAll("\n", "\n  // ")}`;

test("the examples given to the model work", async () => {
  const text = instructions("patch", "guided", true);
  const start = text.indexOf("@@:open ");
  const rename = text.slice(start, start + text.slice(start).split("\n", 5).join("\n").length);
  expect((await plan(rename, async () => "oldName(oldNames);\n"))[0]!.after).toBe("newName(oldNames);\n");
  const replace = text.slice(text.indexOf("@@:find\nfirst line")).split("\n", 6).join("\n");
  expect((await plan("@@:open a.txt\n" + replace, async () => "first line\nold\nlast\n"))[0]!.after).toBe("first line\nnew\nlast\n");
});

for (const id of ["patch", "edit"]) test(`Code Mode: only the text of ${id} is replaced`, () => {
  const [head, tail] = ["head\n- tools.other() // before\n", "\n- tools.read({}) // after\ntail"];
  const text = head + listed(id) + tail;
  expect(catalog(text, "compact")).toBe(text);
  for (const profile of ["standard", "guided", "native"] as const) {
    const result = catalog(text, profile);
    expect(result).not.toBe(text);
    expect(result).toStartWith(`${head}- tools.${id}(text): Promise<string> // `);
    expect(result).toEndWith(tail);
    // Every added row stays inside the comment of its own tool.
    expect(result.slice(head.length, -tail.length).split("\n").slice(1).every(row => row.startsWith("  // "))).toBe(true);
  }
  const foreign = "head\n" + listed(id).replace("tools." + id, "tools.mine") + tail;
  expect(catalog(foreign, "guided")).toBe(foreign);
  const changed = "head\n" + listed(id) + " and more" + tail;
  expect(catalog(changed, "guided")).toBe(changed);
});

test("the built-in form offered in Code Mode is the one edit accepts", () => {
  const signature = /tools\.edit\(input: \{(.*?)\}\)/.exec(catalog("\n" + listed("edit", "input: string"), "native"))![1]!;
  const input = Object.fromEntries(signature.split(",").map(field => field.split(":")).map(([name, type]) => [name!.replace("?", ""), type === "boolean" ? true : "x"]));
  expect(editInput(true)["~standard"].validate(input)).toEqual({ value: input });
});
