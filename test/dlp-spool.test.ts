import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatCodeExecOutput, INLINE_BYTES, runDlpRedaction, SPOOL_BYTES, spoolRedactedOutput } from "../src/dlp-spool.js";

let fixture: string;
const key = "AIza" + "aB9".repeat(11) + "aa";
const aws = "AKIA" + "5".repeat(16);
const pem = "-----BEGIN PRIVATE KEY-----\nraw-key-material\n-----END PRIVATE KEY-----";
beforeEach(() => {
  mkdirSync(".tmp", { recursive: true });
  fixture = mkdtempSync(join(process.cwd(), ".tmp", "dlp-"));
  vi.stubEnv("TMPDIR", fixture);
  vi.stubEnv("TEMP", fixture);
  vi.stubEnv("TMP", fixture);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

it("masks tokens and multiline keys with deterministic eight-digit hashes", () => {
  const secrets = [key, aws, pem, "Bearer token_123-zz", "eyJaa.abc.def", "ghp_" + "A".repeat(36), "sk-proj-" + "b".repeat(40)];
  const result = runDlpRedaction(secrets.join("\n"));
  expect(result.match(/\[REDACTED:[A-Z_]+:[0-9a-f]{8}\]/g)).toHaveLength(secrets.length);
  for (const secret of secrets) expect(result).not.toContain(secret);
  expect(runDlpRedaction(result)).toBe(result);
  expect(runDlpRedaction(secrets.join("\n"))).toBe(result);
});

it("writes only masked UTF-8, enforces 0600 and 1 MiB, and prunes expired files", () => {
  const old = spoolRedactedOutput("old");
  const expired = new Date(Date.now() - 3_700_000);
  utimesSync(old, expired, expired);
  const path = spoolRedactedOutput(pem + "\n" + "한글🙂".repeat(250_000));
  const info = statSync(path);
  if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o600);
  expect(info.size).toBeLessThanOrEqual(SPOOL_BYTES);
  expect(info.size).toBeGreaterThan(SPOOL_BYTES - 5);
  const saved = readFileSync(path, "utf8");
  expect(saved).toContain("[REDACTED:PEM_PRIVATE_KEY:");
  expect(saved).not.toContain("raw-key-material");
  expect(saved).not.toContain("\ufffd");
  expect(() => statSync(old)).toThrow();
});

it.each(["한글🙂", "\u0001\u0002", '\\"\\n'])("always emits bounded parseable JSON for %j output", (content) => {
  const large = content.repeat(14_000);
  const json = formatCodeExecOutput({ stdout: key + " OUT " + large, stderr: aws + " ERR " + large, result: { pem, large } });
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(INLINE_BYTES);
  const parsed = JSON.parse(json);
  expect(parsed.truncated).toBe(true);
  const saved = readFileSync(parsed.spoolPath, "utf8");
  expect(saved).toMatch(/^=== stdout ===\n\[REDACTED:GOOGLE_API_KEY:[a-f0-9]+\] OUT /);
  expect(saved).toMatch(/\n=== stderr ===\n\[REDACTED:AWS_ACCESS_KEY:[a-f0-9]+\] ERR /);
  expect(saved).toContain('\n=== result ===\n{\n  "pem": "[REDACTED:');
  expect(saved).not.toContain(key);
  expect(json).not.toContain(key);
});

it("keeps original text lines and wraps oversized UTF-8 lines for paginated reads", () => {
  const first = 'first "quoted" line\nsecond line\n';
  const long = "한글🙂".repeat(8_000);
  const { spoolPath } = JSON.parse(formatCodeExecOutput({ stdout: first + long, stderr: "" }));
  const saved = readFileSync(spoolPath, "utf8");
  expect(saved.startsWith(`=== stdout ===\n${first}`)).toBe(true);
  expect(saved.split("\n\n=== stderr ===")[0].slice(`=== stdout ===\n${first}`.length).replaceAll("\n", "")).toBe(long);
  expect(saved.split("\n").every((line) => Buffer.byteLength(line) <= 16 * 1024)).toBe(true);
});

it("masks short structured output without writing a spool", () => {
  const result = JSON.parse(formatCodeExecOutput({ stdout: "", stderr: "", result: { [key]: pem } }));
  expect(Object.keys(result.result)[0]).toMatch(/^\[REDACTED:GOOGLE_API_KEY:/);
  expect(result.spoolPath).toBeUndefined();
});

it("spools oversized output even when masking shrinks it below the inline limit", () => {
  const keyBlock = "-----BEGIN PRIVATE KEY-----\n" + "x".repeat(9000) + "\n-----END PRIVATE KEY-----";
  const result = JSON.parse(formatCodeExecOutput({ stdout: keyBlock, stderr: "" }));
  expect(result.truncated).toBe(true);
  expect(readFileSync(result.spoolPath, "utf8")).toContain("[REDACTED:PEM_PRIVATE_KEY:");
});
