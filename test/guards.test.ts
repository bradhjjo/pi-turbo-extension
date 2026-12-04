import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardPath, guardShell } from "../src/guards.js";

let fixture: string;
let root: string;
beforeEach(() => {
  mkdirSync(".tmp", { recursive: true });
  fixture = mkdtempSync(join(process.cwd(), ".tmp", "guards-"));
  root = join(fixture, "workspace");
  mkdirSync(root);
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe("PathGuard", () => {
  it("allows workspace files and new descendants", () => {
    expect(guardPath(root, "src/new.ts")).toBe(join(root, "src/new.ts"));
    expect(guardPath(root, join(root, "file.txt"))).toBe(join(root, "file.txt"));
  });
  it.each([".git/config", ".git/hooks/pre-commit", ".env.local", ".ssh/config", "a/.aws/config", ".kube/config", ".docker/config", ".npmrc",
    ".pypirc", ".netrc", "credentials/a", "a.tfstate.backup", "my-secret.txt", "client.pem", "client.key",
    "../file", "src/../file", "src\\..\\file", "src/config:stream", "C:\\file"])("blocks %s", (path) => {
    expect(() => guardPath(root, path)).toThrow();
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
