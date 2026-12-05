import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { createBatchTools, editDiagnostic } from "./batch-tools.js";
import { disposeWarmWorkers, prewarmWorker } from "./code-exec.js";
import { FAST_DLP_HINT, INLINE_BYTES, redactJson, runDlpRedaction, getSpoolDir, spoolSections, utf8Prefix, type Json } from "./dlp-spool.js";
import { findPosixBash, guardPath, guardShell, GuardError, isAllowedSpoolRead } from "./guards.js";

function guardedPiPath(cwd: string, path: unknown, read: boolean): string {
  if (typeof path !== "string") throw new GuardError("A workspace path is required");
  let normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (normalized === "~") normalized = homedir();
  else if (/^~[\\/]/.test(normalized)) {
    if (normalized.split(/[\\/]/).includes("..")) throw new GuardError("Parent traversal is blocked");
    normalized = join(homedir(), normalized.slice(2));
  }
  if (process.platform === "win32") {
    normalized = normalized.replace(/^\/([a-z])(?:\/|$)/i, "$1:/");
  }
  if (read && isAllowedSpoolRead(normalized, getSpoolDir())) return normalized;
  const guarded = guardPath(cwd, normalized);
  if (read) {
    const nfd = guarded.normalize("NFD");
    const curly = guarded.replace(/'/g, "’");
    for (const variant of [nfd, curly, curly.normalize("NFD"), guarded.replace(/ (AM|PM)\./gi, "\u202f$1.")]) {
      if (variant !== guarded) guardPath(cwd, variant);
    }
  }
  return guarded;
}

function enforceToolCall(event: ToolCallEvent, cwd: string): void {
  const { toolName } = event;
  const input = event.input as Record<string, unknown>;
  if (toolName === "powershell") throw new GuardError("A guarded POSIX shell is required");
  if (toolName === "bash") {
    if (process.platform === "win32") findPosixBash();
    input.command = guardShell(input.command as string, cwd);
  }
  if (["read", "write", "edit", "find", "grep", "ls", "glob"].includes(toolName) && input.path !== undefined) {
    input.path = guardedPiPath(cwd, input.path, toolName === "read");
  }
  // readMany checks each path itself so safe members of a mixed batch still run.
  if (toolName === "editMany" && Array.isArray(input.items)) {
    for (const item of input.items) guardPath(cwd, item?.path);
  }
}

function jsonValue(value: unknown): Json | undefined {
  if (value === undefined) return;
  try {
    const raw = JSON.stringify(value);
    return raw === undefined ? undefined : JSON.parse(raw) as Json;
  } catch { return; }
}

export function registerHooks(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (process.env.PI_TURBO_CODE_EXEC !== "0" && pi.getActiveTools().includes("code_exec")) {
      void prewarmWorker(ctx.cwd).catch(() => {});
    }
    if (process.env.PI_TURBO_PROMPT === "0") return;
    const active = new Set(pi.getActiveTools());
    const lines: string[] = [];
    const hasExec = active.has("code_exec");
    const search = [
      active.has("grep") ? (hasExec ? "Use grep for a single pattern search (for match counts/freq, use code_exec grep(re, { stats: true }))." : "Use grep for a single pattern search.") : "",
      active.has("glob") ? (hasExec ? "Use glob ONLY when listing filenames is the final answer (never before read/agg/edit)." : "Use glob to find files by name.") : "",
    ].filter(Boolean).join(" ");
    if (search) lines.push(search);
    if (active.has("readMany")) lines.push("Use readMany to read multiple files (returns object with { files, refusedCalls }).");
    if (active.has("editMany")) lines.push(hasExec ? "Use editMany to edit multiple files only when <=8 exact edits are known; for >8, multiline, or conditional edits+verify, finish in ONE code_exec via editMany(glob, (c,p)=>next) with NO follow-up verify turn." : "Use editMany to edit multiple files.");
    if (hasExec) {
      lines.push("Never call recon/verify bash(ls/find/grep/cat) or pre-glob/read; use ONE code_exec to chain two or more dependent steps or aggregate (const { files } = await readMany(pathsOrGlob)).");
    } else if (active.has("codemode")) {
      lines.push("Use codemode to chain two or more dependent steps or aggregate.");
    }
    if (lines.length) event.systemPromptOptions.sections.pi_turbo_speed = lines.join("\n");
  });

  pi.on("tool_call", (event, ctx) => {
    if (process.env.PI_TURBO_GUARD === "0") return;
    try { enforceToolCall(event, ctx.cwd); } catch (error) {
      return { block: true, reason: error instanceof GuardError ? error.message : "Workspace guard refused the operation" };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "code_exec") return undefined;
    const dlp = process.env.PI_TURBO_DLP !== "0";
    let { content, details, structuredContent } = event;
    if (event.isError && event.toolName === "edit" && typeof event.input.path === "string") {
      try {
        const original = await createBatchTools(ctx.cwd).read(event.input.path);
        const edits = Array.isArray(event.input.edits) ? event.input.edits : [event.input];
        const hint = edits.filter((entry) => typeof entry?.oldText === "string")
          .map((entry) => editDiagnostic(original, entry.oldText)).find(Boolean);
        if (hint) content = [...content, { type: "text", text: hint }];
      } catch { /* the original edit error already describes the inaccessible file */ }
    }
    if (!dlp) return content !== event.content ? { content, structuredContent } : undefined;
    let changed = content !== event.content;
    const textBlocks: string[] = [];
    let rawTextBytes = 0;
    content = content.map((item) => {
      if (item.type !== "text") return item;
      rawTextBytes += Buffer.byteLength(item.text) + 1;
      const text = runDlpRedaction(item.text);
      textBlocks.push(text);
      if (text !== item.text) changed = true;
      return { ...item, text };
    });
    if (rawTextBytes > 0) rawTextBytes -= 1;
    const rawDetails = jsonValue(details);
    const rawDetailsStr = rawDetails === undefined ? "" : JSON.stringify(rawDetails);
    const cleanDetails = rawDetails === undefined ? undefined : (FAST_DLP_HINT.test(rawDetailsStr) ? redactJson(rawDetails) : rawDetails);
    const cleanDetailsStr = cleanDetails === undefined ? "" : JSON.stringify(cleanDetails);
    if (cleanDetailsStr !== rawDetailsStr) {
      changed = true;
      details = cleanDetails;
    }
    const rawStructured = structuredContent === undefined ? undefined : (jsonValue(structuredContent) ?? null);
    const rawStructuredStr = rawStructured === undefined ? "" : JSON.stringify(rawStructured);
    let cleanStructuredStr = rawStructuredStr;
    if (structuredContent !== undefined) {
      const cleaned = FAST_DLP_HINT.test(rawStructuredStr) ? redactJson(rawStructured as Json) : (rawStructured as Json);
      cleanStructuredStr = JSON.stringify(cleaned);
      if (cleanStructuredStr !== rawStructuredStr) {
        changed = true;
        structuredContent = cleaned;
      }
    }
    if (event.toolName === "read" && typeof event.input.path === "string"
      && isAllowedSpoolRead(event.input.path, getSpoolDir())) {
      return changed ? { content, details, structuredContent } : undefined;
    }
    const text = textBlocks.join("\n");
    const largest = Math.max(
      Buffer.byteLength(text), rawTextBytes,
      Buffer.byteLength(rawStructuredStr), Buffer.byteLength(cleanStructuredStr),
      Buffer.byteLength(rawDetailsStr), Buffer.byteLength(cleanDetailsStr),
    );
    if (largest > INLINE_BYTES) {
      let spoolPath: string | undefined;
      try {
        spoolPath = spoolSections({ text, details: cleanDetails, structuredContent });
      } catch { /* return a bounded redacted preview even when spooling fails */ }
      const summary = { truncated: true, ...(spoolPath ? { spoolPath } : {}), preview: utf8Prefix(text, 1000) };
      return {
        content: [...content.filter((item) => item.type !== "text"), { type: "text", text: JSON.stringify(summary) }],
        structuredContent: summary, details: summary,
      };
    }
    return changed ? { content, details, structuredContent } : undefined;
  });

  pi.on("session_shutdown", () => { disposeWarmWorkers(); });
}
