# Pi Turbo Extension

High-speed batch file tools, a single-use QuickJS WASM `code_exec` sandbox, and Zero-Trust security/DLP hooks for [Pi Coding Agent](https://github.com/earendil-works/pi) (`>=1.8.0`, Node.js `>=22.19.0`).

Works with **any LLM provider** supported by Pi (Anthropic, OpenAI, Google, Ollama, etc.). Registered batch tools are callable both directly and inside Pi's built-in `codemode`.

## Highlights

- **2.23x faster across 50-loop live A/B benchmarks**: Over 50 distinct multi-file tasks across 10 workload categories, Pi Turbo reduced total wall-clock time from **756.7 s -> 339.5 s (-55.1%)**, winning **9 of 10 categories** in the final evaluation round (`L41–L50`).
- **4.9x faster warm script execution**: Pre-warmed single-use QuickJS WASM workers drop warm `code_exec` latency from **19.04 ms -> 3.86 ms** (cold starts ~80–103 ms) with zero cross-run state leakage.
- **Host-accelerated `code_exec` workflows**: Glob-direct `readMany(glob, { json: true })` (auto-chunking up to 2,000 files), callback-based `editMany(glob, (content, path) => next)` atomic transforms, and single-pass host `grep(pat, { stats: true })` with `filesByToken`.
- **Guarded file tools and code execution**: Workspace-jailed `PathGuard` for file tools, a fail-closed `ShellGuard` for `code_exec`, and DLP-gated `0600` spooling with guaranteed valid `<= 8 KiB` JSON output.

---

## Installation & Quick Start

### Recommended: Install & Auto-Update via Pi Package Manager

`sh
# Track latest main branch
pi install git:github.com/bradhjjo/pi-turbo-extension

# Or pin to a specific release tag
pi install git:github.com/bradhjjo/pi-turbo-extension@v0.2.1

# Update installed extensions later
pi update
`

Pi clones the repository into `~/.pi/agent/git/github.com/bradhjjo/pi-turbo-extension`, installs runtime dependencies automatically, and loads `./src/index.ts` directly.

### Local Development / Manual Load

`sh
git clone https://github.com/bradhjjo/pi-turbo-extension.git
cd pi-turbo-extension
npm install
npm run check && npm test && npm run build

# Load directly in Pi (TypeScript entry or bundled JS)
pi -e "$PWD/src/index.ts"
`

> **Packaging note**: `quickjs-wasi` loads its `.wasm` binary at runtime, so keep `node_modules/` alongside the package when loading locally.

---

## Registered Tools

| Tool | Purpose & Limits |
| --- | --- |
| `glob` | Parallel workspace file discovery (up to **500** top-level / **2,000** inside `code_exec`). Starts at the static directory prefix, prefetches child directories on large scans, skips `.git`/`node_modules`, and skips build directories (`dist`, `coverage`, `.next`, `build`, `out`) unless explicitly requested. |
| `grep` | Fast text search across files `<= 1 MiB` (up to **200** top-level / **2,000** inside `code_exec` deterministic `file`/`line` matches). Linear/literal patterns run in-process with zero-split scanning; potentially backtracking regexes are isolated in a `worker_threads` worker with a 1.5 s timeout. |
| `readMany` | Concurrent UTF-8 reader (concurrency **64**). Top-level calls are capped at **8** paths to steer larger batches into single-turn `code_exec`; inside `code_exec`, accepts up to **200** paths per call or a glob string with auto-chunking up to **2,000** files. Blocked paths are reported in `refusedCalls` with `{ tool, reason }` without leaking raw paths. |
| `editMany` | Atomic all-or-nothing batch editor (top-level **8** items / inside `code_exec` up to **50** files). Validates unique matches, CRLF fallback, and duplicate paths in memory first, stages temp files in parallel, verifies file identity and contents before sequential rename, and rolls back automatically on failure. Failed edits return DLP-masked closest-line hints or 1-based multi-match line numbers. |
| `code_exec` | Single-turn workflow engine running inside a single-use **QuickJS WASM** worker (48 MiB heap, 32 KiB code cap, **500** capability calls, 60 s default / 120 s max timeout). |

### `code_exec` Sandbox & Capabilities

Inside `code_exec`, 9 capabilities are exposed both globally and on `tools.*`:

- `read(path, opts?) -> string`
- `readMany(pathsOrGlob, opts?) -> { files: { path, content, data? }[], refusedCalls }` (`{ json: true }` parses JSON on the host V8 engine defensively)
- `write(path, content) -> { path, bytes }`
- `edit(path, oldText, newText) -> { edited: string[] }`
- `editMany(items | globOrPaths, fn?) -> { edited: string[] }` (supports callback `(content, path) => newContent | null`)
- `glob(pattern, opts?) -> string[]`
- `grep(pattern, opts?) -> { file, line, text }[]` (with `{ stats: true }`: single-pass host scan returning `{ counts, fileCounts, filesByToken, totalMatches, matchedFiles }`)
- `bash(cmd, opts?) -> { stdout, stderr, exitCode }`
- `` $`cmd ${arg}` `` with `.text()`, `.json()`, `.nothrow()`, and safe POSIX argument/array escaping

```js
// Single-turn conditional refactor + summary using callback editMany
let sum = 0;
const { edited } = await editMany("configs/*.cfg", (content) => {
  if (!content.includes("region=kr") || !content.includes("active=true")) return null;
  const m = content.match(/score=(\d+)/);
  if (m) sum += Number(m);
  return content.replace("version=1", "version=2");
});
return { count: edited.length, sum };
```

**QuickJS WASM Trade-off**: Node built-ins (`node:fs`, `node:path`, `process`, `Buffer`, `fetch`) are intentionally unavailable inside the VM. Scripts can only interact with the host through the 9 guarded capabilities and workspace-relative ESM imports (`./helper.mjs`), enforcing true Zero-Trust isolation.

---

## Benchmark-Driven Optimization Results

All optimizations were validated across **80 iterative engineering loops** (30 initial micro/A-B loops + 50 continuous live A/B loops with independent 2nd-opinion reviews on Linux, Node.js v26.14.0).

### 1. 50-Loop Live A/B Agent Benchmarks (`v0.2.0`, Stock Pi vs. Pi Turbo)

Measured side-by-side across 50 unique tasks (10 workload categories x 5 rounds, same model `gpt-6.2-sol`):

- **Total wall-clock time (50 loops)**: **756.7 s (OFF) -> 339.5 s (ON)** (**-55.1%, 2.23x speedup**)
- **Overall record**: **36W – 2T – 12L** (final round `L41–L50`: **9W – 1L**)

| Category (5 rounds each) | 50-Loop Avg (OFF) | 50-Loop Avg (ON) | Avg Delta | Final Round (`L41–50`) ON vs OFF | Final Delta |
| --- | ---: | ---: | ---: | --- | ---: |
| `read_sum` (multi-file read & sum) | 24.17 s | **5.35 s** | **-77.9%** | **5.35 s** vs 22.77 s | **-76.5%** |
| `batch_edit` (bulk edit, no `bash`) | 31.76 s | **7.11 s** | **-77.6%** | **7.84 s** vs 29.92 s | **-73.8%** |
| `ml_edit` (multi-line edit, no `bash`) | 25.60 s | **6.75 s** | **-73.6%** | **5.73 s** vs 25.71 s | **-77.7%** |
| `cond_edit` (inspect -> conditional edit) | 21.77 s | **9.64 s** | **-55.7%** | **11.69 s** vs 20.87 s | **-44.0%** |
| `pipe_3stage` (3-stage inspect -> upgrade -> sum) | 17.88 s | **9.05 s** | **-49.4%** | **9.07 s** vs 18.70 s | **-51.5%** |
| `agg_multi` (110–170 file multi-condition agg) | 7.70 s | **6.48 s** | **-15.8%** | **6.39 s** vs 7.10 s | **-10.0%** |
| `grep_nested` (nested log pattern search) | 5.14 s | **5.10 s** | **-0.9%** | **4.31 s** vs 4.38 s | **-1.6%** |
| `json_agg` (40+ file JSON parse & sum) | 5.10 s | 5.22 s | +2.3% | **4.57 s** vs 4.91 s | **-6.9% (flipped)** |
| `dup_detect` (50+ file duplicate token scan) | 5.28 s | 5.72 s | +8.3% | **5.25 s** vs 5.82 s | **-9.8% (flipped)** |
| `xref_orphan` (cross-dir defs vs refs diff) | 6.94 s | 7.49 s | +7.9% | 7.53 s vs 6.17 s | +22.0% |

### 2. Microbenchmark Progression (Before vs. After)

| Benchmark | Initial Baseline | Optimized | Speedup |
| --- | ---: | ---: | ---: |
| `code_exec` warm simple (`return 42`) | 19.04 ms | **3.86 ms** | **4.9x** (-79.7%) |
| `code_exec` warm multi-step chain | 58.83 ms *(96 files)* | **25.15 ms** *(150 files)* | **3.7x+** per file |
| `editMany` atomic batch (24 files) | 11.85 ms | **2.12 ms** | **5.6x** (-82.1%) |
| `glob` nested traversal | 17.25 ms *(300 files)* | **5.93 ms** *(500 files)* | **4.8x** per file |
| `grep` safe regex search | 69.28 ms *(300 files)* | **15.83 ms** *(500 files)* | **7.3x** per file |
| `readMany` parallel read (150 files) | 6.96 ms | **5.99 ms** | **1.16x** (-13.9%) |
| `dlp` clean 1 MiB scan | 2.43 ms | **1.27 ms** | **1.9x** (-47.7%) |
| `formatCodeExecOutput` (4 KiB inline) | 0.05 ms | **0.03 ms** | **1.67x** (-40.0%) |

### 3. Key Engineering Changes That Drove the Gains

1. **Eliminating Recon & Multi-Turn Thrashing**: Tightened top-level `readMany`/`editMany` schemas to `maxItems: 8`, restricted `glob` to filename-only answers, forbade recon `bash(ls/find/grep/cat)` turns, and raised `MAX_CAPABILITY_CALLS` from `50 -> 500` so complex multi-file workflows complete in one `code_exec` call.
2. **Host-Side Acceleration for `code_exec` (`v0.2.0`)**: Added glob-direct `readMany(glob, { json: true })` (V8 host JSON parsing + auto-chunking up to 2,000 files), callback `editMany(glob, fn)` transforms, and single-pass host `grep(pat, { stats: true })` with `filesByToken` — flipping `json_agg` (-6.9%) and `dup_detect` (-9.8%) into wins.
3. **Sub-4 ms Warm QuickJS Workers**: Moved VM bridge/capability setup before the `ready` IPC signal, bypassed `acorn` AST parsing when scripts contain no `import` statements, switched IPC to Bun/Node-compatible JSON channels with cancellation propagation, and kept standby replenishment off the active execution path.
4. **Hardened Atomic Batch I/O & Fast DLP**: Preserved strict lexicographical traversal with gated directory prefetch (`limit > 16`), added CRLF fallback and sequential rollback-safe renames in `editMany`, guarded literal `grep` against multiline `\r`/`\n` mismatches, and applied a `FAST_DLP_HINT` pre-filter.

---

## Security Model & Guards

- **PathGuard (`src/guards.ts`)**: Enforces workspace root containment across direct and symlink-resolved paths. Blocks `.git`, `.env*`, `.ssh`, `.aws`, `.kube`, `.docker`, `credentials`, `.npmrc`, `.pypirc`, `.netrc`, `*.tfstate*`, `*secret*`, `*.pem`, `*.key`, parent traversal (`..`), and Windows ADS (`:`). Allows read-only access to the user's own `pi-turbo-spool/out-*.log` files while blocking writes.
- **ShellGuard (`src/guards.ts`)**: Applies to `code_exec` shell capabilities. Allows read-only text commands, `git status` with common status flags, and `printenv` with explicit names from `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, and `GRADLE_USER_HOME`. Blocks command substitution, multiline scripts, background `&`, and file redirections (`>`, `>>`, `&>`, `<`) while preserving FD duplication (`2>&1`, `1>&2`, `>&2`). Fail-closed on Windows if POSIX Bash is unavailable. Pi handles its own `bash` and `powershell` commands directly.
- **DLP & Spooling (`src/dlp-spool.ts`)**: Masks Google/AWS/GitHub/OpenAI keys, Bearer/JWT tokens, and PEM private keys with deterministic `[REDACTED:<RULE>:<hash8>]` tags **before** writing anything to disk. Outputs exceeding `8 KiB` are spooled to `os.tmpdir()/pi-turbo-spool/` (`0600`, max `1 MiB`, 1-hour expiry) and replaced with guaranteed valid `<= 8 KiB` JSON.

---

## Configuration (Environment Variables)

All feature toggles are enabled by default. Set a feature toggle to `0` to disable it.

| Variable | Effect |
| --- | --- |
| `PI_TURBO_BATCH_TOOLS` | Register `glob`, `grep`, `readMany`, `editMany` |
| `PI_TURBO_CODE_EXEC` | Register `code_exec` QuickJS sandbox |
| `PI_TURBO_GUARD` | Enable the `tool_call` PathGuard hook for file tools |
| `PI_TURBO_SHELL_ALLOW` | Comma-separated executable names to trust in `code_exec`, such as `npm,gradle`. Exempts them from the default option and operand rules for that command. |
| `PI_TURBO_DLP` | Enable `tool_result` DLP masking & spooling hook |
| `PI_TURBO_PROMPT` | Inject concise active-tool speed directives via `before_agent_start` |
| `PI_TURBO_WARM` | Pre-warm single-use standby workers (1 per workspace, max 2 LRU, 30 s TTL) |

---

## Verification

```sh
npm run check   # tsc --noEmit (0 errors)
npm test        # run the Vitest suites
npm run build   # esbuild bundle -> dist/index.js
```
