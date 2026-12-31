import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { plan, type Source } from "../src/engine.js";

const edit = async (source: string | Source, body: string, path = "a.txt") =>
  (await plan(`@@:open ${path}\n${body}`, async () => source))[0]!.after;
const refuse = (source: string | Source, body: string, path?: string) => expect(edit(source, body, path)).rejects.toThrow();

const results: Array<[name: string, before: string, body: string, after: string, path?: string]> = [
  ["rename whole identifiers", "get getAll get\n", "@@:find\nget\n@@:repn\nload", "load getAll load\n"],
  ["rename names with $", "$foo = 1; $foobar = $foo;\n", "@@:find\n$foo\n@@:repn\n$bar", "$bar = 1; $foobar = $bar;\n"],
  ["every operation uses the original text", "a\nb\nc\n", "@@:find\na\n@@:before\nx\n@@:find\nb\n@@:rep\n@@:find\nc\n@@:after\ny", "x\na\nc\ny\n"],
  ["a whole line wins over a part of another", "foo\nfoobar\n", "@@:find\nfoo\n@@:rep\nbar", "bar\nfoobar\n"],
  ["one Cyrillic letter", "привет\n", "@@:find\nпривет\n@@:rep\nПривет", "Привет\n"],
  ["one emoji", "x 🙂\n", "@@:find\nx 🙂\n@@:rep\nx 🙃", "x 🙃\n"],
  ["Cyrillic in two operations", "да\nнет\n", "@@:find\nда\n@@:rep\nдо\n@@:find\nнет\n@@:rep\nнут", "до\nнут\n"],
  ["insert after the last line of the anchor", "a\nb\nc\n", "@@:find\na\nb\n@@:after\nx", "a\nb\nx\nc\n"],
  ["insert before the first line of the anchor", "a\nb\nc\n", "@@:find\nb\nc\n@@:before\nx", "a\nx\nb\nc\n"],
  ["insertion keeps its own indentation", "{\n    a\n}\n", "@@:find\n    a\n@@:after\n}\nfoo {", "{\n    a\n}\nfoo {\n}\n"],
  ["spacing after a replacement is dropped", "a\nb\nc\n", "@@:find\nb\n@@:rep\nB\n\n", "a\nB\nc\n"],
  ["a blank line as the only change is kept", "a\nb\nc\n", "@@:find\nb\n@@:rep\nb\n\n@@:find\nc\n@@:rep\nC", "a\nb\n\nC\n"],
  ["replace with a blank line", "a\nb\nc\n", "@@:find\nb\n@@:rep\n\n", "a\n\nc\n"],
  ["a gap carries the text between", "a\n🙂\nc\n", "@@:find\na\n…\nc\n@@:rep\nA\n…\nC", "A\n🙂\nC\n"],
  ["two gaps", "a\nb\nc\nd\ne\n", "@@:find\na\n…\nc\n…\ne\n@@:rep\nA\n…\nC\n…\nE", "A\nb\nC\nd\nE\n"],
  ["a gap starts at a whole line", "xa\n1\na\n2\nc\n", "@@:find\na\n…\nc\n@@:rep\nA\n…\nC", "xa\n1\nA\n2\nC\n"],
  ["an ellipsis inside a line is text", 's = "a … b";\n', '@@:find\ns = "a … b";\n@@:rep\ns = "c";', 's = "c";\n'],
  ["trailing spaces in the file", "foo(a)  \nbar\n", "@@:find\nfoo(a)\nbar\n@@:rep\nfoo(b)\nbar", "foo(b)\nbar\n"],
  ["quoted header rows are file text", "a\n@@:open file\n", "@@:find\n\\@@:open file\n@@:rep\n\\@@:rep", "a\n@@:rep\n"],
  ["one backslash is taken from a quoted row", "@@:mv file\n", "@@:find 1\n\\@@:mv file\n@@:rep\n\\\\@@:find", "\\@@:find\n"],
  ["a header copied with its hidden mark is file text", "a\n@@:open other\n", "@@:find 2\n@@\u200b:open other\n@@:rep\nok", "a\nok\n"],
  ["a closer after the batch is not file text", "a\n", "@@:find\na\n@@:rep\nb\n*** END\tpatch\n\n```\n", "b\n"],
  ["a closer inside the text is", "a\n", "@@:find\na\n@@:rep\n*** End Patch\nb", "*** End Patch\nb\n"],
  ["an indented closer is", "a\nb\n", "@@:find\na\n@@:rep\nx\n  *** End Patch", "x\n  *** End Patch\nb\n"],
  ["CRLF", "a\r\nb\r\n", "@@:find\na\nb\n@@:rep\nA\nB", "A\r\nB\r\n"],
  ["no newline at the end", "a\nb", "@@:find\nb\n@@:rep\nя🙂", "a\nя🙂"],
  ["a byte order mark", "\ufeffa\r\nb", "@@:find\nb\n@@:rep\nB", "\ufeffa\r\nB"],
  ["another common indentation", "   a\n   b\n", "@@:find\n\ta\n\tb\n@@:rep\n\tc", "   c\n"],
  ["short renames", "drain drainAll drain\nold\n", "@@:repn\ndrain\nflush\n@@:repn\nold\nOLD\n", "flush drainAll flush\nOLD\n"],
  ["renames of repeated names together with other operations", "foo $foo foo\nold old\nend\n", "@@:find\nend\n@@:rep\nEND\n@@:find\nold\n@@:repn\nnew\n@@:find\nfoo\n@@:repn\nbar", "bar $foo bar\nnew new\nEND\n"],
  ["short insertion by the start of a line", "function foo() {\n}\n", "@@:before function foo\n// x\n", "// x\nfunction foo() {\n}\n"],
  ["short insertion in the find row", "function foo() {\n}\n", "@@:find function foo() {\n@@:after\n  x();\n", "function foo() {\n  x();\n}\n"],
];
for (const [name, before, body, after, path] of results)
  test(name, async () => expect(await edit(before, body, path)).toBe(after));

test("mixed line endings: the text to compare with the disk stays as it was read", async () => {
  const text = "a\r\nb\nc\r\n";
  const [result] = await plan("@@:open a.txt\n@@:find\nb\n@@:rep\nB", async () => text);
  expect(result!.before).toBe(text);
});

test("a large file gives the same result as a small one", async () => {
  const lines = Array.from({ length: 10_000 }, (_, i) => `value ${i}`);
  for (const action of ["rep", "repn"])
    expect(await edit(lines.join("\n"), `@@:find\nvalue 5678\n@@:${action}\nновое`)).toBe(lines.map(line => line === "value 5678" ? "новое" : line).join("\n"));
});

// Each refusal differs from an accepted edit only in what makes it unsafe.
const refusals: Array<[name: string, unsafe: [string, string, string?], safe: [string, string, string?]]> = [
  ["two equal matches", ["a\nb\na\n", "@@:find\na\n@@:rep\nx"], ["a\nb\nc\n", "@@:find\na\n@@:rep\nx"]],
  ["overlapping matches", ["x\n}\n}\n}\n", "@@:find\n}\n}\n@@:rep\n}\n//\n}"], ["x\n}\n}\n", "@@:find\n}\n}\n@@:rep\n}\n//\n}"]],
  ["a similar but different name", ["return name_one;\n", "@@:find\nreturn name_two;\n@@:rep\nx"], ["return name_two;\n", "@@:find\nreturn name_two;\n@@:rep\nx"]],
  ["operations on the same text", ["old\n", "@@:find\nold\n@@:rep\nnew\n@@:find\nold\n@@:rep\nold2"], ["old\nold2\n", "@@:find 1\nold\n@@:rep\nnew\n@@:find 2\nold2\n@@:rep\nold3"]],
  ["one bad operation among good ones", ["a\nb\n", "@@:find\na\n@@:rep\nx\n@@:find\nz\n@@:rep\ny"], ["a\nb\n", "@@:find\na\n@@:rep\nx\n@@:find\nb\n@@:rep\ny"]],
  ["insertions on both sides of one line boundary", ["  a\n    b\n", "@@:find\n  a\n@@:after\n  x\n@@:find\n    b\n@@:before\ny"], ["  a\n\n    b\n", "@@:find\n  a\n@@:after\n  x\n@@:find\n    b\n@@:before\ny"]],
  ["two replacements for one find", ["a\n", "@@:find\na\n@@:rep\nx\n@@:rep\ny"], ["a\n", "@@:find\na\n@@:rep\nx\n\\@@:rep\ny"]],
  ["an unknown header", ["a\n", "@@:find\na\n@@:rep\n@@:mv file"], ["a\n", "@@:find\na\n@@:rep\n\\@@:mv file"]],
  ["a line range past the end", ["a\nb\n", "@@:find 1-9\na\n@@:rep\nx"], ["a\nb\n", "@@:find 1-2\na\n@@:rep\nx"]],
  ["text outside its line range", ["a\nb\n", "@@:find 2\na\n@@:rep\nx"], ["a\nb\n", "@@:find 1\na\n@@:rep\nx"]],
  ["a rename and a replacement of the same line", ["a b\nb\n", "@@:find\na b\n@@:rep\nx\n@@:find\nb\n@@:repn\nc"], ["a d\nb\n", "@@:find\na d\n@@:rep\nx\n@@:find\nb\n@@:repn\nc"]],
  ["a line that is only similar, by its number", ["a\n" + "long line ".repeat(9) + "\n", "@@:find 2\n" + "long line ".repeat(8) + "long lime \n@@:rep\nx"], ["a\n" + "long line ".repeat(9) + "\n", "@@:find 2\n" + "long line ".repeat(9) + "\n@@:rep\nx"]],
  ["more than 128 operations", [Array.from({ length: 129 }, (_, i) => `v${i}`).join("\n"), Array.from({ length: 129 }, (_, i) => `@@:find ${i + 1}\nv${i}\n@@:rep\nw${i}`).join("\n")],
    [Array.from({ length: 129 }, (_, i) => `v${i}`).join("\n"), Array.from({ length: 128 }, (_, i) => `@@:find ${i + 1}\nv${i}\n@@:rep\nw${i}`).join("\n")]],
  ["a short rename to a name in use", ["old\nend\n", "@@:repn\nold\nend"], ["old\nend\n", "@@:repn\nold\nnew"]],
  ["a short rename of a part of a name", ["drain\n", "@@:repn\ndrai\nflush"], ["drain\n", "@@:repn\ndrain\nflush"]],
  ["a short insertion that cuts a name", ["function foo() {\n}\n", "@@:before function fo\n// x"], ["function foo() {\n}\n", "@@:before function foo\n// x"]],
  ["a block replaced by a rename pair", ["f(drain)\nend\n", "@@:find\nf(drain)\nend\n@@:repn\ndrain\nflush"], ["f(drain)\nend\n", "@@:find\nf(drain)\nend\n@@:rep\ndrain\nflush"]],
  ["an indentation that fits two places", ["   a\n   b\n   a\n   b\n", "@@:find\n\ta\n\tb\n@@:rep\n\tc"], ["   a\n   b\n", "@@:find\n\ta\n\tb\n@@:rep\n\tc"]],
  ["code that no longer parses", ["const a = 1;\n", "@@:find\nconst a = 1;\n@@:rep\nconst = = 1;", "a.ts"], ["const a = 1;\n", "@@:find\nconst a = 1;\n@@:rep\nconst = = 1;", "a.txt"]],
  ["code that no longer parses, by line number", ["f();\n", "@@:find 1\nf();\n@@:rep\nif (x) {", "a.ts"], ["f();\n", "@@:find 1\nf();\n@@:rep\nif (x) {}", "a.ts"]],
];
for (const [name, unsafe, safe] of refusals) test(`refuse ${name}`, async () => {
  await refuse(...unsafe);
  expect(await edit(...safe)).not.toBe(safe[0]);
});

for (const [path, before, after] of [
  ["README.md", "text", "1) don't panic"],
  ["a.rs", "fn f(x: &str) {}", "fn f<'a>(x: &'a str) -> &'a str { x }"],
  ["a.ts", "let a = 1;", "let a = /['\"]/;"],
  ["a.js", "class A { x = 1; }", "class A { #x = (1); }"],
] as const) test(`quotes and brackets are read by the rules of ${path}`, async () =>
  expect(await edit(before + "\n", `@@:find\n${before}\n@@:rep\n${after}`, path)).toBe(after + "\n"));

test("a batch is judged by the finished file, not by its halves", async () => {
  expect(await edit("function f() {\n  a();\n  b();\n}\n", "@@:find\n  a();\n@@:rep\n  if (x) {\n    a();\n@@:find\n  b();\n@@:rep\n    b();\n  }", "a.ts"))
    .toBe("function f() {\n  if (x) {\n    a();\n    b();\n  }\n}\n");
});

test("the advice after an ambiguous find leads to working edits", async () => {
  const source = "old\nx\nold\n";
  const error: Error = await edit(source, "@@:find\nold\n@@:rep\nnew").catch(error => error);
  const advice = [...new Set(error.message.match(/@@:find \d+/g))];
  expect(await Promise.all(advice.map(find => edit(source, `${find}\nold\n@@:rep\nnew`)))).toEqual(["new\nx\nold\n", "old\nx\nnew\n"]);
});

test("a missed anchor does not send the file back to the model", async () => {
  const source = Array.from({ length: 30_000 }, (_, i) => `line number ${i}`).join("\n");
  const error: Error = await edit(source, "@@:find\nline number 5\nline numbr 6\n@@:rep\nx").catch(error => error);
  expect(error.message.length).toBeLessThan(source.length / 100);
});

const stale = "@@:find\nold\n@@:rep\nnew";
for (const [name, current, after] of [
  ["above", "external\nx\nold\ny\n", "external\nx\nnew\ny\n"],
  ["on both sides", "X\nold\nY\n", "X\nnew\nY\n"],
] as const) test(`an outside change ${name} is kept`, async () =>
  expect(await edit({ base: "x\nold\ny\n", current }, stale)).toBe(after));
for (const [name, current, body] of [
  ["changed the anchor", "x\nchanged\ny\n", stale],
  ["touched the anchor line", "x\nold!\ny\n", stale],
  ["touched one of two anchors", "x!\nold\ny\n", "@@:find\nx\n@@:rep\nz\n@@:find\nold\n@@:rep\nnew"],
  ["is where text is inserted", "x\nold\nexternal\ny\n", "@@:find\nold\n@@:after\nnew"],
  ["made the anchor ambiguous", "old\nx\nold\ny\n", stale],
  ["leaves a rename of every match unsafe", "z\nx\nold\ny\n", stale.replace("@@:rep", "@@:repn")],
] as const) test(`refuse when an outside change ${name}`, () => refuse({ base: "x\nold\ny\n", current }, body));

test("line numbers and short renames need lines that were read", async () => {
  const source = { current: "a\nb\nc\nd\ne\n", seen: (first: number, last: number) => first >= 2 && last <= 4 };
  expect(await edit(source, "@@:find 3\nc\n@@:rep\nX")).toBe("a\nb\nX\nd\ne\n");
  expect(await edit(source, "@@:find 2-4\nd\n@@:rep\nX")).toBe("a\nb\nc\nX\ne\n");
  await refuse(source, "@@:find 4-5\ne\n@@:rep\nX");
  await refuse(source, "@@:repn\na\nzed");
});

test("a batch over several files, and a failure in one of them", async () => {
  const files: Record<string, string> = { "a b.txt": "x\n", "c.txt": "y\n" };
  const batch = (last: string) => plan(`@@:open a b.txt\n@@:find\nx\n@@:rep\n1\n@@:open c.txt\n@@:find\n${last}\n@@:rep\n2`, async path => files[path]!);
  expect((await batch("y")).map(({ path, after }) => [path, after])).toEqual([["a b.txt", "1\n"], ["c.txt", "2\n"]]);
  await expect(batch("z")).rejects.toThrow();
});

test("the reader's own error comes back unchanged", async () => {
  const declined = new Error("declined");
  expect(await plan("@@:open a\n@@:find\nx\n@@:rep\ny", async () => { throw declined; }).catch(error => error)).toBe(declined);
});

const symbols: Array<[name: string, path: string, before: string, symbol: string, after: string]> = [
  ["a multi-line signature", "a.ts", "function foo(\n  a: number,\n) {\n  return a;\n}\n", "foo", "function foo(\n  a: number,\n) {\n  return a;\n}\n// x\n"],
  ["a brace on its own line", "a.ts", "function foo()\n{\n  a();\n}\n", "foo", "function foo()\n{\n  a();\n}\n// x\n"],
  ["a brace in a string, and a call", "a.ts", 'function foo() {\n  return "}";\n}\nfoo();\n', "foo", 'function foo() {\n  return "}";\n}\n// x\nfoo();\n'],
  ["a method of one of two classes", "a.ts", "class A {\n run() {}\n}\nclass B {\n run() {}\n}\n", "B::run", "class A {\n run() {}\n}\nclass B {\n run() {}\n // x\n}\n"],
  ["a Go method", "a.go", "package a\nfunc (s *S) Run() {\n}\n", "S::Run", "package a\nfunc (s *S) Run() {\n}\n// x\n"],
  ["a Python body", "a.py", "def foo():\n    pass\n\n\nfoo()\n", "foo", "def foo():\n    pass\n// x\n\n\nfoo()\n"],
];
for (const [name, path, before, symbol, after] of symbols) test(`insert after a symbol: ${name}`, async () =>
  expect(await edit(before, `@@:symbol ${symbol}\n@@:after\n${path.endsWith("py") ? "# x" : "// x"}`, path)).toBe(path.endsWith("py") ? after.replace("//", "#") : after));
test("refuse a symbol that is missing or not the only one", async () => {
  await refuse("const foo = () => 1;\nfoo();\n", "@@:symbol foo\n@@:after\n// x", "a.ts");
  await refuse("class A {\n run() {}\n}\nclass B {\n run() {}\n}\n", "@@:symbol run\n@@:after\n// x", "a.ts");
});
test("PHP symbols need the OMP grammar on this machine", async () => {
  const source = "<?php\nclass A {\n public function run() {}\n}\n";
  const body = "@@:symbol A::run\n@@:before\n// x";
  if (!existsSync(`${homedir()}/.omp/natives/grammars/${wasmGrammarFor({ path: "a.php" })!.file}`)) return refuse(source, body, "a.php");
  expect(await edit(source, body, "a.php")).toBe("<?php\nclass A {\n // x\n public function run() {}\n}\n");
});

test("rename a symbol by its references", async () => {
  const code = "class A {\n run() {}\n}\n/* 🙂 */ new A().run(); // run\n";
  const at = (line: number, character: number) => ({ uri: "file:///a.ts", range: { start: { line, character }, end: { line, character: character + 3 } } });
  const rename = (name: string, references: ReturnType<typeof at>[]) =>
    plan(`@@:open a.ts\n@@:symbol A::run\n@@:rename ${name}`, async () => code, true, async () => references).then(([result]) => result!.after);
  expect(await rename("go", [at(1, 1), at(3, 17)])).toBe("class A {\n go() {}\n}\n/* 🙂 */ new A().go(); // run\n");
  await expect(rename("A", [at(1, 1)])).rejects.toThrow();
  await expect(rename("go", [at(3, 17)])).rejects.toThrow();
  await expect(rename("go", [at(1, 1), at(3, 16)])).rejects.toThrow();
});
