import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "acorn";
import { Type } from "typebox";
import type { QuickJS as QuickJSVM } from "quickjs-wasi";
import { createBatchTools, type EditItem } from "./batch-tools.js";
import { formatCodeExecOutput, type CodeExecOutput, type Json } from "./dlp-spool.js";
import { buildEnvironmentNames, findPosixBash, guardPath, guardShell } from "./guards.js";

export const MAX_CAPABILITY_CALLS = 500;
export const MAX_CODE_BYTES = 32768;
export const DEFAULT_TIMEOUT_SEC = 60;
export const MAX_TIMEOUT_SEC = 120;
const STANDBY_TTL = 30_000;
const require = createRequire(import.meta.url);
const CAPABILITIES = ["read", "readMany", "write", "edit", "editMany", "glob", "grep", "bash", "$"] as const;

type PreparedRun = { root: string; source: string; entry: string; modules: Record<string, string> };
type ShellResult = { stdout: string; stderr: string; exitCode: number };
type Capability = typeof CAPABILITIES[number];
type Call = { kind: "call"; id: number; name: Capability; args: Json[] };
type Reply = { kind: "reply"; id: number; value?: Json; error?: string };
type WorkerRun = { kind: "run"; run: PreparedRun };
type WorkerMessage = { kind: "ready" } | { kind: "done"; output: CodeExecOutput } | Call;

const sandboxSetup = String.raw`
((bridge, log, names) => {
  const jsonParse = JSON.parse;
  const jsonStringify = JSON.stringify;
  const call = async (name, args) => jsonParse(await bridge(name, jsonStringify(args)));
  const statics = Object.fromEntries(names.filter(name => name !== "$").map(name =>
    [name, (...args) => call(name, args)]
  ));
  const rawEditMany = statics.editMany;
  if (rawEditMany) {
    statics.editMany = async (itemsOrGlob, fn) => {
      if (typeof fn === "function") {
        const { files } = await statics.readMany(itemsOrGlob);
        const edits = [];
        for (const f of files) {
          const next = await fn(f.content, f.path);
          if (typeof next === "string" && next !== f.content) edits.push({ path: f.path, oldText: f.content, newText: next });
        }
        return edits.length ? rawEditMany(edits) : { edited: [] };
      }
      return rawEditMany(itemsOrGlob);
    };
  }
  const quoteShellArg = (value) => "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
  const shellArg = (value) => Array.isArray(value) ? value.map(quoteShellArg).join(" ") : quoteShellArg(value);

  class ShellCall {
    constructor(promise, allowFailure = false) {
      this._p = promise;
      this._allowFailure = allowFailure;
      this._p.catch(() => {});
    }
    async checked() {
      const result = await this._p;
      if (!this._allowFailure && result.exitCode !== 0) {
        throw new Error(result.stderr || "Shell exited " + result.exitCode);
      }
      return result;
    }
    then(resolve, reject) { return this.checked().then(resolve, reject); }
    async text() { return (await this.checked()).stdout; }
    async json() { return jsonParse(await this.text()); }
    nothrow() { return this._allowFailure ? this : new ShellCall(this._p, true); }
  }

  const shell = (strings, ...values) => {
    if (!Array.isArray(strings) || !Array.isArray(strings.raw)) throw new TypeError("$ requires a tagged template");
    const command = strings.reduce((text, chunk, i) => {
      if (i < values.length) {
        let quote = "";
        for (let j = 0; j < chunk.length; j++) {
          const char = chunk[j];
          if (char === "\\" && quote !== "'") {
            if (++j === chunk.length) throw new TypeError("Place shell substitutions outside escapes");
          } else if (char === quote) {
            quote = "";
          } else if (!quote && (char === "'" || char === '"')) {
            quote = char;
          }
        }
        if (quote) throw new TypeError("Place shell substitutions outside quotes");
      }
      return text + (i ? shellArg(values[i - 1]) : "") + chunk;
    }, "");
    return new ShellCall(call("$", [command]));
  };
  const tools = Object.freeze({ ...statics, $: shell });
  const print = (stream) => (...values) => log(stream, values.map(value => {
    if (typeof value === "string") return value;
    try { return jsonStringify(value) ?? String(value); } catch { return String(value); }
  }).join(" ") + "\n");
  Object.assign(globalThis, tools, {
    tools,
    console: Object.freeze({ log: print("stdout"), info: print("stdout"), debug: print("stdout"),
      warn: print("stderr"), error: print("stderr") })
  });
  delete globalThis.__turboBridge;
  delete globalThis.__turboLog;
})
`;

async function workerMain(
  config: { wasmPath: string; setup: string; capabilities: string[]; maxCalls: number },
  { QuickJS, EvalFlags }: typeof import("quickjs-wasi"),
  readFile: typeof import("node:fs/promises").readFile,
  readLines: typeof createInterface,
) {
  let run: PreparedRun | undefined;
  const vm = await QuickJS.create({
    wasm: await readFile(config.wasmPath),
    memoryLimit: 48 * 1024 * 1024,
    moduleLoader: {
      normalize(base, specifier) {
        if (/^file:/.test(specifier)) return specifier;
        if (/^\.\.?\//.test(specifier) && base.startsWith("file:")) return new URL(specifier, base).href;
        throw new Error("Only workspace ESM imports are supported");
      },
      load(name) {
        if (run && Object.hasOwn(run.modules, name)) return run.modules[name];
        throw new Error("Workspace module is unavailable");
      },
    },
  });
  const pending = new Map<number, ReturnType<QuickJSVM["newPromise"]>>();
  let drained: (() => void) | undefined;
  let calls = 0;
  let used = false;
  let stdout = "";
  let stderr = "";
  const append = (stream: string, chunk: string) => {
    // Bound the capture above the disk spool limit while avoiding unbounded output.
    const maxChars = 2 * 1024 * 1024;
    if (stream === "stdout") stdout += chunk.slice(0, Math.max(0, maxChars - stdout.length));
    else stderr += chunk.slice(0, Math.max(0, maxChars - stderr.length));
  };
  const send = (message: WorkerMessage, flushed?: () => void) =>
    process.stdout.write(JSON.stringify(message) + "\n", flushed);
  const bridge = vm.newFunction("turboBridge", (name, raw) => {
    if (calls >= config.maxCalls) throw new Error("Capability call limit exceeded");
    const id = ++calls;
    const args = JSON.parse(raw.toString()) as Json[];
    const deferred = vm.newPromise();
    pending.set(id, deferred);
    send({ kind: "call", id, name: name.toString() as Capability, args });
    return deferred.handle;
  });
  const log = vm.newFunction("turboLog", (stream, value) => { append(stream.toString(), value.toString()); return vm.undefined; });
  vm.setProp(vm.global, "__turboBridge", bridge);
  vm.setProp(vm.global, "__turboLog", log);
  bridge.dispose();
  log.dispose();
  vm.evalCode(config.setup + `(__turboBridge, __turboLog, ${JSON.stringify(config.capabilities)});`).dispose();
  const execute = async (job: PreparedRun): Promise<void> => {
    let output: Omit<CodeExecOutput, "stdout" | "stderr">;
    try {
      run = job;
      process.chdir(job.root);
      const evaluation = vm.evalCode(job.source, job.entry, EvalFlags.TYPE_MODULE);
      vm.executePendingJobs();
      const completion = await vm.resolvePromise(evaluation);
      evaluation.dispose();
      if ("error" in completion) {
        output = { error: completion.error.consume((error) => error.toString()) };
      } else {
        output = { result: completion.value.consume((namespace) => namespace.getProp("default").consume((value) => JSON.parse(value.toString()) as Json)) };
      }
    } catch (error) {
      output = { error: error instanceof Error ? error.message : String(error) };
    }
    if (pending.size) await new Promise<void>((resolve) => { drained = resolve; });
    send({ kind: "done", output: { stdout, stderr, ...output } }, () => process.exit(0));
  };

  const input = readLines({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    const message = JSON.parse(line) as WorkerRun | Reply;
    if (message.kind === "run" && !used) {
      used = true;
      void execute(message.run);
    }
    if (message.kind === "reply") {
      const deferred = pending.get(message.id);
      if (!deferred) return;
      pending.delete(message.id);
      try {
        if (message.error !== undefined) {
          vm.newError(message.error).consume((error) => deferred.reject(error));
        } else {
          vm.newString(JSON.stringify(message.value ?? null)).consume((payload) => deferred.resolve(payload));
        }
        vm.executePendingJobs();
      } catch (error) {
        send({ kind: "done", output: { stdout, stderr, error: String(error) } }, () => process.exit(0));
      }
      if (!pending.size) drained?.();
    }
  });
  input.once("close", () => process.exit(0));
  send({ kind: "ready" });
}

interface SyntaxNode {
  type: string;
  start: number;
  end: number;
  source?: SyntaxNode;
  value?: unknown;
  body?: SyntaxNode[];
  [key: string]: unknown;
}

function moduleNodes(text: string, main: boolean): SyntaxNode[] {
  const ast = parse(text, {
    ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: main,
  }) as unknown as SyntaxNode;
  const modules: SyntaxNode[] = [];
  const nodes = [ast];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type.startsWith("Import") || node.type.startsWith("Export")) modules.push(node);
    for (const child of Object.values(node)) {
      for (const candidate of Array.isArray(child) ? child : [child]) {
        if (candidate && typeof candidate === "object" && typeof candidate.type === "string") nodes.push(candidate);
      }
    }
  }
  return modules;
}

function wrapEntry(body: string, declarations = ""): string {
  return `${declarations}\nconst __turboSerialize = JSON.stringify;
export default __turboSerialize(await (async () => {\n${body}\n})(), (_key, value) =>
  typeof value === "bigint" ? value.toString() : value) ?? "null";`;
}

async function prepareRun(root: string, code: string): Promise<PreparedRun> {
  const entry = "data:text/javascript,pi-turbo";
  const modules: Record<string, string> = Object.create(null);
  const entryNodes = moduleNodes(code, true);
  if (!entryNodes.length) return { root, entry, source: wrapEntry(code), modules };
  let moduleBytes = 0;
  const { read } = createBatchTools(root);
  const seen = new Set<string>();
  const entryBase = pathToFileURL(join(root, ".pi-turbo-entry.mjs")).href;
  async function transform(text: string, base: string, main: boolean): Promise<string> {
    const replacements: { start: number; end: number; value: string }[] = [];
    const staticDeclarations: SyntaxNode[] = [];
    for (const node of main ? entryNodes : moduleNodes(text, false)) {
      if (main && (node.type === "ImportDeclaration" || node.type.startsWith("Export") && node.source)) {
        staticDeclarations.push(node);
      }
      if (node.source?.type === "Literal" && typeof node.source.value === "string") {
        const specifier = node.source.value;
        if (!/^\.\.?\//.test(specifier) && !specifier.startsWith("file:")) {
          throw new Error("Only workspace ESM imports are supported");
        }
        const url = new URL(specifier, base);
        if (url.search || url.hash || url.protocol !== "file:") throw new Error("Invalid workspace module URL");
        const file = guardPath(root, fileURLToPath(url));
        const href = pathToFileURL(file).href;
        replacements.push({ start: node.source.start, end: node.source.end, value: JSON.stringify(href) });
        if (!seen.has(href)) {
          seen.add(href);
          const info = await stat(file);
          if (seen.size > 50 || info.size > MAX_CODE_BYTES) throw new Error("Workspace module limit exceeded");
          if (!info.isFile()) throw new Error("Expected a workspace module file");
          const source = await read(file);
          if (Buffer.byteLength(source) > MAX_CODE_BYTES) throw new Error("Workspace module limit exceeded");
          moduleBytes += Buffer.byteLength(source);
          if (moduleBytes > 256 * 1024) throw new Error("Workspace module byte limit exceeded");
          modules[href] = await transform(source, href, false);
        }
      }
    }
    const render = (start: number, end: number) => {
      let at = start;
      let result = "";
      for (const edit of replacements) {
        if (edit.start < start || edit.end > end) continue;
        result += text.slice(at, edit.start) + edit.value;
        at = edit.end;
      }
      return result + text.slice(at, end);
    };
    replacements.sort((a, b) => a.start - b.start);
    if (!main) return render(0, text.length);
    staticDeclarations.sort((a, b) => a.start - b.start);
    let at = 0;
    let body = "";
    const declarations = [];
    for (const node of staticDeclarations) {
      body += render(at, node.start);
      declarations.push(render(node.start, node.end));
      at = node.end;
    }
    body += render(at, text.length);
    return wrapEntry(body, declarations.join("\n"));
  }
  return { root, entry, source: await transform(code, entryBase, true), modules };
}

interface Worker {
  child: ChildProcessWithoutNullStreams;
  messages: EventEmitter<{ message: [WorkerMessage] }>;
  failure: () => Error;
  readyPromise: Promise<void>;
  expiry?: NodeJS.Timeout;
}

const standby = new Map<string, Worker>();
const running = new Set<() => void>();
let exitHookRegistered = false;

function installExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", disposeWarmWorkers);
}

function setReferenced(worker: Worker, referenced: boolean): void {
  const method = referenced ? "ref" : "unref";
  worker.child[method]();
  for (const pipe of [worker.child.stdin, worker.child.stdout, worker.child.stderr]) {
    (pipe as Socket)[method]?.();
  }
}

function stopWorker(worker: Worker, force = false): void {
  clearTimeout(worker.expiry);
  worker.child.kill(force ? "SIGKILL" : undefined);
  setReferenced(worker, false);
}

function createWorker(): Worker {
  const config = {
    wasmPath: require.resolve("quickjs-wasi/quickjs.wasm"),
    setup: sandboxSetup,
    capabilities: CAPABILITIES,
    maxCalls: MAX_CAPABILITY_CALLS,
  };
  const moduleUrl = pathToFileURL(require.resolve("quickjs-wasi")).href;
  const script = `import * as quickjs from ${JSON.stringify(moduleUrl)};
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
await (${workerMain.toString()})(${JSON.stringify(config)}, quickjs, readFile, createInterface);`;
  // Standalone Bun reports the Pi binary as execPath. Use a portable protocol
  // instead of relying on compatible advanced IPC framing between Bun and Node.
  const embeddedBun = Boolean(process.versions.bun);
  const child = spawn(embeddedBun ? "node" : process.execPath, ["--input-type=module", "--eval", script], {
    cwd: tmpdir(), stdio: "pipe", windowsHide: true,
    env: {
      ...(embeddedBun ? { PATH: process.env.PATH } : {}),
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    },
  });
  const messages = new EventEmitter<{ message: [WorkerMessage] }>();
  let stderr = Buffer.alloc(0);
  let childError: Error | undefined;
  let closeCode: number | null = null;
  let closeSignal: NodeJS.Signals | null = null;
  let ready = false;
  const failure = () => new Error(`${ready ? "Worker exited unexpectedly" : "Worker exited before readiness"}`
    + ` (code=${closeCode ?? "none"}, signal=${closeSignal ?? "none"})`
    + (childError ? `: ${childError.message}` : "") + (stderr.length ? `; stderr: ${stderr.toString().trim()}` : ""));
  child.on("error", (error) => { childError ??= error; });
  child.stdin.on("error", (error) => { childError ??= error; });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr = Buffer.concat([stderr, chunk.subarray(0, 4096 - stderr.length)]);
  });
  const readyPromise = new Promise<void>((resolve, reject) => {
    messages.once("message", (message) => {
      if (message.kind === "ready") { ready = true; resolve(); }
    });
    // close fires after stderr drains, unlike exit.
    child.once("close", (code, signal) => { closeCode = code; closeSignal = signal; reject(failure()); });
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let message: WorkerMessage;
    try { message = JSON.parse(line) as WorkerMessage; }
    catch { return; }
    if (message && typeof message === "object") messages.emit("message", message);
  });
  void readyPromise.catch(() => {});
  return { child, messages, readyPromise, failure };
}

export function prewarmWorker(workspaceRoot: string): Promise<void> {
  if (process.env.PI_TURBO_WARM === "0") return Promise.resolve();
  let root: string;
  try { root = guardPath(workspaceRoot, "."); } catch (error) { return Promise.reject(error); }
  installExitHook();
  const existing = standby.get(root);
  if (existing) {
    standby.delete(root);
    standby.set(root, existing);
    return existing.readyPromise;
  }
  const worker = createWorker();
  standby.set(root, worker);
  const evict = () => {
    if (standby.get(root) !== worker) return;
    standby.delete(root);
    stopWorker(worker);
  };
  worker.expiry = setTimeout(evict, STANDBY_TTL);
  worker.expiry.unref();
  worker.child.once("close", evict);
  setReferenced(worker, false);
  if (standby.size > 2) {
    const [oldRoot, oldWorker] = standby.entries().next().value!;
    standby.delete(oldRoot);
    stopWorker(oldWorker);
  }
  return worker.readyPromise;
}

let warmEpoch = 0;

export function disposeWarmWorkers(): void {
  warmEpoch++;
  for (const worker of standby.values()) stopWorker(worker);
  standby.clear();
  for (const cancel of running) cancel();
}

function shell(root: string, command: string, signal: AbortSignal): Promise<ShellResult> {
  try { command = guardShell(command, root); } catch (error) {
    return Promise.resolve({ stdout: "", stderr: String(error), exitCode: 126 });
  }
  signal.throwIfAborted();
  const executable = findPosixBash();
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const env: NodeJS.ProcessEnv = windows
      ? { PATH: join(executable, ".."), SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
      : { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
    for (const name of buildEnvironmentNames) env[name] = process.env[name];
    const child = spawn(executable, ["--noprofile", "--norc", "-o", "pipefail", "-c", command], {
      cwd: root, env, detached: !windows, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    const abort = () => {
      try {
        if (!windows && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* shell has already exited */ }
    };
    signal.addEventListener("abort", abort, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value.slice(0, Math.max(0, 2_097_152 - stdout.length)); });
    child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value.slice(0, Math.max(0, 2_097_152 - stderr.length)); });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

function capabilities(root: string, signal: AbortSignal) {
  const tools = createBatchTools(root);
  return {
    read: tools.read,
    readMany: async (paths: string | string[], opts?: any) => {
      const list = typeof paths === "string" ? await tools.glob(paths, opts, 2000) : paths;
      if (!Array.isArray(list)) return tools.readMany(list as unknown as string[], opts);
      let result: { files: { path: string; content: string }[]; refusedCalls: { tool: string; reason: string }[] };
      if (list.length <= 200) {
        result = await tools.readMany(list, opts);
      } else {
        const files: { path: string; content: string }[] = [];
        const refusedCalls: { tool: string; reason: string }[] = [];
        for (let i = 0; i < list.length; i += 200) {
          const chunk = await tools.readMany(list.slice(i, i + 200), opts);
          files.push(...chunk.files);
          refusedCalls.push(...chunk.refusedCalls);
        }
        result = { files, refusedCalls };
      }
      if (opts?.json === true) {
        const files = result.files.map(({ path, content }) => {
          try { return { path, data: JSON.parse(content) }; }
          catch (e) { return { path, error: e instanceof Error ? e.message : String(e) }; }
        });
        return { files, refusedCalls: result.refusedCalls };
      }
      return result;
    },
    write: (path: string, content: string) => tools.write(path, content, signal),
    edit: (path: string, oldText: string, newText: string) => tools.edit(path, oldText, newText, signal),
    editMany: (items: EditItem[]) => tools.editMany(items, signal),
    glob: (pattern: string, opts?: any) => tools.glob(pattern, opts, 2000),
    grep: async (pattern: string, opts?: any) => {
      if (opts?.stats === true) {
        const flags = (typeof opts.flags === 'string' ? opts.flags.replace(/[gy]/g, '') : '') + 'g';
        const re = new RegExp(pattern, flags);
        const targetPath = typeof opts.path === 'string' ? opts.path.replace(/\\/g, '/').replace(/\/+$/, '') : '';
        const globPat = targetPath ? `${targetPath}/**/*` : '**/*';
        const paths = await tools.glob(globPat, {}, 2000);
        const counts: Record<string, number> = Object.create(null);
        const tokenFiles: Record<string, Set<string>> = Object.create(null);
        const fileSet = new Set<string>();
        let totalMatches = 0;
        for (let i = 0; i < paths.length; i += 200) {
          const { files } = await tools.readMany(paths.slice(i, i + 200));
          for (const f of files) {
            re.lastIndex = 0;
            let hit: RegExpExecArray | null;
            let matched = false;
            while ((hit = re.exec(f.content)) !== null) {
              matched = true;
              const tok = hit.at(1) ?? hit.at(0) ?? '';
              counts[tok] = (counts[tok] ?? 0) + 1;
              (tokenFiles[tok] ??= new Set()).add(f.path);
              totalMatches++;
              if ((hit.at(0) ?? '').length === 0) re.lastIndex++;
            }
            if (matched) fileSet.add(f.path);
          }
        }
        const fileCounts: Record<string, number> = {};
        const filesByToken: Record<string, string[]> = {};
        for (const [k, set] of Object.entries(tokenFiles)) {
          fileCounts[k] = set.size;
          filesByToken[k] = [...set].sort();
        }
        return { counts: { ...counts }, fileCounts, filesByToken, totalMatches, matchedFiles: fileSet.size };
      }
      return tools.grep(pattern, opts, 2000);
    },
    bash: async (command: string, opts?: { timeoutSec?: number }) => {
      const timeoutSec = opts?.timeoutSec;
      if (timeoutSec !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec < 0.001 || timeoutSec > MAX_TIMEOUT_SEC)) {
        throw new Error(`bash timeoutSec must be between 0.001 and ${MAX_TIMEOUT_SEC}`);
      }
      const deadline = timeoutSec === undefined ? undefined : AbortSignal.timeout(Math.ceil(timeoutSec * 1000));
      const result = await shell(root, command, deadline ? AbortSignal.any([signal, deadline]) : signal);
      if (deadline?.aborted) throw new Error("Shell command timed out");
      if (result.exitCode !== 0) throw new Error(result.stderr || `Shell exited ${result.exitCode}`);
      return result;
    },
    $: (command: string) => shell(root, command, signal),
  };
}

export async function runCodeExec(workspaceRoot: string, code: string, options: {
  timeoutSec?: number; signal?: AbortSignal;
} = {}): Promise<CodeExecOutput> {
  const failure = (error: unknown): CodeExecOutput => ({ stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) });
  if (typeof code !== "string" || Buffer.byteLength(code) > MAX_CODE_BYTES) return failure("Code exceeds 32768 bytes");
  let prepared: PreparedRun;
  try {
    options.signal?.throwIfAborted();
    prepared = await prepareRun(guardPath(workspaceRoot, "."), code);
    options.signal?.throwIfAborted();
  } catch (error) { return failure(error); }

  installExitHook();
  const { root } = prepared;
  const warm = process.env.PI_TURBO_WARM !== "0" ? standby.get(root) : undefined;
  if (warm) {
    standby.delete(root);
    clearTimeout(warm.expiry);
  }
  const worker = warm ?? createWorker();
  const mode = warm ? "warm" : "cold";
  setReferenced(worker, true);
  const controller = new AbortController();
  const methods = capabilities(root, controller.signal);
  const timeout = Number.isFinite(options.timeoutSec) ? Math.min(MAX_TIMEOUT_SEC, Math.max(0.001, options.timeoutSec!)) : DEFAULT_TIMEOUT_SEC;
  return new Promise<CodeExecOutput>((resolve) => {
    let calls = 0;
    let settled = false;
    const finish = (output: CodeExecOutput, stop: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(cancel);
      options.signal?.removeEventListener("abort", abort);
      worker.messages.removeListener("message", handle);
      controller.abort();
      if (stop) {
        stopWorker(worker);
      } else {
        setReferenced(worker, false);
      }
      resolve({ ...output, worker: mode });
      if (!stop && process.env.PI_TURBO_WARM !== "0") {
        setImmediate(() => {
          if (epoch === warmEpoch) void prewarmWorker(root).catch(() => {});
        }).unref();
      }
    };
    const cancel = () => finish(failure("Worker disposed"), true);
    const abort = () => finish(failure(options.signal?.reason ?? "Execution aborted"), true);
    const handle = (message: WorkerMessage) => {
      if (message.kind === "done") {
        finish(message.output, false);
      } else if (message.kind === "call") {
        const reply = (value: Omit<Reply, "kind" | "id">) => {
          if (!settled && worker.child.stdin.writable) {
            worker.child.stdin.write(JSON.stringify({ kind: "reply", id: message.id, ...value }) + "\n");
          }
        };
        if (++calls > MAX_CAPABILITY_CALLS || !Object.hasOwn(methods, message.name) || !Array.isArray(message.args)) {
          reply({ error: "Capability not available or call limit exceeded" });
          return;
        }
        const invoke = methods[message.name] as (...args: Json[]) => Promise<Json | void>;
        void Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return invoke(...message.args);
        }).then((value) => reply({ value: value ?? null }), (error: unknown) => reply({
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    };
    const epoch = warmEpoch;
    const timer = setTimeout(() => finish(failure("Execution timed out"), true), timeout * 1000);
    running.add(cancel);
    worker.messages.on("message", handle);
    worker.child.once("close", () => finish(failure(worker.failure()), true));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    void worker.readyPromise.then(() => {
      if (!settled && worker.child.stdin.writable) {
        worker.child.stdin.write(JSON.stringify({ kind: "run", run: prepared }) + "\n");
      }
    }, (error) => finish(failure(error), true));
  });
}

export function registerCodeExec(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "code_exec", label: "Code exec",
    description: [
      "Run JavaScript with guarded workspace file tools and POSIX shell capabilities. Use return for the result.",
      "QuickJS WASM sandbox: Node built-ins (node:fs, node:path, process, Buffer, fetch) are unavailable; " +
        "use only the 9 provided capabilities and workspace-relative ESM imports.",
      "Await these capabilities:",
      "read(path, opts?) -> string",
      "readMany(paths, opts?) -> { files: { path, content }[], refusedCalls: { tool, reason }[] } (also accepts glob string or { json: true } -> { path, data })",
      "write(path, content) -> { path, bytes }",
      "edit(path, oldText, newText) -> { edited: string[] }",
      "editMany(items: { path, oldText, newText }[]) -> { edited: string[] } (or editMany(glob, (c, p) => next))",
      "glob(pattern, opts?) -> string[]",
      "grep(pattern, opts?) -> { file, line, text }[] (or { stats: true } -> { counts, fileCounts, filesByToken, totalMatches, matchedFiles })",
      "bash(cmd, opts?) -> { stdout, stderr, exitCode }. Supports opts.timeoutSec and throws on failure.",
      "$`cmd ${arg}` returns a shell call with .text(), .json(), and .nothrow().",
      "Write concise comment-free JS without pre-glob/ls; JSON: readMany(\"**/*.json\", { json: true }); cross-ref: readMany(\"**/*\") + Set diff; cond edit: editMany(\"**/*\", (c, p) => cond ? next : null). For batch reads, use const { files } = await readMany(paths).",
    ].join("\n"),
    parameters: Type.Object({
      code: Type.String({ maxLength: MAX_CODE_BYTES }),
      timeoutSec: Type.Optional(Type.Number({ minimum: 0.001, maximum: MAX_TIMEOUT_SEC })),
    }),
    outputSchema: Type.Object({
      stdout: Type.Optional(Type.String()), stderr: Type.Optional(Type.String()),
      result: Type.Optional(Type.Unknown()), resultPreview: Type.Optional(Type.String()),
      error: Type.Optional(Type.String()), truncated: Type.Optional(Type.Boolean()),
      spoolPath: Type.Optional(Type.String()),
      worker: Type.Optional(Type.Union([Type.Literal("warm"), Type.Literal("cold")])),
    }),
    async execute(_id, { code, timeoutSec }, signal, _update, ctx) {
      const output = await runCodeExec(ctx.cwd, code, { timeoutSec, signal });
      const json = formatCodeExecOutput(output);
      return {
        content: [{ type: "text", text: json }], details: undefined, structuredContent: JSON.parse(json) as Json,
        isError: output.error !== undefined,
      };
    },
  });
}
