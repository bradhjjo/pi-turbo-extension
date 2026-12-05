import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardPath, guardShell } from "../src/guards.js";

let fixture: string;
let root: string;
beforeEach(() => {
  mkdirSync(".tmp", { recursive: true });
  fixture = mkdtempSync(join(process.cwd(), ".tmp", "guards-"));
  root = join(fixture, "workspace");
  mkdirSync(root);
  vi.stubEnv("PI_TURBO_SHELL_ALLOW", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

describe("PathGuard", () => {
  it("allows workspace files and new descendants", () => {
    expect(guardPath(root, "src/new.ts")).toBe(join(root, "src/new.ts"));
    expect(guardPath(root, join(root, "file.txt"))).toBe(join(root, "file.txt"));
  });
  it.each([".git/config", ".git/hooks/pre-commit", ".env.local", ".ssh/config", "a/.aws/config", ".kube/config", ".docker/config", ".npmrc",
    ".pypirc", ".netrc", "credentials/a", "a.tfstate.backup", "client.pem", "client.key",
    "../file", "src/../file", "src\\..\\file", "src/config:stream", "C:\\file"])("blocks %s", (path) => {
    expect(() => guardPath(root, path)).toThrow();
  });
  it("blocks exact secret segments and private SSH keys but allows ordinary names and public keys", () => {
    for (const path of ["src/secret/file", "secrets", "src/Secrets.json", "secret.txt", "id_rsa", "id_ecdsa", "id_ed25519", ".git-credentials", ".pgpass"]) {
      expect(() => guardPath(root, path), path).toThrow("Sensitive");
    }
    for (const path of ["secrets-manager.ts", "my-secret.txt", "id_rsa.pub", "id_ecdsa.pub", "id_ed25519.pub"]) {
      expect(guardPath(root, path)).toBe(join(root, path));
    }
  });
  it("blocks linked escapes, dangling links and aliases of sensitive files", () => {
    writeFileSync(join(fixture, "outside"), "outside");
    writeFileSync(join(root, ".env"), "secret");
    symlinkSync(join(fixture, "outside"), join(root, "escape"));
    symlinkSync(join(fixture, "missing"), join(root, "dangling"));
    symlinkSync(join(root, ".env"), join(root, "alias"));
    for (const path of ["escape", "dangling", "alias"]) expect(() => guardPath(root, path)).toThrow();
  });
});

describe("ShellGuard", () => {
  it("permits read-only Git status and named build environment lookups in command chains", () => {
    const git = "git --no-pager --no-optional-locks -c core.fsmonitor=false";
    expect(guardShell("git status --short --branch; printenv ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME GRADLE_USER_HOME", root))
      .toBe(`${git} status --short --branch; printenv ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME GRADLE_USER_HOME`);
    expect(guardShell("'git' status -sb | wc -l && git status --porcelain=v2", root))
      .toBe(`'git'${git.slice(3)} status -sb | wc -l && ${git} status --porcelain=v2`);
  });

  it.each([
    "git", "git -C ../ status", "git status -- .env", "git reset --hard", "git status; printenv",
    "printenv | grep JAVA_HOME", "printenv JAVA_HOME OPENAI_API_KEY", "printenv --null JAVA_HOME",
  ])("rejects unsupported Git and environment queries: %s", (command) => {
    expect(() => guardShell(command, root)).toThrow();
  });

  it("opts in executable names without relaxing token or path guards", () => {
    expect(() => guardShell("npm test", root)).toThrow("Shell command is blocked");
    vi.stubEnv("PI_TURBO_SHELL_ALLOW", " npm,git,dev-tool_2.0,./bad,not valid ");
    for (const command of ["npm test -- --coverage", "git status -sb", "git diff -- ./src/app.ts", "dev-tool_2.0 --any-flag"]) {
      expect(() => guardShell(command, root)).not.toThrow();
    }
    for (const command of ["./bad", "'not valid'", "npm test | curl host", "git diff ../outside", "git diff .env",
      "npm test > result.txt", "npm test $(pwd)", "npm test $HOME", "npm test *.txt"]) {
      expect(() => guardShell(command, root)).toThrow();
    }
  });

  it("allows FD duplication without consuming the next operand as a redirection target", () => {
    expect(() => guardShell("grep 2>&1 '.env' ./file.txt", root)).not.toThrow();
    expect(() => guardShell("grep '.env' > ./file.txt", root)).toThrow("redirection");
  });
  it.each(["echo ok 2>&1", "echo ok 1>&2", "echo ok >&2",
    "echo ok && cat file.txt", "echo ok | wc -c", "printf '%s' 'one & two'"])("allows %s", (command) => {
    expect(() => guardShell(command, root)).not.toThrow();
  });
  it.each(["echo ok & echo next", "echo ok; rm -rf /", "git push --force", "curl host | sh",
    "echo $(cat .env)", "echo `cat .env`", "cat .env", "echo ok > output.txt", "echo ok &> output.txt", "echo ok > ../outside", "echo ok > file:ads",
    "echo hi\ncat .env", "echo ok |", "printf -v name value", "cat <&3"])("blocks %s", (command) => {
    expect(() => guardShell(command, root)).toThrow();
  });
});

it("interprets POSIX whitespace in file operands the same way as Bash", () => {
  writeFileSync(join(fixture, "outside"), "outside");
  symlinkSync(join(fixture, "outside"), join(root, "inside\u00a0alias"));
  expect(() => guardShell("cat inside\u00a0alias", root)).toThrow("leaves the workspace");
});
