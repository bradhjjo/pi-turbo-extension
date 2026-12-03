import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createBatchTools } from "../src/batch-tools.js";

let root: string;
let tools: ReturnType<typeof createBatchTools>;
beforeEach(async () => {
  await mkdir(".tmp", { recursive: true });
  root = await mkdtemp(join(process.cwd(), ".tmp", "batch-"));
  tools = createBatchTools(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function files(folder: string, count: number, content = "match match\nmatch\n") {
  await mkdir(join(root, folder), { recursive: true });
  const names = Array.from({ length: count }, (_, i) => `${folder}/${String(i).padStart(3, "0")}.txt`);
  await Promise.all(names.map((path) => writeFile(join(root, path), content)));
  return names;
}

it("starts at a literal prefix and skips unrequested build and dependency folders", async () => {
  const source = await files("src/deep", 2);
  const dist = await files("dist", 2);
  await files("node_modules/pkg", 1);
  await files(".git", 1);
  await files(".env.local", 1);
  expect(await tools.glob("src/deep/*.txt")).toEqual(source);
  expect(await tools.glob("**/*.txt")).toEqual(source);
  expect(await tools.glob("dist/**/*.txt")).toEqual(dist);
  expect(await tools.glob("**/*.txt", { path: "dist" })).toEqual(dist);
  await expect(tools.glob(".env.local/**/*.txt")).rejects.toThrow("Sensitive");
});

it("clamps glob results at 500 and ignores overrides inside options", async () => {
  await files("src", 510);
  const options = { limit: 1000, internalMaxOverride: 1000 };
  expect(await tools.glob("src/*.txt", options)).toHaveLength(500);
  expect(await tools.glob("src/*.txt", options, 510)).toHaveLength(510);
});

it("greps 40 files with independent g/y matches and deterministic ordering", async () => {
  const names = await files("src", 40);
  await writeFile(join(root, "src/binary.txt"), Buffer.from([77, 0, 66]));
  await writeFile(join(root, "src/big.txt"), "match\n".repeat(180_000));
  const result = await tools.grep("match", { path: "src", flags: "gy" });
  expect(result).toEqual(names.flatMap((file) => [
    { file, line: 1, text: "match match" }, { file, line: 2, text: "match" },
  ]));
  await expect(tools.grep("x".repeat(201))).rejects.toThrow("200");
});

it("hard-clamps grep matches at 200", async () => {
  await files("src", 3, "match\n".repeat(100));
  expect(await tools.grep("match", { limit: 900 })).toHaveLength(200);
});

it("reads 40 files in order and reports refusals without the original paths", async () => {
  const names = await files("src", 40);
  const result = await tools.readMany([...names, ".env.local", "../outside", "missing.txt"], { offset: 2, limit: 1 });
  expect(result.files).toEqual(names.map((path) => ({ path, content: "match" })));
  expect(result.refusedCalls).toHaveLength(3);
  for (const entry of result.refusedCalls) expect(Object.keys(entry).sort()).toEqual(["reason", "tool"]);
  expect(JSON.stringify(result.refusedCalls)).not.toMatch(/\.env|outside|missing/);
  await expect(tools.readMany(Array(101).fill(names[0]))).rejects.toThrow("100");
});

it("leaves the whole batch untouched on dry-run failure and rejects normalized duplicates", async () => {
  const [a, b] = await files("src", 2, "unique\n");
  const item = { path: a, oldText: "unique", newText: "changed" };
  await expect(tools.editMany([item, { ...item, path: b, oldText: "absent" }])).rejects.toThrow("Closest line(s)");
  expect(await readFile(join(root, a), "utf8")).toBe("unique\n");
  expect(await readFile(join(root, b), "utf8")).toBe("unique\n");
  await expect(tools.editMany([item, { ...item, path: "./" + a }])).rejects.toThrow("Duplicate");
  await expect(tools.editMany([item, { ...item, path: b }])).resolves.toEqual({ edited: [a, b] });
  expect(await readFile(join(root, a), "utf8")).toBe("changed\n");
});

it("masks nearby lines and identifies up to five 1-based match lines", async () => {
  const key = "AKIA" + "9".repeat(16);
  const [file] = await files("src", 1, `api_key = ${key}\n`);
  await expect(tools.edit(file, "api_key = different", "")).rejects.toThrow(/Closest line\(s\):\napi_key = \[REDACTED:AWS/);
  await writeFile(join(root, file), "same\n".repeat(8));
  await expect(tools.edit(file, "same", "")).rejects.toThrow("Matched at lines: 1, 2, 3, 4, 5");
});

it("terminates a pathological regex without blocking the parent", async () => {
  await files("src", 1, "a".repeat(120) + "!");
  await expect(tools.grep("(a+)+$")).rejects.toThrow("Regex search timed out");
});
