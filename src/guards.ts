import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export class GuardError extends Error {}

const sensitive = /^(?:\.git|\.git-credentials|\.env.*|\.ssh|\.aws|\.kube|\.docker|credentials|\.npmrc|\.pypirc|\.netrc|\.pgpass|id_rsa|id_ecdsa|id_ed25519)$|^secrets?(?:\.|$)|\.tfstate|\.(?:pem|key)$/i;

function parts(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean);
}

export function assertSafeSegment(part: string): void {
  if (part === "..") throw new GuardError("Parent traversal is blocked");
  if (sensitive.test(part)) throw new GuardError("Sensitive path is blocked");
  if (part.includes(":") || part.includes("\0")) throw new GuardError("Invalid path or alternate data stream");
  if (process.platform === "win32" &&
    (/[ .]$/.test(part) && part !== "." || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new GuardError("Windows device names and ambiguous paths are blocked");
  }
}

function checkParts(path: string): void {
  if (path.includes(":") || path.includes("\0")) throw new GuardError("Invalid path or alternate data stream");
  for (const part of parts(path)) assertSafeSegment(part);
}

function relativeInside(root: string, path: string): string {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new GuardError("Path leaves the workspace");
  }
  return rel;
}

const rootCache = new Map<string, { value: string; expires: number }>();
const safeDirCache = new Map<string, number>();
function getCanonicalRoot(root: string): string {
  const now = Date.now();
  const hit = rootCache.get(root);
  if (hit && hit.expires > now) return hit.value;
  const value = realpathSync(root);
  if (rootCache.size >= 32) rootCache.clear();
  rootCache.set(root, { value, expires: now + 5000 });
  return value;
}

export function guardPath(workspaceRoot: string, input: string): string {
  if (typeof input !== "string" || !input) throw new GuardError("A workspace path is required");
  const windows = process.platform === "win32";
  if (!windows && (/^[A-Za-z]:/.test(input) || input.startsWith("\\"))) {
    throw new GuardError("Path leaves the workspace");
  }
  checkParts(windows ? input.replace(/^[A-Za-z]:[\\/]/, "") : input);
  const root = resolve(workspaceRoot);
  const canonicalRoot = getCanonicalRoot(root);
  const target = isAbsolute(input) ? resolve(input) : resolve(root, input);
  let rel: string;
  try {
    rel = relativeInside(root, target);
  } catch (error) {
    if (root === canonicalRoot) throw error;
    rel = relativeInside(canonicalRoot, target);
  }
  let current = canonicalRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    const now = Date.now();
    const dirExpiry = safeDirCache.get(current);
    if (dirExpiry && dirExpiry > now) continue;
    let st;
    try {
      st = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (safeDirCache.size >= 256) safeDirCache.clear();
      safeDirCache.set(current, now + 2000);
    } else if (st.isSymbolicLink()) {
      try {
        current = realpathSync(current);
      } catch {
        throw new GuardError("Unresolvable symbolic link");
      }
      checkParts(relativeInside(canonicalRoot, current));
    }
  }
  return current;
}

type Token = { value: string; end: number; operator?: boolean };

function shellTokens(command: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  let quote = "";
  let active = false;
  let quoted = false;
  const flush = (end: number) => {
    if (active) tokens.push({ value: word, end });
    word = "";
    active = false;
    quoted = false;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "\0" || !quote && (char === "\n" || char === "\r")) throw new GuardError("Multiline shell commands are blocked");
    if (char === quote) {
      quote = "";
      continue;
    }
    if (char === "'" && !quote || char === '"' && !quote) {
      quote = char;
      active = true;
      quoted = true;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      const next = command[++index];
      if (!next || /[\x00\r\n]/.test(next)) throw new GuardError("Invalid shell escape");
      word += quote === '"' && !'\\"$`'.includes(next) ? "\\" + next : next;
      active = true;
      quoted = true;
      continue;
    }
    if (quote !== "'" && (char === "$" || char === "`")) throw new GuardError("Shell expansion is blocked");
    if (quote) {
      word += char;
    } else if (char === " " || char === "\t") {
      flush(index);
    } else {
      const remaining = command.slice(index);
      const operator = /^(?:&&|\|\||&>>?|>>|>&[12](?!\d)|[|;&<>])/.exec(remaining)?.[0];
      if (operator) {
        if (/^>&/.test(operator) && /^[12]$/.test(word) && !quoted) word = "";
        if (!word && active && !quoted) active = false;
        flush(index);
        tokens.push({ value: operator, operator: true, end: index + operator.length });
        index += operator.length - 1;
      } else {
        if (/[*?\[\]{}()~#!]/.test(char)) throw new GuardError("Shell expansion or control syntax is blocked");
        active = true;
        word += char;
      }
    }
  }
  if (quote) throw new GuardError("Unclosed shell quote");
  flush(command.length);
  return tokens;
}

const shellCommands = new Map<string, RegExp>([
  ["echo", /^-[neE]+$/], ["printf", /^--$/], ["true", /^--$/], ["false", /^--$/],
  ["pwd", /^-[LP]+$/], ["cat", /^-[AbEnstTv]+$/], ["ls", /^-[1aAdFhilmnqrstSU]+$/],
  ["head", /^-(?:\d+|[nc])$/], ["tail", /^-(?:\d+|[nc])$/],
  ["wc", /^-[clLmw]+$/], ["sort", /^-[bdfginrRu]+$/], ["uniq", /^-[cdu]+$/],
  ["cut", /^-[bcdfnsz]$/], ["tr", /^-[cdst]+$/], ["grep", /^-[EFGcinovwx]+$/],
]);

export const buildEnvironmentNames = new Set(["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "GRADLE_USER_HOME"]);
const gitStatusOption = /^(?:-[sb]+|-u(?:no|normal|all)?|--(?:short|branch|long|show-stash|(?:no-)?ahead-behind|porcelain(?:=v[12])?|untracked-files(?:=(?:no|normal|all))?))$/;

export function guardShell(command: string, workspaceRoot = "."): string {
  if (typeof command !== "string" || !command.trim()) throw new GuardError("A shell command is required");
  const tokens = shellTokens(command);
  const extraCommands = new Set((process.env.PI_TURBO_SHELL_ALLOW ?? "").split(",")
    .map((name) => name.trim()).filter((name) => /^[A-Za-z0-9._-]+$/.test(name)));
  let executable = "";
  let operand = 0;
  let optionValue = false;
  let options = true;
  let gitEnd = 0;
  const gitCommands: number[] = [];
  const finishCommand = () => {
    if (!executable || optionValue) throw new GuardError("Incomplete shell command");
    if (extraCommands.has(executable)) return;
    if (executable === "git" && operand === 0) throw new GuardError("Use git status to inspect the working tree");
    if (executable === "printenv" && operand === 0) throw new GuardError("Specify a build environment variable for printenv");
  };
  for (const token of tokens) {
    const { value, operator } = token;
    if (operator) {
      if (!executable || optionValue || value === "&") throw new GuardError("Unsafe shell control operator");
      if (/^(?:&&|\|\||\||;)$/.test(value)) {
        finishCommand();
        executable = "";
        operand = 0;
        options = true;
      } else if (!value.startsWith(">&")) {
        throw new GuardError("Shell file redirection is blocked; use write or edit tools");
      }
      continue;
    }
    if (!executable) {
      if (value !== "git" && value !== "printenv" && !shellCommands.has(value) && !extraCommands.has(value)) {
        throw new GuardError("Shell command is blocked");
      }
      executable = value;
      if (value === "git") gitEnd = token.end;
      continue;
    }
    if (extraCommands.has(executable)) {
      if (!value.startsWith("-") && (value.startsWith(".") || /[\\/]/.test(value))) guardPath(workspaceRoot, value);
      continue;
    }
    if (executable === "git") {
      if (operand === 0) {
        if (value !== "status") throw new GuardError("Only git status is allowed by default");
        gitCommands.push(gitEnd);
      } else if (!gitStatusOption.test(value)) {
        throw new GuardError("Git status argument is blocked");
      }
      operand++;
      continue;
    }
    if (executable === "printenv") {
      if (!buildEnvironmentNames.has(value)) throw new GuardError("Only Android, Java and Gradle path variables are allowed for printenv by default");
      operand++;
      continue;
    }
    if (optionValue) {
      if (/^(?:head|tail)$/.test(executable) && !/^\d+$/.test(value)) throw new GuardError("Unsafe shell option value");
      optionValue = false;
      continue;
    }
    if (options && value === "--") {
      options = false;
    } else if (options && value.startsWith("-") && value !== "-") {
      if (!shellCommands.get(executable)?.test(value)) throw new GuardError("Shell option is blocked");
      optionValue = /^(?:head|tail)$/.test(executable) && /^-[nc]$/.test(value)
        || executable === "cut" && /^-[bcdf]$/.test(value);
    } else {
      const data = /^(?:echo|printf|tr|true|false|pwd)$/.test(executable)
        || executable === "grep" && operand === 0;
      if (executable === "printf" && operand === 0 && /%[^%]*n/.test(value)) {
        throw new GuardError("Shell variable assignment is blocked");
      }
      if (!data && value !== "-") guardPath(workspaceRoot, value);
      operand++;
    }
  }
  finishCommand();
  // Avoid optional index writes and execution of a configured pager or filesystem monitor.
  for (const end of gitCommands.reverse()) {
    command = command.slice(0, end) + " --no-pager --no-optional-locks -c core.fsmonitor=false" + command.slice(end);
  }
  return command;
}

export function findPosixBash(): string {
  const directories = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const windows = process.platform === "win32";
  const candidates = windows
    ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)
      .map((base) => join(base!, "Git", "bin", "bash.exe"))
      .concat(directories.filter(isAbsolute).map((dir) => join(dir, "bash.exe")))
      .filter((path) => !/[\\/]windows[\\/]system32[\\/]/i.test(path))
    : ["/bin/bash", "/usr/bin/bash", ...directories.filter(isAbsolute).map((dir) => join(dir, "bash"))];
  const bash = candidates.find((path) => {
    try { return lstatSync(realpathSync(path)).isFile(); } catch { return false; }
  });
  if (!bash) throw new GuardError("POSIX bash is unavailable");
  return bash;
}

export function isAllowedSpoolRead(targetPath: string, spoolDir: string): boolean {
  try {
    const canonicalDir = realpathSync(spoolDir);
    const resolved = resolve(targetPath);
    const rel = relative(canonicalDir, resolved);
    if (!rel || rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) return false;
    if (!/^out-[a-z0-9-]+\.log$/i.test(rel)) return false;
    const st = lstatSync(resolved);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}
