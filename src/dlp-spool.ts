import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const INLINE_BYTES = 8192;
export const SPOOL_BYTES = 1024 * 1024;
export function getSpoolDir(): string { return join(tmpdir(), "pi-turbo-spool"); }
const SPOOL_TTL = 60 * 60 * 1000;
const rules: [string, RegExp][] = [
  ["PEM_PRIVATE_KEY", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g],
  ["BEARER", /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi],
  ["JWT", /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g],
  ["GOOGLE_API_KEY", /\bAIza[\w-]{35}(?![\w-])/g],
  ["AWS_ACCESS_KEY", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["GITHUB_TOKEN", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ["OPENAI_TOKEN", /\bsk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}/g],
];

export const FAST_DLP_HINT = /-----BEGIN |Bearer[ 	]|eyJ|AIza|AKIA|ASIA|gh[pousr]_|github_pat_|sk-/i;
const fastHint = FAST_DLP_HINT;
export function runDlpRedaction(text: string): string {
  if (!text || !fastHint.test(text)) return text;
  return rules.reduce((value, [name, pattern]) => value.replace(pattern, (secret) => {
    const hash = createHash("sha256").update(secret).digest("hex").slice(0, 8);
    return `[REDACTED:${name}:${hash}]`;
  }), text);
}

export function utf8Prefix(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  while (bytes > 0 && (buffer[bytes] & 0xc0) === 0x80) bytes--;
  return buffer.subarray(0, bytes).toString();
}

// Native read is capped at 50 KiB per response and needs at least one
// complete line to offer an offset for the next page. Wrap only long lines.
function spoolText(text: string): string {
  const lineBytes = 16 * 1024;
  const bytes = Buffer.from(utf8Prefix(runDlpRedaction(text), SPOOL_BYTES));
  const chunks: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + lineBytes, bytes.length);
    const newline = bytes.subarray(start, end).indexOf(0x0a);
    if (newline !== -1) {
      const next = start + newline + 1;
      chunks.push(bytes.toString("utf8", start, next));
      start = next;
    } else {
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      chunks.push(bytes.toString("utf8", start, end));
      if (end < bytes.length && bytes[end] !== 0x0a) chunks.push("\n");
      start = end;
    }
  }
  return utf8Prefix(chunks.join(""), SPOOL_BYTES);
}

export function spoolSections(sections: Record<string, unknown>): string {
  return spoolRedactedOutput(Object.entries(sections).filter(([, value]) => value !== undefined)
    .map(([name, value]) => `=== ${name} ===\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`)
    .join("\n\n"));
}

export function spoolRedactedOutput(text: string): string {
  const directory = getSpoolDir();
  try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(directory);
  if (!info.isDirectory() || process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) {
    throw new Error("Unsafe spool directory");
  }
  const now = Date.now();
  try {
    for (const name of readdirSync(directory)) {
      if (!/^out-\d+-[a-f0-9]+\.log$/.test(name)) continue;
      const path = join(directory, name);
      try {
        const entry = lstatSync(path);
        if (entry.isFile() && now - entry.mtimeMs >= SPOOL_TTL) unlinkSync(path);
      } catch { /* another process may have cleaned the file */ }
    }
  } catch { /* expiry is best-effort */ }
  const path = join(directory, `out-${now}-${randomBytes(12).toString("hex")}.log`);
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, spoolText(text));
  } finally {
    closeSync(fd);
  }
  return path;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface CodeExecOutput {
  stdout: string;
  stderr: string;
  result?: Json;
  error?: string;
  worker?: "warm" | "cold";
}

export function redactJson(value: Json): Json {
  if (typeof value === "string") return runDlpRedaction(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [runDlpRedaction(key), redactJson(item)]));
  }
  return value;
}

export function formatCodeExecOutput(output: CodeExecOutput): string {
  const redacted = {
    stdout: runDlpRedaction(output.stdout),
    stderr: runDlpRedaction(output.stderr),
    result: redactJson(output.result ?? null),
    error: output.error && runDlpRedaction(output.error),
    worker: output.worker,
  };
  const full = JSON.stringify(redacted);
  if (Buffer.byteLength(full) <= INLINE_BYTES && Buffer.byteLength(JSON.stringify(output)) <= INLINE_BYTES) return full;
  let spoolPath: string | undefined;
  try { spoolPath = spoolSections(redacted); } catch { /* a redacted preview is still safe */ }
  for (const bytes of [2000, 1000, 500, 125, 0]) {
    const preview = JSON.stringify({
      truncated: true, spoolPath, worker: redacted.worker,
      stdout: utf8Prefix(redacted.stdout, bytes), stderr: utf8Prefix(redacted.stderr, bytes),
      resultPreview: utf8Prefix(JSON.stringify(redacted.result), bytes),
      error: redacted.error && utf8Prefix(redacted.error, bytes),
    });
    if (Buffer.byteLength(preview) <= INLINE_BYTES) return preview;
  }
  return '{"truncated":true}';
}
