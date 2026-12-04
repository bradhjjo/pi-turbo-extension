import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBatchTools, isSafeLinearRegex } from "../src/batch-tools.js";

const workerStarted = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile), readdir: vi.fn(original.readdir) };
});

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}
vi.mock("node:worker_threads", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...original,
    Worker: class extends original.Worker {
      constructor(...args: ConstructorParameters<typeof original.Worker>) {
        super(...args);
        workerStarted();
      }
    },
  };
});

let root: string;
let tools: ReturnType<typeof createBatchTools>;
beforeEach(async () => {
  workerStarted.mockClear();
  await mkdir(".tmp", { recursive: true });
  root = await mkdtemp(join(process.cwd(), ".tmp", "batch-"));
  tools = createBatchTools(root);
});
afterEach(async () => {
  vi.mocked(writeFile).mockReset();
  vi.mocked(readdir).mockClear();
  await rm(root, { recursive: true, force: true });
});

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

it("matches safe regexes in process across 300 files", async () => {
  const names = await files("src", 300, "status=ALERT\r\nexport async function\r\nfoobar\r\nfoo--bar\r\n");
  expect(await tools.grep("status=ALERT", { path: "src", flags: "gy", limit: 900 })).toEqual(
    names.slice(0, 200).map((file) => ({ file, line: 1, text: "status=ALERT" })),
  );
  expect(await tools.grep("export (?:async )?function", { path: names[0] })).toEqual([
    { file: names[0], line: 2, text: "export async function" },
  ]);
  expect(await tools.grep("^foo.*bar$", { path: names[0] })).toEqual([
    { file: names[0], line: 3, text: "foobar" },
    { file: names[0], line: 4, text: "foo--bar" },
  ]);
  expect(workerStarted).not.toHaveBeenCalled();
});

it("classifies uncertain regexes conservatively", () => {
  const safe = ["status=ALERT", "export (?:async )?function", "^foo.*bar$", "^foo[a-z]+bar$", String.raw`\(a\+\)\|`];
  const isolated = [
    String.raw`^(a)\1$`, String.raw`(?<a>x)\k<a>`, "a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b",
    "(a+)+$", "^(a*){2}$", "^(a+|ab)$", "^((a?))+$", "(a|a)(a|a)z", "a+b", "^a+a+b$",
    "^(?:a?){100}$", "^a{2,4}b$",
  ];
  for (const pattern of safe) expect(isSafeLinearRegex(pattern), pattern).toBe(true);
  for (const pattern of isolated) expect(isSafeLinearRegex(pattern), pattern).toBe(false);
});

it("keeps worker search semantics for lookahead and multiline anchors", async () => {
  const [path] = await files("src", 1, "match\nnot match\nfoo--bar\n");
  const hits = [
    { file: path, line: 1, text: "match" },
    { file: path, line: 2, text: "not match" },
  ];
  expect(await tools.grep("(?=match)match", { path, flags: "gy" })).toEqual(hits);
  expect(await tools.grep("^foo.*bar$", { path, flags: "m" })).toEqual([
    { file: path, line: 3, text: "foo--bar" },
  ]);
  expect(workerStarted).toHaveBeenCalledTimes(2);
});

it("hard-clamps grep matches at 200", async () => {
  await files("src", 3, "match\n".repeat(100));
  expect(await tools.grep("match", { limit: 900 })).toHaveLength(200);
});

it("walks in full-path lexical order and stops before later subtrees", async () => {
  await files("a", 1);
  await files("z", 1);
  await writeFile(join(root, "a.txt"), "match\n");
  const reads = vi.mocked(readdir);
  expect(await tools.glob("**/*.txt", { limit: 2 })).toEqual(["a.txt", "a/000.txt"]);
  expect(reads.mock.calls.map(([path]) => path)).toEqual([root, join(root, "a")]);
  reads.mockClear();
  expect(await tools.grep("match", { limit: 1 })).toEqual([{ file: "a.txt", line: 1, text: "match" }]);
  expect(reads.mock.calls.map(([path]) => path)).toEqual([root]);
});

it("reads 40 files in order and reports refusals without the original paths", async () => {
  const names = await files("src", 40);
  const result = await tools.readMany([...names, ".env.local", "../outside", "missing.txt"], { offset: 2, limit: 1 });
  expect(result.files).toEqual(names.map((path) => ({ path, content: "match" })));
  expect(result.refusedCalls).toHaveLength(3);
  for (const entry of result.refusedCalls) expect(Object.keys(entry).sort()).toEqual(["reason", "tool"]);
  expect(JSON.stringify(result.refusedCalls)).not.toMatch(/\.env|outside|missing/);
  await expect(tools.readMany(Array(201).fill(names[0]))).rejects.toThrow("200");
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

it("drains staging after a read-only directory fails and leaves no temp files", async () => {
  const [denied] = await files("locked", 1, "original");
  const others = await files("src", 40, "original");
  const locked = join(root, "locked");
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const held = gate();
  const attempts: string[] = [];
  // chmod cannot deny writes under root or on Windows; inject the matching error there.
  const simulate = process.platform === "win32" || process.getuid?.() === 0;
  vi.mocked(writeFile).mockImplementation(async (path, ...args) => {
    const file = String(path);
    if (!basename(file).startsWith(".pi-turbo-")) return original.writeFile(path, ...args);
    attempts.push(file);
    if (dirname(file) === locked) {
      try {
        if (simulate) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        await original.writeFile(path, ...args);
      } finally {
        setImmediate(held.release);
      }
    } else {
      await held.ready;
      await original.writeFile(path, ...args);
    }
  });
  if (!simulate) await chmod(locked, 0o555);
  try {
    const paths = [denied, ...others];
    await expect(tools.editMany(paths.map((path) => ({ path, oldText: "original", newText: "edited" }))))
      .rejects.toMatchObject({ code: "EACCES" });
    expect(attempts.length).toBe(16);
    for (const dir of [locked, join(root, "src")]) {
      expect((await readdir(dir)).filter((name) => name.startsWith(".pi-turbo-"))).toEqual([]);
    }
    expect(await Promise.all(paths.map((path) => readFile(join(root, path), "utf8")))).toEqual(paths.map(() => "original"));
  } finally {
    held.release();
    if (!simulate) await chmod(locked, 0o755);
  }
});

it("aborts queued writes, edits and batch edits before they touch files", async () => {
  const [file] = await files("src", 1, "original");
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const entered = gate();
  const held = gate();
  vi.mocked(writeFile).mockImplementationOnce(async (path, ...args) => {
    entered.release();
    await held.ready;
    await original.writeFile(path, ...args);
  });
  const active = tools.write("first.txt", "first");
  await entered.ready;
  const controller = new AbortController();
  const { signal } = controller;
  const queued = Promise.allSettled([
    tools.write(file, "changed", signal),
    tools.edit(file, "original", "changed", signal),
    tools.editMany([{ path: file, oldText: "original", newText: "changed" }], signal),
  ]);
  controller.abort();
  held.release();
  await active;
  expect(await queued).toEqual(Array(3).fill({ status: "rejected", reason: signal.reason }));
  expect(await readFile(join(root, file), "utf8")).toBe("original");
});

it("checks for abort after staging and before renaming", async () => {
  const [file] = await files("src", 1, "original");
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  for (const write of [(signal: AbortSignal) => tools.write(file, "changed", signal),
    (signal: AbortSignal) => tools.edit(file, "original", "changed", signal)]) {
    const controller = new AbortController();
    vi.mocked(writeFile).mockImplementationOnce(async (path, ...args) => {
      await original.writeFile(path, ...args);
      controller.abort();
    });
    await expect(write(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(controller.signal.aborted).toBe(true);
    expect(await readFile(join(root, file), "utf8")).toBe("original");
    expect(await readdir(join(root, "src"))).toEqual([basename(file)]);
  }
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
  expect(workerStarted).toHaveBeenCalledOnce();
});

it("does not match across line boundaries for newline literal patterns", async () => {
await writeFile(join(root, "multi.txt"), "alpha\nbeta\n");
  const tools = createBatchTools(root);
expect(await tools.grep("alpha\nbeta")).toEqual([]);
});

it("normalizes LF oldText against CRLF files in editMany", async () => {
  await writeFile(join(root, "crlf.txt"), "line1\r\nline2\r\nline3\r\n");
  await tools.editMany([{ path: "crlf.txt", oldText: "line1\nline2", newText: "line1\nLINE2" }]);
  expect(await tools.read("crlf.txt")).toBe("line1\r\nLINE2\r\nline3\r\n");
});
