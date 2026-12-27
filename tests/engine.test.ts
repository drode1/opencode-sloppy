import { expect, test } from "bun:test";
import { plan } from "../src/engine.js";

async function apply(before: string, body: string) {
  const [result] = await plan(`@@:open test file.txt\n@@:find\n${body}`, async () => before);
  return result.after;
}

test("repn respects identifier boundaries", async () => {
  expect(await apply("get getAll get\n", "get\n@@:repn\nload")).toBe("load getAll load\n");
});
test("insertions and deletion use original coordinates", async () => {
  expect(await apply("a\nb\nc\n", "a\n@@:before\nx\n@@:find\nb\n@@:rep\n@@:find\nc\n@@:after\ny")).toBe("x\na\nc\ny\n");
});
test("capture the middle", async () => {
  expect(await apply("a\n🙂\nc\n", "a\n…\nc\n@@:rep\nA\n…\nC")).toBe("A\n🙂\nC\n");
});
test("drop replacement spacing remains part of a single replacement", async () => {
  expect(await apply("a\nb\nc\n", "b\n@@:rep\nB\n\n")).toBe("a\nB\n\nc\n");
});
test("unknown directives require quoting, including in coordinate anchors", async () => {
  await expect(apply("a\n", "a\n@@:rep\n@@:mv file")).rejects.toThrow();
  const [change] = await plan("@@:open a.txt\n@@:find 1\n\\@@:mv file\n@@:rep\n\\\\@@:find", async () => "@@:mv file\n");
  expect(change.after).toBe("\\@@:find\n");
});
test("only a trailing unescaped patch closer is discarded", async () => {
  for (const tail of ["*** End Patch", "*** END\tpatch\n\n```\n"])
    expect(await apply("a\n", "a\n@@:rep\nb\n"+tail)).toBe("b\n");
  expect(await apply("a\n", "a\n@@:rep\n\\*** End Patch")).toBe("*** End Patch\n");
  expect(await apply("a\n", "a\n@@:rep\n*** End Patch\nb")).toBe("*** End Patch\nb\n");
});
for (const before of ["a\nb", "a\nb\n", "a\r\nb\r\n", "\ufeffa\r\nb", "a\nb\n\n"]) {
  test(`endings ${JSON.stringify(before)}`, async () => {
    expect(await apply(before, "b\n@@:rep\nя🙂")).toBe(before.replace("b", "я🙂"));
  });
}
test("literal header", async () => {
  expect(await apply("a\n@@:open file\n", "\\@@:open file\n@@:rep\nok")).toBe("a\nok\n");
});
test("two files", async () => {
  const result = await plan("@@:open a\n@@:find\nx\n@@:rep\ny\n@@:open b\n@@:find\nx\n@@:rep\nz", async () => "x\n");
  expect(result.map(f => [f.path, f.after])).toEqual([["a","y\n"],["b","z\n"]]);
});
for (const body of ["a\n@@:rep\nx", "missing\n@@:rep\nx", "b\n@@:rep\nx\n@@:find\nmissing\n@@:rep\ny",
  "b\n@@:rep\nx\n@@:open other\n@@:find\nmissing\n@@:rep\ny", "b\n@@:rep\nx\n@@:find\nb\n@@:rep\ny", "b"]) {
  test(`reject ${JSON.stringify(body)}`, async () => {
    await expect(apply("a\nb\na\n", body)).rejects.toThrow();
  });
}
test("retry instructions refer to the requested path", async () => {
  await expect(apply("a\na\n", "a\n@@:rep\nb")).rejects.toThrow("@@:open test file.txt");
});
test("diagnostic phrases in source are ordinary text", async () => {
  expect(await apply("a\n", "a\n@@:rep\nRejected the operations below")).toBe("Rejected the operations below\n");
});
test("read denied", async () => {
  await expect(plan("@@:open forbidden\n@@:find\nx\n@@:rep\ny", async () => { throw Error("denied"); })).rejects.toThrow("denied");
});
