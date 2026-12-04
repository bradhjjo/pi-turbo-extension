# Pi Turbo Extension

High-speed batch file tools, a single-use QuickJS WASM `code_exec` sandbox, and Zero-Trust security/DLP hooks for [Pi Coding Agent](https://github.com/earendil-works/pi) (`>=1.8.0`, Node.js `>=22.19.0`).

Works with **any LLM provider** supported by Pi (Anthropic, OpenAI, Google, Ollama, etc.). Registered batch tools are callable both directly and inside Pi's built-in `codemode`.

## Highlights

- **4.9x faster warm script execution**: Pre-warmed single-use QuickJS WASM workers drop warm `code_exec` latency from **19.04 ms -> 3.86 ms** (and cold starts from ~103 ms).
- **5x–7x faster workspace I/O**: Limit-aware directory traversal, literal/zero-split `grep` scanning with ReDoS worker isolation, cached path guard checks, and atomic in-memory rollback `editMany` (**11.85 ms -> 2.12 ms** for 24 files).
- **35%–52% faster end-to-end agent turns**: Real-world A/B tests against stock Pi show **1.55x–2.10x** wall-clock speedups and **10x–20x fewer tool calls** on multi-file inspection, aggregation, and conditional refactoring tasks.
- **Zero-Trust by default**: Workspace-jailed `PathGuard` (blocks `.git`, `.env*`, `.ssh`, `.aws`, symlinks escaping root, Windows ADS), fail-closed `ShellGuard` (blocks file redirections, background `&`, command substitution), and DLP-gated `0600` spooling with guaranteed valid `<= 8 KiB` JSON output.

---

## Installation & Quick Start

```sh
git clone https://github.com/bradhjjo/pi-turbo-extension.git
cd pi-turbo-extension
npm install
npm run check && npm test && npm run build

# Load directly in Pi
pi -e "$PWD/dist/index.js"
```

Or add it to your project or global Pi `settings.json`:

```json
{
  "extensions": ["/path/to/pi-turbo-extension/dist/index.js"]
}
```

> **Packaging note**: `quickjs-wasi` loads its `.wasm` binary at runtime, so keep `node_modules/` alongside `dist/index.js` when loading the extension.

---

## Registered Tools

| Tool | Purpose & Limits |
| --- | --- |
| `glob` | Sorted, limit-aware workspace file discovery (up to **500** results). Starts at the static directory prefix, skips `.git`/`node_modules`, and skips build directories (`dist`, `coverage`, `.next`, `build`, `out`) unless explicitly requested. |
| `grep` | Fast text search across files `<= 1 MiB` (up to **200** deterministic `file`/`line` matches). Linear/literal patterns run in-process with zero-split scanning; potentially backtracking regexes are isolated in a `worker_threads` worker with a 1.5 s timeout. |
| `readMany` | Concurrent UTF-8 reader for up to **200** files (concurrency 16). Supports 1-based `offset` and per-file `limit`. Blocked paths are reported in `refusedCalls` with `{ tool, reason }` without leaking raw paths. |
| `editMany` | Atomic all-or-nothing batch editor for up to **50** files. Validates unique matches and duplicate paths in memory first, stages temp files in parallel, verifies `mtimeMs`/`size` before rename, and rolls back automatically on failure. Failed edits return DLP-masked closest-line hints or 1-based multi-match line numbers. |
| `code_exec` | Single-turn workflow engine running inside a single-use **QuickJS WASM** worker (48 MiB heap, 32 KiB code cap, 50 capability calls, 60 s default / 120 s max timeout). |

When batch tools are enabled, Turbo's `grep` **replaces Pi's built-in `grep`** under the same name. Its schema is `pattern`, optional `path`, `limit`, and JS regex `flags`, with structured `{ file, line, text }` matches instead of the built-in tool's filtering and context options. Turbo does **not** honor `.gitignore`; it uses its own directory and sensitive-path exclusions. Directory searches report guarded file symlinks by their workspace link path and do not descend into directory symlinks.

### `code_exec` Sandbox & Capabilities

Inside `code_exec`, 9 capabilities are exposed both globally and on `tools.*`:

- `read(path, opts?) -> string`
- `readMany(paths, opts?) -> { files: { path, content }[], refusedCalls }`
- `write(path, content) -> { path, bytes }`
- `edit(path, oldText, newText) -> { edited: string[] }`
- `editMany(items: { path, oldText, newText }[]) -> { edited: string[] }`
- `glob(pattern, opts?) -> string[]`
- `grep(pattern, opts?) -> { file, line, text }[]`
- `bash(cmd, opts?) -> { stdout, stderr, exitCode }`
- `` $`cmd ${arg}` `` with `.text()`, `.json()`, `.nothrow()`, and safe POSIX argument/array escaping

```js
const paths = await glob("src/**/*.ini");
const { files } = await readMany(paths);
const edits = files
  .filter((f) => f.content.includes("env=prod") && f.content.includes("legacy=true"))
  .map((f) => ({ path: f.path, oldText: "legacy=true", newText: "legacy=false" }));
const { edited } = await editMany(edits);
// Requires git in PI_TURBO_SHELL_ALLOW.
const status = await $`git status -sb`.nothrow().text();
return { count: edited.length, status: status.trim() };
```

**QuickJS WASM Trade-off**: Node built-ins (`node:fs`, `node:path`, `process`, `Buffer`, `fetch`) are intentionally unavailable inside the VM. Scripts can only interact with the host through the 9 guarded capabilities and workspace-relative ESM imports (`./helper.mjs`), enforcing true Zero-Trust isolation.

---

## Benchmark-Driven Optimization Results

All optimizations were driven by iterative profiling across 30 engineering loops (microbenchmarks + live A/B Pi sessions on Linux, Node.js v26.14.0).

### 1. Microbenchmark Progression (Before vs. After)

| Benchmark | Initial Baseline | Optimized (`v0.1.0`) | Speedup |
| --- | ---: | ---: | ---: |
| `code_exec` warm simple (`return 42`) | 19.04 ms | **3.86 ms** | **4.9x** (-79.7%) |
| `code_exec` warm multi-step chain | 58.83 ms *(96 files)* | **25.15 ms** *(150 files)* | **3.7x+** per file |
| `editMany` atomic batch (24 files) | 11.85 ms | **2.12 ms** | **5.6x** (-82.1%) |
| `glob` nested traversal | 17.25 ms *(300 files)* | **5.93 ms** *(500 files)* | **4.8x** per file |
| `grep` safe regex search | 69.28 ms *(300 files)* | **15.83 ms** *(500 files)* | **7.3x** per file |
| `readMany` parallel read (150 files) | 6.96 ms | **5.99 ms** | **1.16x** (-13.9%) |
| `dlp` clean 1 MiB scan | 2.43 ms | **1.27 ms** | **1.9x** (-47.7%) |
| `formatCodeExecOutput` (4 KiB inline) | 0.05 ms | **0.03 ms** | **1.67x** (-40.0%) |

### 2. Live A/B Agent Benchmarks (Stock Pi vs. Pi Turbo)

Measured side-by-side on identical tasks with the same model (`gpt-6-luna`), comparing wall-clock completion time and tool call counts:

| Case | Task | Stock Pi (Turbo OFF) | Pi Turbo (ON) | Improvement |
| --- | --- | --- | --- | --- |
| **Bench-A** | Read 16 files & sum values (no `bash`) | 18.09 s *(16 calls)* | **12.10 s** *(1 call)* | **-33.1%** (1.50x) |
| **Bench-B** | Pattern search across 96 files | 14.30 s | **10.09 s** | **-29.4%** (1.42x) |
| **Bench-C -> F2** | Unhinted multi-condition aggregation (96 -> 150 files) | 9.43 s *(bash)* | **8.07 s** *(1 `code_exec`)* | Fixed **55.62 s -> 8.07 s** (**6.9x**) |
| **ULTRA-I** | 24-file inspect -> conditional edit -> verify | 37.24 s *(30 calls)* | **20.05 s** *(3 calls)* | **-46.2%** (1.86x) |
| **ULTRA-J** | 180-file unhinted multi-condition aggregation | 10.56 s *(bash)* | **6.74 s** *(1 `code_exec`)* | **-36.2%** (1.57x) |
| **ULTRA-K** | 20-file batch edit (no `bash`) | 50.14 s *(40 calls)* | **32.35 s** *(2 calls)* | **-35.5%** (1.55x) |
| **ULTRA-L** | 30-file 3-stage inspect -> upgrade -> sum verify | 37.49 s *(35 calls)* | **17.83 s** *(3 calls)* | **-52.4%** (2.10x) |

### 3. Key Engineering Changes That Drove the Gains

1. **Fixing LLM Retry Thrashing (55.62 s -> 8.07 s)**: Early A/B runs revealed a 485% regression on unhinted multi-file tasks because the model guessed `readMany()` returned an array instead of `{ files, refusedCalls }`, triggering 7 retries. Documenting exact capability signatures/return shapes, raising `readMany` from 100 -> 200 files, and adding a concise single-turn prompt rule eliminated retries and turned multi-turn pipelines into 1-shot `code_exec` calls.
2. **Sub-4 ms Warm QuickJS Workers (19.04 ms -> 3.86 ms)**: Moved VM bridge/capability setup before the `ready` message and replenished standby workers asynchronously via `setImmediate`. The current implementation parses with Acorn and uses JSON lines over stdio so Bun-hosted Pi can communicate with the Node worker.
3. **Eliminating Redundant Syscalls in Batch Tools**: Added short-TTL caches for `canonicalRoot` (5 s) and verified non-symlink directories (2 s), replaced per-file `.bak` disk writes in `editMany` with `mtimeMs`/`size` conflict checks + in-memory atomic rollback, and added zero-split literal/regex line scanning in `grep`.
4. **Zero-Overhead DLP Fast Path**: Added a single `FAST_DLP_HINT` pre-filter so clean outputs bypass full multi-regex redaction, and skipped redundant `tool_result` re-serialization on already-formatted `code_exec` responses.

---

## Security Model & Guards

- **PathGuard (`src/guards.ts`)**: Enforces workspace root containment across direct and symlink-resolved paths. Blocks `.git`, `.env*`, `.ssh`, `.aws`, `.kube`, `.docker`, `credentials`, `.npmrc`, `.pypirc`, `.netrc`, `*.tfstate*`, `secret`/`secrets` (including `secret.*`/`secrets.*`), `id_rsa`, `id_ecdsa`, `id_ed25519` (not their `.pub` files), `.git-credentials`, `.pgpass`, `*.pem`, `*.key`, parent traversal (`..`), and Windows ADS (`:`). Allows read-only access to the user's own `pi-turbo-spool/out-*.log` files while blocking writes.
- **ShellGuard (`src/guards.ts`)**: Strict allowlist of safe read-only/text commands, blocks command substitution, multiline scripts, background `&`, and file redirections (`>`, `>>`, `&>`, `<`) while preserving FD duplication (`2>&1`, `1>&2`, `>&2`). Fail-closed on Windows if POSIX Bash is unavailable. `PI_TURBO_SHELL_ALLOW` opts trusted commands into unrestricted options while retaining shell token checks and checking path-like positional arguments. This is not an OS sandbox: an opted-in command can run programs or read/write files itself, so only enable commands you trust with the agent's OS permissions.
- **DLP & Spooling (`src/dlp-spool.ts`)**: Masks Google/AWS/GitHub/OpenAI keys, Bearer/JWT tokens, and PEM private keys with deterministic `[REDACTED:<RULE>:<hash8>]` tags **before** writing anything to disk. Outputs exceeding `8 KiB` are spooled to `os.tmpdir()/pi-turbo-spool/` (`0600`, max `1 MiB`, 1-hour expiry) as sectioned text with long lines wrapped. The original tool response returns a bounded JSON preview and the spool path. Use Pi's `read` with line offsets to page through the spool without re-spooling.

---

## Configuration (Environment Variables)

Feature toggles are enabled by default; set them to `0` to disable. The extra shell allowlist is empty by default.

| Variable | Effect |
| --- | --- |
| `PI_TURBO_BATCH_TOOLS` | Register `glob`, `grep`, `readMany`, `editMany` |
| `PI_TURBO_CODE_EXEC` | Register `code_exec` QuickJS sandbox |
| `PI_TURBO_GUARD` | Enable `tool_call` PathGuard / ShellGuard hook |
| `PI_TURBO_SHELL_ALLOW` | Comma-separated executable names, e.g. `npm,git` (default empty). Names must match `^[A-Za-z0-9._-]+$`. |
| `PI_TURBO_DLP` | Enable `tool_result` DLP masking & spooling hook |
| `PI_TURBO_PROMPT` | Inject concise active-tool speed directives via `before_agent_start` |
| `PI_TURBO_WARM` | Pre-warm single-use standby workers (1 per workspace, max 2 LRU, 30 s TTL) |

---

## Verification

```sh
npm run check   # tsc --noEmit (0 errors)
npm test        # Run the Vitest suites
npm run build   # esbuild bundle -> dist/index.js
```