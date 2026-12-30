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
test("drop replacement spacing unless it is the only change", async () => {
  expect(await apply("a\nb\nc\n", "b\n@@:rep\nB\n\n")).toBe("a\nB\nc\n");
  expect(await apply("a\nb\nc\n", "b\n@@:rep\nb\n\n")).toBe("a\nb\n\nc\n");
  expect(await apply("a\nb\nc\n", "b\n@@:rep\nb\n\n@@:find\nc\n@@:rep\nC")).toBe("a\nb\n\nC\n");
});
test("prefer the whole line and reject fuzzy changes to identifiers", async () => {
  expect(await apply("foo\nfoobar\n", "foo\n@@:rep\nbar")).toBe("bar\nfoobar\n");
  await expect(apply("return long_identifier_one;\n", "return long_identifier_two;\n@@:rep\nx")).rejects.toThrow();
});
test("a corrected retry preserves the complete multiline find", async () => {
  const find = "let a = one(9);\nlet b = two(9);\n@@:rep\nx\n\n\ny";
  const source = "let a = one(1);\nlet b = two(2);\n";
  await expect(apply(source, find)).rejects.toThrow(`@@:open test file.txt\n@@:find\n${source}@@:rep\nx\n\n\ny`);
  await expect(apply(source + source, find)).rejects.not.toThrow("@@:open test file.txt");
});
test("copied headers stay literal in large edits and coordinate checks", async () => {
  for (const prefix of ["", "p\n".repeat(17000)])
    expect(await apply(prefix+"old\n", "old\n@@:rep\n@@\u200b:open other")).toBe(prefix+"@@:open other\n");
  const [change] = await plan("@@:open a.txt\n@@:find 2\n@@\u200b:open other\n@@:rep\nok", async () => "a\n@@:open other\n");
  expect(change.after).toBe("a\nok\n");
  expect(await apply("old\n", "old\n@@:rep\n@@\u200b\u200b:rep")).toBe("@@\u200b:rep\n");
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
test("coordinates work in the lines already read", async () => {
  const current = "a\nb\nc\nd\ne\n";
  const source = { current, seen: (first: number, last: number) => first >= 2 && last <= 4 };
  const edit = (range: string, find: string) => plan(`@@:open test.txt\n@@:find ${range}\n${find}\n@@:rep\nX`, async () => source);
  expect((await edit("3", "c"))[0]!.after).toBe("a\nb\nX\nd\ne\n");
  expect((await edit("2-4", "d"))[0]!.after).toBe("a\nb\nc\nX\ne\n");
  await expect(edit("4-5", "e")).rejects.toThrow("Read the requested line range");
  await expect(plan("@@:open test.txt\n@@:repn\na\nzed", async () => source)).rejects.toThrow("Read the whole file");
});
