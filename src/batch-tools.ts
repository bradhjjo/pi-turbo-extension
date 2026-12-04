import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { Minimatch } from "minimatch";
import { Type } from "typebox";
import { assertSafeSegment, GuardError, guardPath } from "./guards.js";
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
  let failure: { error: unknown } | undefined;
  await Promise.allSettled(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try { results[index] = await map(items[index]); }
      catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw failure.error;
  return results;
}

type SearchFile = { path: string; target?: string };

async function* sortedFiles(root: string, directory: string, explicit: Set<string>, prefetch = false): AsyncGenerator<SearchFile> {
  const cache = new Map();
  const stack = [{ dir: directory, entries: null as any, idx: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame.entries) {
      const pending = cache.get(frame.dir);
      if (pending) cache.delete(frame.dir);
      const raw = await (pending ?? readdir(frame.dir, { withFileTypes: true }));
      const key = (e: (typeof raw)[number]) => e.isDirectory() ? e.name + "/" : e.name;
      raw.sort((a: (typeof raw)[number], b: (typeof raw)[number]) => order(key(a), key(b)));
      const safe = raw.filter((e: (typeof raw)[number]) => {
        if (alwaysExcluded.has(e.name) || excluded.has(e.name) && !explicit.has(e.name)) return false;
        try { assertSafeSegment(e.name); return true; } catch { return false; }
      });
      let prefetched = 0;
      for (const e of safe) {
        if (prefetch && e.isDirectory() && prefetched < 8) {
          const childPath = join(frame.dir, e.name);
          const p = readdir(childPath, { withFileTypes: true });
          p.catch(() => {});
          cache.set(childPath, p);
          prefetched++;
        }
      }
      frame.entries = safe;
    }
    if (frame.idx >= frame.entries!.length) { stack.pop(); continue; }
    const entry = frame.entries![frame.idx++];
    const full = join(frame.dir, entry.name);
    if (entry.isDirectory()) {
      stack.push({ dir: full, entries: null as any, idx: 0 });
    } else if (entry.isFile()) {
      yield { path: full };
    } else if (entry.isSymbolicLink()) {
      let target: string;
      try {
        target = guardPath(root, full);
        if (!(await stat(target)).isFile()) continue;
      } catch { continue; }
      yield { path: full, target };
    }
  }
}
type GrepMatch = { file: string; line: number; text: string };
type GrepInput = { file: string; text: string };

export function isSafeLinearRegex(pattern: string): boolean {
  if (pattern.length > 200) return false;
  let depth = 0;
  let inClass = false;
  let quantified = false;
  let atom: "single" | "group" | undefined;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") {
      const escaped = pattern[++index];
      if (!escaped || !"dDsSwWbBfnrtv\\^$.*+?()[]{}|/-".includes(escaped)) return false;
      if (!inClass) atom = escaped === "b" || escaped === "B" ? undefined : "single";
    } else if (inClass) {
      if (char === "[") return false;
      if (char === "]") {
        inClass = false;
        atom = "single";
      }
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      if (pattern[index + 1] === "?") {
        if (pattern[index + 2] !== ":") return false;
        index += 2;
      }
      depth++;
      atom = undefined;
    } else if (char === ")") {
      if (depth === 0) return false;
      depth--;
      atom = "group";
    } else if (char === "?" || char === "*" || char === "+") {
      // A single optional atom gives at most two paths. An unbounded repeat
      // must consume one character per step and only be tried at input start.
      if (quantified || !atom || (char !== "?" && (pattern[0] !== "^" || atom !== "single"))) return false;
      quantified = true;
      atom = undefined;
    } else if (char === "|" || char === "{" || char === "}" || char === "]") {
      return false;
    } else {
      atom = char === "^" || char === "$" ? undefined : "single";
    }
  }
  return !inClass && depth === 0;
}

function matchGrepFiles(regex: RegExp, files: GrepInput[], limit: number, literal?: string): GrepMatch[] {
  const matches: GrepMatch[] = [];
  const lit = literal && !regex.ignoreCase ? literal : undefined;
  for (const { file, text } of files) {
    const remaining = limit - matches.length;
    if (remaining <= 0) break;
    if (lit !== undefined) {
      let hit = text.indexOf(lit, 0);
      if (hit === -1) continue;
      let line = 1;
      let pos = 0;
      let hitCount = 0;
      while (hit !== -1 && hitCount < remaining) {
        let nl = text.indexOf("\n", pos);
        while (nl !== -1 && nl < hit) {
          line++;
          pos = nl + 1;
          nl = text.indexOf("\n", pos);
        }
        const lineEnd = nl === -1 ? text.length : (nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
        matches.push({ file, line, text: text.slice(pos, lineEnd) });
        hitCount++;
        if (nl === -1) break;
        line++;
        pos = nl + 1;
        hit = text.indexOf(lit, pos);
      }
      continue;
    }
    let pos = 0;
    let line = 1;
    let hitCount = 0;
    const len = text.length;
    while (pos <= len && hitCount < remaining) {
      const nl = text.indexOf("\n", pos);
      const end = nl === -1 ? len : (nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
      const slice = text.slice(pos, end);
      if (regex.test(slice)) {
        matches.push({ file, line, text: slice });
        hitCount++;
      }
      if (nl === -1) break;
      pos = nl + 1;
      line++;
    }
  }
  return matches;
}
const grepWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const regex = new RegExp(workerData.pattern, workerData.flags);
const matchFiles = (${matchGrepFiles.toString()});
parentPort.on("message", ({ files, limit }) => parentPort.postMessage(matchFiles(regex, files, limit)));
`;

function createGrepWorker(pattern: string, flags: string) {
  const worker = new Worker(grepWorkerSource, {
    eval: true, workerData: { pattern, flags },
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  let failure: Error | undefined;
  worker.on("error", (error) => { failure = error; });
  worker.on("exit", (code) => { failure ??= new Error(`Search worker exited (${code})`); });
  return {
    search(files: GrepInput[], limit: number): Promise<GrepMatch[]> {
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
        worker.postMessage({ files, limit });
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

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
async function readText(path: string): Promise<string> {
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
    const text = utf8Decoder.decode(bytes.subarray(0, bytesRead));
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

async function serializeWrite<T>(root: string, signal: AbortSignal | undefined, write: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const previous = editQueues.get(root);
  const run = async () => {
    signal?.throwIfAborted();
    return write();
  };
  const operation = previous ? previous.catch(() => {}).then(run) : run();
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
      for await (const { path: file } of sortedFiles(root, start, explicit, limit > 16)) {
        const relBase = display(base, file);
        if (matcher.match(relBase)) {
          found.push(display(root, file));
          if (found.length === limit) break;
        }
      }
      return found;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async function grep(pattern: string, opts: GrepOptions = {}, internalMax = 200) {
    if (typeof pattern !== "string" || pattern.length > 200) throw new Error("Regex pattern exceeds 200 characters");
    const regex = new RegExp(pattern, opts.flags?.replace(/[gy]/g, ""));
    const limit = limitOf(opts.limit, 200);
    const matches: GrepMatch[] = [];
    const start = guardPath(root, opts.path ?? ".");
    if (!limit) return matches;
    // Multiline anchors may retry mid-input. Unicode sets can match strings.
    const inline = !regex.multiline && !regex.flags.includes("v") && isSafeLinearRegex(pattern);
    const worker = inline ? undefined : createGrepWorker(regex.source, regex.flags);
    const literal = !/[\\^$.*+?()[\]{}|\r\n]/.test(pattern) ? pattern : undefined;
    const search = async (batch: SearchFile[]) => {
      const files = await listMap(batch, 16, async ({ path, target }) => {
        try { return [{ file: display(root, path), text: await readText(target ?? path) }]; }
        catch { return []; }
      });
      const inputs = files.flat();
      if (!inputs.length) return;
      const remaining = limit - matches.length;
      const found = worker ? await worker.search(inputs, remaining) : matchGrepFiles(regex, inputs, remaining, literal);
      matches.push(...found);
    };
    try {
      if ((await stat(start)).isDirectory()) {
        const batch: SearchFile[] = [];
        // Start small for low limits, but ramp up on sparse searches.
        let batchSize = Math.min(32, limit);
        for await (const file of sortedFiles(root, start, new Set(display(root, start).split("/")), limit > 16)) {
          batch.push(file);
          if (batch.length < batchSize) continue;
          await search(batch);
          batch.length = 0;
          if (matches.length >= limit) break;
          batchSize = Math.min(128, batchSize * 2);
        }
        if (batch.length) await search(batch);
      } else {
        await search([{ path: start }]);
      }
      return matches;
    } finally {
      await worker?.terminate();
    }
  }

  async function read(path: string, opts: ReadOptions = {}): Promise<string> {
    return readSlice(await readText(guardPath(root, path)), opts);
  }

  async function readMany(paths: string[], opts: ReadOptions = {}) {
    if (!Array.isArray(paths) || paths.length > 200) throw new Error("readMany accepts at most 200 paths");
    const results = await listMap(paths, 64, async (path) => {
      try {
        const full = guardPath(root, path);
        return { file: { path: display(root, full), content: readSlice(await readText(full), opts) } };
      } catch (error) {
        return { refused: { tool: "readMany", reason: message(error) } };
      }
    });
    return {
      files: results.flatMap(({ file }) => file ? [file] : []),
      refusedCalls: results.flatMap(({ refused }) => refused ? [refused] : []),
    };
  }

  async function write(path: string, content: string, signal?: AbortSignal): Promise<{ path: string; bytes: number }> {
    if (typeof content !== "string") throw new Error("Expected text content");
    return serializeWrite(root, signal, async () => {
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
        const destination = guardPath(root, full);
        signal?.throwIfAborted();
        await rename(temp, destination);
      } finally {
        await rm(temp, { force: true });
      }
      return { path: display(root, full), bytes: Buffer.byteLength(content) };
    });
  }

  async function applyEdits(items: EditItem[], signal?: AbortSignal) {
    const unique = new Set<string>();
    const plans: { file: string; original: string; next: string; mode: number; mtimeMs: number; size: number }[] = [];
    if (!Array.isArray(items) || items.length > 50) throw new Error("editMany accepts at most 50 files");
    const validated = items.map(({ path, oldText, newText }) => {
      if (typeof oldText !== "string" || typeof newText !== "string") throw new Error("Expected text replacements");
      const file = guardPath(root, path);
      const key = process.platform === "win32" ? file.toLowerCase() : file;
      if (unique.has(key)) throw new Error("Duplicate edit path");
      unique.add(key);
      return { file, oldText, newText };
    });
    const computed = await listMap(validated, 32, async ({ file, oldText, newText }) => {
      const [original, info] = await Promise.all([readText(file), stat(file)]);
      let effectiveOld = oldText;
      let effectiveNew = newText;
      if (original.indexOf(effectiveOld) === -1 && original.includes("\r\n") && !oldText.includes("\r\n") && oldText.includes("\n")) {
        const crlfOld = oldText.replaceAll("\n", "\r\n");
        if (original.indexOf(crlfOld) !== -1) {
          effectiveOld = crlfOld;
          effectiveNew = newText.includes("\r\n") ? newText : newText.replaceAll("\n", "\r\n");
        }
      }
      const diagnostic = editDiagnostic(original, effectiveOld);
      if (diagnostic) throw new Error(diagnostic);
      const at = original.indexOf(effectiveOld);
      const next = original.slice(0, at) + effectiveNew + original.slice(at + effectiveOld.length);
      return { file, original, next, mode: info.mode & 0o777, mtimeMs: info.mtimeMs, size: info.size };
    });
    plans.push(...computed);
    const staged: { file: string; temp: string; original: string; mode: number; installed: boolean }[] = [];
    let rollbackFailed = false;
    try {
      for (const plan of plans) {
        const directory = dirname(plan.file);
        const temp = join(directory, `.pi-turbo-${randomUUID()}`);
        staged.push({ file: plan.file, temp, original: plan.original, mode: plan.mode, installed: false });
      }
      await listMap(plans.map((plan, index) => ({ plan, entry: staged[index] })), 16, async ({ plan, entry }) => {
        signal?.throwIfAborted();
        await writeFile(entry.temp, plan.next, { flag: "wx", mode: 0o600 });
        if (plan.mode !== 0o600) await chmod(entry.temp, plan.mode);
      });
      for (const [index, entry] of staged.entries()) {
        const plan = plans[index];
        const cur = await stat(entry.file);
        if (cur.mtimeMs !== plan.mtimeMs || cur.size !== plan.size) {
          if (await readText(entry.file) !== plan.original) throw new Error("File changed during edit");
        }
        signal?.throwIfAborted();
        await rename(entry.temp, entry.file);
        entry.installed = true;
      }
    } catch (error) {
      for (const entry of [...staged].reverse()) {
        if (!entry.installed) continue;
        const rb = join(dirname(entry.file), `.pi-turbo-rb-${randomUUID()}`);
        try {
          await writeFile(rb, entry.original, { flag: "wx", mode: 0o600 });
          if (entry.mode !== 0o600) await chmod(rb, entry.mode);
          await rename(rb, entry.file);
          entry.installed = false;
        } catch {
          await rm(rb, { force: true }).catch(() => {});
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) throw new Error("Edit rollback failed.", { cause: error });
      throw error;
    } finally {
      await Promise.allSettled(staged.map((entry) => rm(entry.temp, { force: true })));
    }
    return { edited: plans.map(({ file }) => display(root, file)) };
  }

  async function editMany(items: EditItem[], signal?: AbortSignal) {
    return serializeWrite(root, signal, () => applyEdits(items, signal));
  }

  return { glob, grep, read, readMany, write, editMany, edit: (path: string, oldText: string, newText: string, signal?: AbortSignal) =>
    editMany([{ path, oldText, newText }], signal) };
}

const pathOpts = { path: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 0 })) };
const readOpts = { offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: pathOpts.limit };
const editItem = Type.Object({ path: Type.String(), oldText: Type.String(), newText: Type.String() });
const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

export function registerBatchTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "glob", label: "Glob", description: "Find workspace files matching a glob pattern. If you will read, cross-reference, or aggregate matched files, skip top-level glob and run ONE code_exec with await readMany(\"**/*\") directly.",
    parameters: Type.Object({ pattern: Type.String(), ...pathOpts }),
    outputSchema: Type.Array(Type.String()),
    async execute(_id, { pattern, ...options }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).glob(pattern, options);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
  pi.registerTool({
    name: "grep", label: "Grep", description: "Search workspace text files for a single pattern (for counts/nested/multi-step use code_exec grep(re,{stats:true})).",
    parameters: Type.Object({ pattern: Type.String({ maxLength: 200 }), ...pathOpts, flags: Type.Optional(Type.String()) }),
    outputSchema: Type.Array(Type.Object({ file: Type.String(), line: Type.Integer(), text: Type.String() })),
    async execute(_id, { pattern, ...options }, _signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).grep(pattern, options);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
  pi.registerTool({
    name: "readMany", label: "Read many", description: "Read <=8 workspace files (>8KB truncates to 1KB; for filter/agg/edit use code_exec).",
    parameters: Type.Object({ paths: Type.Array(Type.String(), { maxItems: 8 }), ...readOpts }),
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
    name: "editMany", label: "Edit many", description: "Apply <=8 atomic single-match edits (for inspect+edit or >8 files use code_exec).",
    parameters: Type.Object({ items: Type.Array(editItem, { maxItems: 8 }) }),
    outputSchema: Type.Object({ edited: Type.Array(Type.String()) }),
    async execute(_id, { items }, signal, _update, ctx) {
      const result = await createBatchTools(ctx.cwd).editMany(items, signal);
      return { content: text(result), details: undefined, structuredContent: result };
    },
  });
}
