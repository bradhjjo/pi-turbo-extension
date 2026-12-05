import { createReadTool, type BeforeAgentStartEvent, type ExtensionAPI, type ToolCallEvent, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import piTurboExtension from "../src/index.js";
import { disposeWarmWorkers, prewarmWorker } from "../src/code-exec.js";

let root: string;
type Hook = (event: unknown, context: { cwd: string }) => unknown;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

function harness(active = ["glob", "grep", "readMany", "editMany", "code_exec", "codemode"]) {
  const tools = new Map<string, RegisteredTool>();
  const hooks = new Map<string, Hook>();
  const api = {
    getActiveTools: () => active,
    registerTool: (tool: RegisteredTool) => { tools.set(tool.name, tool); },
    on: (event: string, hook: Hook) => { hooks.set(event, hook); return () => hooks.delete(event); },
  } as unknown as ExtensionAPI;
  piTurboExtension(api);
  return {
    tools, hooks,
    event: (name: string, event?: unknown) => hooks.get(name)!(event, { cwd: root }),
  };
}

beforeEach(async () => {
  await mkdir(".tmp", { recursive: true });
  root = await mkdtemp(join(process.cwd(), ".tmp", "extension-"));
  vi.stubEnv("TMPDIR", root);
  vi.stubEnv("TEMP", root);
  vi.stubEnv("TMP", root);
  vi.stubEnv("PI_TURBO_SHELL_ALLOW", "");
  for (const toggle of ["BATCH_TOOLS", "CODE_EXEC", "GUARD", "DLP", "PROMPT", "WARM"]) vi.stubEnv("PI_TURBO_" + toggle, "1");
});
afterEach(async () => {
  disposeWarmWorkers();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function prompt() {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt: "test",
    systemPrompt: "",
    systemPromptOptions: { sections: {} as Record<string, string> },
  } satisfies Omit<Extract<BeforeAgentStartEvent, { messageType: "user" }>, "systemPromptOptions"> & { systemPromptOptions: { sections: Record<string, string> } };
}

it("registers five tools and four hooks with Pi-compatible structured results", async () => {
  const extension = harness();
  expect([...extension.tools.keys()]).toEqual(["glob", "grep", "readMany", "editMany", "code_exec"]);
  expect([...extension.hooks.keys()]).toEqual(["before_agent_start", "tool_call", "tool_result", "session_shutdown"]);
  await writeFile(join(root, "a.txt"), "alpha");
  const tool = extension.tools.get("glob")!;
  const ctx = { cwd: root } as Parameters<typeof tool.execute>[4];
  const result = await tool.execute("parent/1", { pattern: "*.txt" }, undefined, undefined, ctx);
  expect(result.structuredContent).toEqual(["a.txt"]);
  expect(tool.outputSchema).toBeDefined();
});

it("registers a grep replacement with flags and includes files listed in .gitignore", async () => {
  const tool = harness().tools.get("grep")!;
  expect(tool.parameters).toHaveProperty("properties.flags");
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, "ignored.txt"), "TARGET\n");
  const ctx = { cwd: root } as Parameters<typeof tool.execute>[4];
  const result = await tool.execute("grep/1", { pattern: "target", flags: "i" }, undefined, undefined, ctx);
  expect(result.structuredContent).toEqual([{ file: "ignored.txt", line: 1, text: "TARGET" }]);
});

it("documents the QuickJS sandbox restrictions in the registered code_exec tool", () => {
  const description = harness().tools.get("code_exec")?.description;
  expect(description).toContain(
    "QuickJS WASM sandbox: Node built-ins (node:fs, node:path, process, Buffer, fetch) are unavailable; " +
    "use only the 9 provided capabilities and workspace-relative ESM imports.",
  );
});

it("documents all nine code_exec capability signatures and return shapes", () => {
  const description = harness().tools.get("code_exec")?.description;
  for (const signature of [
    "read(path, opts?) -> string",
    "readMany(paths, opts?) -> { files: { path, content }[], refusedCalls: { tool, reason }[] }",
    "write(path, content) -> { path, bytes }",
    "edit(path, oldText, newText) -> { edited: string[] }",
    "editMany(items: { path, oldText, newText }[]) -> { edited: string[] }",
    "glob(pattern, opts?) -> string[]",
    "grep(pattern, opts?) -> { file, line, text }[]",
    "bash(cmd, opts?) -> { stdout, stderr, exitCode }",
    "$`cmd ${arg}` returns a shell call with .text(), .json(), and .nothrow()",
    "const { files } = await readMany(paths)",
  ]) {
    expect(description).toContain(signature);
  }
});

it("guides tool choice and object destructuring in four lines", () => {
  vi.stubEnv("PI_TURBO_WARM", "0");
  const event = prompt();
  harness().event("before_agent_start", event);
  const lines = event.systemPromptOptions.sections.pi_turbo_speed.split("\n");
  expect(lines).toHaveLength(4);
  expect(lines[0]).toContain("grep for a single pattern search");
  expect(lines[1]).toMatch(/readMany to read multiple files.*object with \{ files, refusedCalls \}/);
  expect(lines[2]).toContain("editMany to edit multiple files");
  expect(lines[3]).toMatch(/code_exec to chain two or more dependent steps or aggregate.*const \{ files \} = await readMany/);
});

it("adds at most four lines using only active tools", () => {
  const extension = harness(["glob", "readMany", "codemode"]);
  const event = prompt();
  extension.event("before_agent_start", event);
  const section = event.systemPromptOptions.sections.pi_turbo_speed;
  expect(section.split("\n").length).toBeLessThanOrEqual(4);
  expect(section).toMatch(/glob.*readMany.*codemode/s);
  expect(section).not.toMatch(/grep|code_exec|editMany/);
});

it("guards direct and nested file tool calls with the same policy", () => {
  const extension = harness();
  const read: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "read", input: { path: ".env" } };
  expect(extension.event("tool_call", read)).toMatchObject({ block: true });
  expect(extension.event("tool_call", { ...read, toolCallId: "2/1", parentToolCallId: "2" })).toMatchObject({ block: true });
  expect(extension.event("tool_call", { ...read, input: { path: "allowed.txt" } })).toBeUndefined();
  for (const path of ["@.env", "~/elsewhere", "@/outside"]) {
    expect(extension.event("tool_call", { ...read, input: { path } })).toMatchObject({ block: true });
  }
});

it.each([
  ["bash", "git status --short --branch; command -v java; command -v gradle"],
  ["bash", "./gradlew :app:compileDebugKotlin -q"],
  ["bash", "./gradlew :app:testDebugUnitTest -q"],
  ["bash", "git add -- app/src/main/java/com/jeffarese/rexmobile/ui/ChatView.kt"],
  ["bash", "printf '%s\\n' \"$(pwd)\" > result.txt\ncat result.txt"],
  ["powershell", "Get-Command java; Get-Command gradle"],
])("passes %s commands through to Pi unchanged: %s", (toolName, command) => {
  const extension = harness();
  const call = { type: "tool_call", toolName, toolCallId: "1", input: { command } };
  expect(extension.event("tool_call", call)).toBeUndefined();
  expect(call.input.command).toBe(command);
});

it("redacts and spools oversized text and structured output for nested callers", async () => {
  const extension = harness();
  const key = "AKIA" + "0".repeat(16);
  const event: ToolResultEvent = {
    type: "tool_result", toolCallId: "p/1", parentToolCallId: "p", toolName: "example", input: {},
    content: [{ type: "text", text: key + "한글".repeat(3000) }],
    details: { key }, structuredContent: { key }, isError: false,
  };
  const result = await extension.event("tool_result", event) as {
    content: { text: string }[]; structuredContent: { spoolPath: string };
  };
  expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(8192);
  expect(JSON.parse(result.content[0].text)).toMatchObject({ truncated: true });
  const saved = await readFile(result.structuredContent.spoolPath, "utf8");
  expect(saved).toContain("[REDACTED:AWS_ACCESS_KEY:");
  expect(saved).not.toContain(key);
});

it("provides DLP-masked hints for a failed native edit", async () => {
  const extension = harness();
  const key = "AKIA" + "3".repeat(16);
  await writeFile(join(root, "a.txt"), "key = " + key);
  const event: ToolResultEvent = {
    type: "tool_result", toolCallId: "1", toolName: "edit",
    input: { path: "a.txt", edits: [{ oldText: "key = wrong", newText: "" }] },
    content: [{ type: "text", text: "Edit failed" }], details: undefined, isError: true,
  };
  expect(JSON.stringify(await extension.event("tool_result", event))).toContain("Closest line(s)");
  expect(JSON.stringify(await extension.event("tool_result", event))).not.toContain(key);
});

it("honors all environment toggles", async () => {
  for (const toggle of ["BATCH_TOOLS", "CODE_EXEC", "GUARD", "DLP", "PROMPT", "WARM"]) vi.stubEnv("PI_TURBO_" + toggle, "0");
  const extension = harness();
  expect(extension.tools.size).toBe(0);
  const event = prompt();
  extension.event("before_agent_start", event);
  expect(event.systemPromptOptions.sections).toEqual({});
  expect(extension.event("tool_call", { toolName: "read", input: { path: ".env" } })).toBeUndefined();
  expect(await extension.event("tool_result", {
    toolName: "example", content: [{ type: "text", text: "Bearer raw_token" }],
  })).toBeUndefined();
  await expect(prewarmWorker(root)).resolves.toBeUndefined();
});

it("prewarms an active code tool and disposes it on session shutdown", async () => {
  const extension = harness();
  extension.event("before_agent_start", prompt());
  const initial = prewarmWorker(root);
  await initial;
  extension.event("session_shutdown");
  const replacement = prewarmWorker(root);
  expect(replacement).not.toBe(initial);
  await replacement;
});

it("returns native spool read pages without re-spooling and still masks secrets", async () => {
  const { spoolSections } = await import("../src/dlp-spool.js");
  const spoolPath = spoolSections({ text: "한글🙂".repeat(10_000) });
  const ws = join(root, "sub-workspace");
  await mkdir(ws);
  const extension = harness();
  const input = { path: spoolPath };
  expect(extension.hooks.get("tool_call")!({ toolName: "read", input }, { cwd: ws })).toBeUndefined();
  const page = await createReadTool(ws).execute("native/1", input);
  const first = page.content[0];
  if (first.type !== "text") throw new Error("Expected text spool page");
  expect(first.text).toContain("=== text ===\n한글🙂");
  expect(Buffer.byteLength(first.text)).toBeGreaterThan(8192);
  const key = "AKIA" + "6".repeat(16);
  const event: ToolResultEvent = {
    type: "tool_result", toolCallId: "1", toolName: "read", input, isError: false,
    content: [{ type: "text", text: `${key}\n${first.text}` }], details: page.details,
  };
  const result = await extension.hooks.get("tool_result")!(event, { cwd: ws }) as { content: { text: string }[] };
  expect(result.content[0].text).toMatch(/^\[REDACTED:AWS_ACCESS_KEY:[a-f0-9]{8}\]/);
  expect(result.content[0].text.endsWith(first.text)).toBe(true);
});

it("allows read-only access to own spool files while blocking writes to spool", async () => {
  const { spoolRedactedOutput } = await import("../src/dlp-spool.js");
  const spoolPath = spoolRedactedOutput("hello spool ".repeat(1000));
  const ws = join(root, "sub-workspace");
  await mkdir(ws, { recursive: true });
  const extension = harness();
  const toolCall = extension.hooks.get("tool_call")!;
  expect(toolCall({ toolName: "read", input: { path: spoolPath } }, { cwd: ws })).toBeUndefined();
  expect(toolCall({ toolName: "write", input: { path: spoolPath, content: "x" } }, { cwd: ws })).toMatchObject({ block: true });
});
