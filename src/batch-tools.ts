import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { Minimatch } from "minimatch";
import { Type } from "typebox";
import { GuardError, guardPath } from "./guards.js";
import { runDlpRedaction } from "./dlp-spool.js";

const FILE_BYTES = 1024 * 1024;
const excluded = new Set(["dist", "coverage", ".next", "build", "out"]);
const alwaysExcluded = new Set(["node_modules", ".git"]);
const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const display = (root: string, path: string) => relative(root, path).split(sep).join("/");
const limitOf = (value: number | undefined, max: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.floor(value))) : max;

function message(error: unknown): string {
  return error instanceof GuardError ? error.message : "File operation failed";
}

async function listMap<T, R>(items: T[], concurrency: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]);
    }
  }));
  return results;
}

async function* walk(root: string, start: string, explicit: Set<string>): AsyncGenerator<string> {
  const stack = [start];
  while (stack.length) {
    const directory = stack.pop()!;
    const entries = await readdir(guardPath(root, directory), { withFileTypes: true });
    entries.sort((a, b) => order(a.name, b.name));
    const children: string[] = [];
    for (const entry of entries) {
      if (alwaysExcluded.has(entry.name) || excluded.has(entry.name) && !explicit.has(entry.name)) continue;
      const path = join(directory, entry.name);
      try { guardPath(root, path); } catch { continue; }
      if (entry.isDirectory()) children.push(path);
      if (entry.isFile() || entry.isSymbolicLink() && (await stat(path)).isFile()) yield path;
    }
    stack.push(...children.reverse());
  }
}

type GrepMatch = { file: string; line: number; text: string };

const grepWorkerSource = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const regex = new RegExp(workerData.pattern, workerData.flags);
parentPort.on("message", files => {
  const matches = [];
  for (const { file, text } of files) {
    const lines = text.split(/\r?\n/);
    let hitCount = 0;
    for (let index = 0; index < lines.length && hitCount < workerData.limit; index++) {
      if (regex.test(lines[index])) {
        matches.push({ file, line: index + 1, text: lines[index] });
        hitCount++;
      }
    }
  }
  parentPort.postMessage(matches);
});
`;

function createGrepWorker(pattern: string, flags: string, limit: number) {
  const worker = new Worker(grepWorkerSource, {
    eval: true, workerData: { pattern, flags, limit },
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  let failure: Error | undefined;
  worker.on("error", (error) => { failure = error; });
  worker.on("exit", (code) => { failure ??= new Error(`Search worker exited (${code})`); });
  return {
    search(files: { file: string; text: string }[]): Promise<GrepMatch[]> {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          worker.off("message", result);
          worker.off("error", error);
          worker.off("exit", exit);
        };
        const result = (matches: GrepMatch[]) => { cleanup(); resolve(matches); };
        const error = (problem: Error) => { cleanup(); reject(problem); };
        const exit = () => error(failure ?? new Error("Search worker exited"));
        const timer = setTimeout(() => error(new Error("Regex search timed out")), 1500);
        worker.once("message", result);
        worker.once("error", error);
        worker.once("exit", exit);
        worker.postMessage(files);
      });
    },
    terminate: () => worker.terminate(),
  };
}

interface GlobOptions { path?: string; limit?: number }
interface GrepOptions extends GlobOptions { flags?: string }
interface ReadOptions { offset?: number; limit?: number }
interface Replacement { oldText: string; newText: string }
export interface EditItem extends Replacement { path: string }

function readSlice(text: string, opts: ReadOptions): string {
  if (opts.offset === undefined && opts.limit === undefined) return text;
  const start = Math.max(0, Math.floor(opts.offset ?? 1) - 1);
  return text.split("\n").slice(start, opts.limit === undefined ? undefined : start + limitOf(opts.limit, Infinity)).join("\n");
}

async function readText(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > FILE_BYTES) throw new Error("Expected a text file of at most 1 MiB");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > FILE_BYTES) throw new Error("Expected a text file of at most 1 MiB");
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const part = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!part.bytesRead) break;
      bytesRead += part.bytesRead;
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead));
    if (text.includes("\0") || bytesRead !== opened.size) throw new Error("Expected a stable text file");
    return text;
  } finally {
    await handle.close();
  }
}

function distance(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const previous = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + Number(left[i - 1] !== right[j - 1]));
      diagonal = previous;
    }
  }
  return row[right.length];
}

export function editDiagnostic(content: string, oldText: string): string | undefined {
  if (!oldText) return "oldText must be nonempty";
  const first = content.indexOf(oldText);
  if (first !== -1) {
    const lines: number[] = [];
    let cursor = 0;
    let line = 1;
    for (let at = first; at !== -1 && lines.length < 5; at = content.indexOf(oldText, at + 1)) {
      while (cursor < at) if (content[cursor++] === "\n") line++;
      lines.push(line);
    }
    return lines.length === 1 ? undefined : `Matched at lines: ${lines.join(", ")}`;
  }
  const needle = oldText.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 120) ?? "";
  const closest = new Map<string, number>();
  for (const line of runDlpRedaction(content).split(/\r?\n/)) {
    const trimmed = line.trim().slice(0, 120);
    if (!trimmed || closest.has(trimmed)) continue;
    const score = distance(needle, trimmed);
    closest.set(trimmed, score);
    if (closest.size > 2) {
      const worst = [...closest].sort((a, b) => b[1] - a[1])[0][0];
      closest.delete(worst);
    }
  }
  const lines = [...closest].sort((a, b) => a[1] - b[1]).map(([line]) => line);
  return lines.length ? `Text not found. Closest line(s):\n${lines.join("\n")}` : "Text not found";
}

const editQueues = new Map<string, Promise<unknown>>();

async function serializeWrite<T>(root: string, write: () => Promise<T>): Promise<T> {
  const previous = editQueues.get(root);
  const operation = previous ? previous.catch(() => {}).then(write) : write();
  editQueues.set(root, operation);
  try { return await operation; } finally { if (editQueues.get(root) === operation) editQueues.delete(root); }
}

export function createBatchTools(workspaceRoot: string) {
  const root = guardPath(workspaceRoot, ".");

  async function glob(pattern: string, opts: GlobOptions = {}, internalMaxOverride?: number): Promise<string[]> {
    if (!pattern || pattern.length > 1000 || pattern.includes("\\") || pattern.startsWith("/")) {
      throw new GuardError("Expected a relative glob pattern");
    }
    const segments = pattern.split("/");
    if (segments.some((part) => part === ".." || part.includes(":"))) throw new GuardError("Unsafe glob pattern");
    const matcher = new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, braceExpandMax: 100 });
    const prefix = segments.findIndex((part) => /[*?\[{}()+@!]/.test(part));
    const base = guardPath(root, opts.path ?? ".");
    const start = guardPath(root, join(base, ...(prefix === -1 ? segments : segments.slice(0, prefix))));
    const explicit = new Set([...display(root, base).split("/"), ...matcher.set.flatMap((parts) =>
      parts.filter((part): part is string => typeof part === "string"))]);
    const limit = limitOf(opts.limit, internalMaxOverride ?? 500);
    if (limit === 0 || display(root, start).split("/").some((part) => alwaysExcluded.has(part))) return [];
    try {
      const info = await stat(start);
      if (info.isFile()) return matcher.match(display(base, start)) ? [display(root, start)] : [];
      if (!info.isDirectory()) return [];
      const found: string[] = [];
      for await (const file of walk(root, start, explicit)) {
        if (matcher.match(display(base, file))) found.push(display(root, file));
        if (found.length === limit) break;
      }
      return found.sort(order);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async function grep(pattern: string, opts: GrepOptions = {}) {
    if (typeof pattern !== "string" || pattern.length > 200) throw new Error("Regex pattern exceeds 200 characters");
    const regex = new RegExp(pattern, opts.flags?.replace(/[gy]/g, ""));
    const limit = limitOf(opts.limit, 200);
    const matches: GrepMatch[] = [];
    const start = guardPath(root, opts.path ?? ".");
    if (!limit) return matches;
    const worker = createGrepWorker(regex.source, regex.flags, limit);
    const search = async (paths: string[]) => {
      const files = await listMap(paths, 8, async (path) => {
        try { return [{ file: display(root, path), text: await readText(guardPath(root, path)) }]; }
        catch { return []; }
      });
      const inputs = files.flat();
      if (!inputs.length) return;
      matches.push(...await worker.search(inputs));
      matches.sort((a, b) => order(a.file, b.file) || a.line - b.line);
      matches.length = Math.min(matches.length, limit);
    };
    try {
      if ((await stat(start)).isDirectory()) {
        const paths: string[] = [];
        for await (const file of walk(root, start, new Set(display(root, start).split("/")))) {
          paths.push(file);
          if (paths.length === 8) await search(paths.splice(0));
        }
        await search(paths);
      } else {
        await search([start]);
      }
      return matches;
    } finally {
      await worker.terminate();
    }
  }

  async function read(path: string, opts: ReadOptions = {}): Promise<string> {
    return readSlice(await readText(guardPath(root, path)), opts);
  }

  async function readMany(paths: string[], opts: ReadOptions = {}) {
    if (!Array.isArray(paths) || paths.length > 100) throw new Error("readMany accepts at most 100 paths");
    const results = await listMap(paths, 16, async (path) => {
      try {
        const full = guardPath(root, path);
        return { file: { path: display(root, full), content: await read(full, opts) } };
      } catch (error) {
        return { refused: { tool: "readMany", reason: message(error) } };
      }
    });
    return {
      files: results.flatMap(({ file }) => file ? [file] : []),
      refusedCalls: results.flatMap(({ refused }) => refused ? [refused] : []),
    };
  }

  async function write(path: string, content: string): Promise<void> {
    if (typeof content !== "string") throw new Error("Expected text content");
    await serializeWrite(root, async () => {
      const full = guardPath(root, path);
      await mkdir(dirname(full), { recursive: true });
      const existing = await stat(full).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing && !existing.isFile()) throw new Error("Expected a workspace file");
      const temp = join(dirname(full), `.pi-turbo-${randomUUID()}`);
      try {
        await writeFile(temp, content, { flag: "wx", mode: existing ? 0o600 : 0o644 });
        if (existing) await chmod(temp, existing.mode & 0o777);
        await rename(temp, guardPath(root, full));
      } finally {
        await rm(temp, { force: true });
      }
    });
  }

  async function applyEdits(items: EditItem[]) {
    const unique = new Set<string>();
    const plans: { file: string; original: string; next: string; mode: number }[] = [];
    if (!Array.isArray(items) || items.length > 50) throw new Error("editMany accepts at most 50 files");
    for (const { path, oldText, newText } of items) {
      if (typeof oldText !== "string" || typeof newText !== "string") throw new Error("Expected text replacements");
      const file = guardPath(root, path);
      const key = process.platform === "win32" ? file.toLowerCase() : file;
      if (unique.has(key)) throw new Error("Duplicate edit path");
      unique.add(key);
      const original = await readText(file);
      const diagnostic = editDiagnostic(original, oldText);
      if (diagnostic) throw new Error(diagnostic);
      const at = original.indexOf(oldText);
      const next = original.slice(0, at) + newText + original.slice(at + oldText.length);
      plans.push({ file, original, next, mode: (await stat(file)).mode & 0o777 });
    }
    const staged: { file: string; temp: string; backup: string; installed: boolean }[] = [];
    let rollbackFailed = false;
    try {
      for (const plan of plans) {
        const directory = dirname(guardPath(root, plan.file));
        const temp = join(directory, `.pi-turbo-${randomUUID()}`);
        const backup = temp + ".bak";
        staged.push({ file: plan.file, temp, backup, installed: false });
        await writeFile(temp, plan.next, { flag: "wx", mode: 0o600 });
        await writeFile(backup, plan.original, { flag: "wx", mode: 0o600 });
        await chmod(temp, plan.mode);
        await chmod(backup, plan.mode);
      }
      for (const [index, entry] of staged.entries()) {
        if (await readText(guardPath(root, entry.file)) !== plans[index].original) throw new Error("File changed during edit");
        await rename(entry.temp, entry.file);
        entry.installed = true;
      }
    } catch (error) {
      for (const entry of staged.reverse()) {
        if (!entry.installed) continue;
        try { await rename(entry.backup, guardPath(root, entry.file)); entry.installed = false; }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) throw new Error("Edit rollback failed. Local backup files remain beside affected files.", { cause: error });
      throw error;
    } finally {
      await Promise.allSettled(staged.flatMap((entry) => [
        rm(entry.temp, { force: true }),
        ...(!rollbackFailed || !entry.installed ? [rm(entry.backup, { force: true })] : []),
      ]));
    }
    return { edited: plans.map(({ file }) => display(root, file)) };
  }

  async function editMany(items: EditItem[]) {
    return serializeWrite(root, () => applyEdits(items));
  }

  return { glob, grep, read, readMany, write, editMany, edit: (path: string, oldText: string, newText: string) =>
    editMany([{ path, oldText, newText }]) };
}

const pathOpts = { path: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 0 })) };
const readOpts = { offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: pathOpts.limit };
const editItem = Type.Object({ path: Type.String(), oldText: Type.String(), newText: Type.String() });
const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

export function registerBatchTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "glob", label: "Glob", description: "Find workspace files matching a glob pattern.",
    parameters: Type.Object({ pattern: Type.String(), ...pathOpts }),
    outputSchema: Type.Array(Type.String()),
    async execute(_id, { pattern, ...options }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).glob(pattern, options);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
  pi.registerTool({
    name: "grep", label: "Grep", description: "Search workspace text files and return path and line matches.",
    parameters: Type.Object({ pattern: Type.String({ maxLength: 200 }), ...pathOpts, flags: Type.Optional(Type.String()) }),
    outputSchema: Type.Array(Type.Object({ file: Type.String(), line: Type.Integer(), text: Type.String() })),
    async execute(_id, { pattern, ...options }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).grep(pattern, options);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
  pi.registerTool({
    name: "readMany", label: "Read many", description: "Read up to 100 workspace text files at once.",
    parameters: Type.Object({ paths: Type.Array(Type.String(), { maxItems: 100 }), ...readOpts }),
    outputSchema: Type.Object({
      files: Type.Array(Type.Object({ path: Type.String(), content: Type.String() })),
      refusedCalls: Type.Array(Type.Object({ tool: Type.String(), reason: Type.String() })),
    }),
    async execute(_id, { paths, ...options }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).readMany(paths, options);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
  pi.registerTool({
    name: "editMany", label: "Edit many", description: "Replace one unique text match per file across up to 50 files.",
    parameters: Type.Object({ items: Type.Array(editItem, { maxItems: 50 }) }),
    outputSchema: Type.Object({ edited: Type.Array(Type.String()) }),
    async execute(_id, { items }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).editMany(items);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
}
