import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearProjectCaches,
  detectGitBranches,
  readProjectChanges,
  readProjectCommits,
  readProjectPullRequest,
} from "./project";

const dirs: string[] = [];
afterEach(() => {
  clearProjectCaches();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): { dir: string; git: (...args: string[]) => void; commit: (name: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "genui-base-"));
  dirs.push(dir);
  const git = (...args: string[]) => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore" });
  };
  const commit = (name: string) => {
    writeFileSync(join(dir, name), name);
    git("add", name);
    git("commit", "-m", name);
  };
  git("init", "-q", "-b", "main");
  commit("root");
  return { dir, git, commit };
}

describe("detectGitBranches", () => {
  it("picks dev for a branch cut from dev, not the default branch", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    for (const n of ["d1", "d2", "d3"]) commit(n);
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("dev");
  });

  it("keeps main for a branch cut from main", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    commit("d1");
    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("main");
  });

  it("treats dev itself as on its base", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    commit("d1");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("dev");
  });

  it("uses local dev when it is ahead of a stale origin/dev", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    for (const n of ["d1", "d2", "d3"]) commit(n);
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.baseRef).toBe("dev");
  });

  it("keeps main for a branch from main that is already merged into dev", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    git("checkout", "-q", "-b", "dev", "main");
    commit("d1");
    git("merge", "-q", "--no-ff", "-m", "merge", "fix/thing");
    git("checkout", "-q", "fix/thing");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("main");
  });
});

describe("readProjectPullRequest", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  /** A `gh` that records its arguments and working directory, then prints `json` (or fails when null). */
  function fakeGh(json: string | null): { log: string } {
    const bin = mkdtempSync(join(tmpdir(), "genui-gh-"));
    dirs.push(bin);
    const log = join(bin, "calls.log");
    const body = json === null ? "exit 1" : `cat <<'JSON'\n${json}\nJSON`;
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    return { log };
  }

  function paseoAt(cwd: string | null) {
    return { agents: { ref: () => ({ current: () => (cwd === null ? null : { cwd }), refresh: async () => null }) } } as never;
  }

  const PR_JSON = JSON.stringify({
    number: 7,
    title: "Other repo change",
    url: "https://github.com/acme/other/pull/7",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat/x",
  });

  it("reads a pull request of another repository without a git checkout", async () => {
    const { log } = fakeGh(PR_JSON);
    const cwd = mkdtempSync(join(tmpdir(), "genui-plain-"));
    dirs.push(cwd);
    const result = await readProjectPullRequest(paseoAt(cwd), "agent-other-repo", {
      kind: "number",
      number: 7,
      repo: "acme/other",
    });
    expect(result).toMatchObject({
      ok: true,
      branch: null,
      pullRequest: { number: 7, title: "Other repo change", baseRef: "main", headRef: "feat/x", state: "open" },
    });
    const [, args] = readFileSync(log, "utf8").trim().split("\n");
    expect(args).toMatch(/^pr view 7 --repo acme\/other --json /);
  });

  it("reads a numbered pull request of the checkout's own repository", async () => {
    const { log } = fakeGh(PR_JSON);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-numbered", { kind: "number", number: 7, repo: null });
    expect(result).toMatchObject({ ok: true, branch: "main", pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view 7 --json /);
  });

  it("keeps reading the current branch's pull request when no target is given", async () => {
    const { log } = fakeGh(PR_JSON);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-branch");
    expect(result).toMatchObject({ ok: true, branch: "main", pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view --json /);
  });

  it("says a named pull request couldn't be read instead of reporting none for the branch", async () => {
    fakeGh(null);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-missing", {
      kind: "number",
      number: 99,
      repo: "acme/other",
    });
    expect(result).toEqual({
      ok: false,
      reason: "not-found",
      message: "gh couldn't read pull request acme/other#99: it may not exist, or gh isn't signed in for it",
    });
  });

  it("reads a named repository even when the agent's folder is gone", async () => {
    const { log } = fakeGh(PR_JSON);
    const gone = join(tmpdir(), "genui-gone-folder-that-does-not-exist");
    const result = await readProjectPullRequest(paseoAt(gone), "agent-gone-folder", {
      kind: "number",
      number: 7,
      repo: "acme/other",
    });
    expect(result).toMatchObject({ ok: true, pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view 7 --repo acme\/other --json /);
  });

  it("fails for a bare number when the agent has no folder, instead of showing the demo", async () => {
    fakeGh(PR_JSON);
    const result = await readProjectPullRequest(paseoAt(null), "agent-no-folder", {
      kind: "number",
      number: 7,
      repo: null,
    });
    expect(result).toEqual({
      ok: false,
      reason: "no-environment",
      message: "This agent has no workspace to read pull request #7 from; name its repository, as in \"owner/repo#7\"",
    });
  });

  it("still fails for a bare number outside a git checkout", async () => {
    fakeGh(PR_JSON);
    const cwd = mkdtempSync(join(tmpdir(), "genui-plain-"));
    dirs.push(cwd);
    const result = await readProjectPullRequest(paseoAt(cwd), "agent-not-git", { kind: "number", number: 7, repo: null });
    expect(result).toMatchObject({ ok: false, reason: "not-git" });
  });
});

describe("project caching and path filtering", () => {
  function paseoAt(cwd: string) {
    return { agents: { ref: () => ({ current: () => ({ cwd }), refresh: async () => null }) } } as never;
  }

  it("returns filtered patches when the agent cwd is a subdirectory of the repo", async () => {
    const { dir, git } = repo();
    git("checkout", "-q", "-b", "feat/subdir");
    const subDir = join(dir, "pkg", "sub");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "a.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "top.ts"), "export const top = 1;\n");
    git("add", ".");
    git("commit", "-m", "add files");

    const result = await readProjectChanges(paseoAt(join(dir, "pkg")), "agent-subdir-1", null, ["pkg/sub/a.ts"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path)).toEqual(["pkg/sub/a.ts"]);
    expect(result.patches.map((p) => p.path)).toEqual(["pkg/sub/a.ts"]);
    expect(result.patches[0]?.patch).toContain("export const x = 1;");
    expect(result.totalFiles).toBe(2);
  });

  it("reuses TTL-cached changes unless refresh is true", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "feat/ttl");
    commit("a.txt");

    const first = await readProjectChanges(paseoAt(dir), "agent-ttl-1", null, null, {
      refresh: false,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.stored).toBe(false);
    expect(first.files.map((f) => f.path)).toEqual(["a.txt"]);

    commit("b.txt");

    const cached = await readProjectChanges(paseoAt(dir), "agent-ttl-1", null, null, {
      refresh: false,
    });
    expect(cached.ok).toBe(true);
    if (!cached.ok) return;
    expect(cached.files.map((f) => f.path)).toEqual(["a.txt"]);

    const refreshed = await readProjectChanges(paseoAt(dir), "agent-ttl-1", null, null, {
      refresh: true,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("reuses TTL-cached commits unless refresh is true", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "feat/commits");
    commit("c1.txt");

    const first = await readProjectCommits(paseoAt(dir), "agent-ttl-2", { refresh: false });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.commits).toHaveLength(1);

    commit("c2.txt");

    const cached = await readProjectCommits(paseoAt(dir), "agent-ttl-2", { refresh: false });
    expect(cached.ok).toBe(true);
    if (!cached.ok) return;
    expect(cached.commits).toHaveLength(1);

    const refreshed = await readProjectCommits(paseoAt(dir), "agent-ttl-2", { refresh: true });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.commits).toHaveLength(2);
  });
});
