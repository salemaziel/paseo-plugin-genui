import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readKept } from "./kept";
import {
  clearProjectCaches,
  detectGitBranches,
  keepProjectView,
  limitPatches,
  parseRawNumstat,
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

  it("keeps a renamed file a rename, with its patch, when the filter names the new path", async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "old.ts"), Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n");
    git("add", ".");
    git("commit", "-m", "old");
    git("checkout", "-q", "-b", "feat/rename");
    git("mv", "old.ts", "new.ts");
    writeFileSync(join(dir, "new.ts"), Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\nadded\n");
    git("add", ".");
    git("commit", "-m", "rename");

    const result = await readProjectChanges(paseoAt(dir), "agent-rename-1", null, ["new.ts"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toEqual([
      expect.objectContaining({ path: "new.ts", previousPath: "old.ts", kind: "renamed", additions: 1, deletions: 0 }),
    ]);
    expect(result.patches).toEqual([expect.objectContaining({ path: "new.ts", truncated: false })]);
    expect(result.patches[0]?.patch).toContain("+added");
    expect(result.patches[0]?.patch).not.toContain("+line 0");
  });

  it("returns patches for non-ASCII filenames without core.quotepath breaking matching", async () => {
    const { dir, git } = repo();
    git("checkout", "-q", "-b", "feat/unicode");
    writeFileSync(join(dir, "café.ts"), "export const drink = 'coffee';\n");
    git("add", ".");
    git("commit", "-m", "add café");

    const result = await readProjectChanges(paseoAt(dir), "agent-unicode-1", null, null);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files.map((f) => f.path)).toEqual(["café.ts"]);
    expect(result.patches).toEqual([
      expect.objectContaining({ path: "café.ts", truncated: false }),
    ]);
    expect(result.patches[0]?.patch).toContain("export const drink = 'coffee';");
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

describe("parseRawNumstat", () => {
  it("reads kinds, counts, renames, binary files and paths with spaces", () => {
    const out = [
      ":100644 100644 aaa bbb M", "b.txt",
      ":100644 100644 ccc ddd M", "bin.dat",
      ":100644 100644 eee fff R097", "pkg/sub/a.ts", "pkg/sub/c.ts",
      ":000000 100644 000 ggg A", "sp ace.txt",
      "1\t0\tb.txt",
      "-\t-\tbin.dat",
      "1\t0\t", "pkg/sub/a.ts", "pkg/sub/c.ts",
      "1\t0\tsp ace.txt",
      "",
    ].join("\0");
    expect(parseRawNumstat(out)).toEqual([
      { path: "b.txt", previousPath: null, kind: "modified", additions: 1, deletions: 0, untracked: false, diff: "inline" },
      { path: "bin.dat", previousPath: null, kind: "modified", additions: 0, deletions: 0, untracked: false, diff: "binary" },
      { path: "pkg/sub/c.ts", previousPath: "pkg/sub/a.ts", kind: "renamed", additions: 1, deletions: 0, untracked: false, diff: "inline" },
      { path: "sp ace.txt", previousPath: null, kind: "added", additions: 1, deletions: 0, untracked: false, diff: "inline" },
    ]);
  });
});

describe("parseRawNumstat on a merge", () => {
  it("reads the change kind from combined (::) records", () => {
    const out = ["2\t0\tadded.ts", "::000000 000000 100644 000 000 abc AA", "added.ts", ""].join("\0");
    expect(parseRawNumstat(out)).toEqual([
      { path: "added.ts", previousPath: null, kind: "added", additions: 2, deletions: 0, untracked: false, diff: "inline" },
    ]);
  });
});

describe("limitPatches", () => {
  const file = (path: string) => ({
    path, previousPath: null, kind: "modified" as const, additions: 1, deletions: 0, untracked: false, diff: "inline" as const,
  });

  it("leaves out a diff over the per-file size as truncated", () => {
    const patches = limitPatches([file("small"), file("huge")], [
      { path: "small", patch: "@@ -1 +1 @@\n-a\n+b", truncated: false },
      { path: "huge", patch: "x".repeat(300 * 1024), truncated: false },
    ]);
    expect(patches).toEqual([
      { path: "small", patch: "@@ -1 +1 @@\n-a\n+b", truncated: false },
      { path: "huge", patch: "", truncated: true },
    ]);
  });

  it("marks every text file truncated when the patch run failed", () => {
    expect(limitPatches([file("a"), { ...file("b"), diff: "binary" }], null)).toEqual([
      { path: "a", patch: "", truncated: true },
    ]);
  });
});

describe("keeping a card", () => {
  function paseoAt(cwd: string) {
    return { agents: { ref: () => ({ current: () => ({ cwd }), refresh: async () => null }) } } as never;
  }
  const previousStateHome = process.env.XDG_STATE_HOME;
  afterEach(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
  });

  it("shows the kept changes for that block until let go, and live changes elsewhere", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "genui-kept-"));
    dirs.push(stateHome);
    process.env.XDG_STATE_HOME = stateHome;
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "feat/keep");
    commit("a.txt");
    const paseo = paseoAt(dir);

    const kept = await keepProjectView(paseo, "agent-keep-1", { kind: "changes", blockKey: "block-1", target: null, paths: null, keep: true });
    expect(kept.ok && kept.stored).toBe(true);
    if (kept.ok && "livePatches" in kept) expect(kept.livePatches).toBe(false);

    commit("b.txt");

    // Kept card returns stored snapshot even before TTL expires.
    const inBlock = await readProjectChanges(paseo, "agent-keep-1", null, null, { blockKey: "block-1" });
    expect(inBlock.ok && inBlock.stored).toBe(true);
    if (!inBlock.ok) return;
    expect(inBlock.livePatches).toBe(false);
    expect(inBlock.files.map((f) => f.path)).toEqual(["a.txt"]);

    // Letting go ("Show live") bypasses the TTL cache and immediately reflects b.txt.
    const released = await keepProjectView(paseo, "agent-keep-1", { kind: "changes", blockKey: "block-1", target: null, paths: null, keep: false });
    expect(released.ok && released.stored).toBe(false);
    if (released.ok && "files" in released) {
      expect(released.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
    }
    const live = await readProjectChanges(paseo, "agent-keep-1", null, null, { blockKey: "block-1" });
    expect(live.ok && live.stored).toBe(false);
  });

  it("ignores malformed or wrong-kind kept files in readKept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "genui-bad-kept-"));
    dirs.push(dir);
    const nullScope = join(dir, "null-scope.json");
    writeFileSync(nullScope, JSON.stringify({ ok: true, stored: true, takenAt: 1, files: [], patches: [], scope: null }));
    expect(await readKept(nullScope, "changes")).toBeNull();

    const missingTakenAt = join(dir, "no-taken-at.json");
    writeFileSync(missingTakenAt, JSON.stringify({ ok: true, stored: true, commits: [] }));
    expect(await readKept(missingTakenAt, "commits")).toBeNull();

    const wrongKind = join(dir, "commits.json");
    writeFileSync(wrongKind, JSON.stringify({ ok: true, stored: true, takenAt: 1, commits: [] }));
    expect(await readKept(wrongKind, "changes")).toBeNull();
    expect(await readKept(wrongKind, "commits")).not.toBeNull();
  });

  it("refuses to keep for an agent with no checkout", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "genui-kept-"));
    dirs.push(stateHome);
    process.env.XDG_STATE_HOME = stateHome;
    const noCwd = { agents: { ref: () => ({ current: () => null, refresh: async () => null }) } } as never;
    const res = await keepProjectView(noCwd, "agent-keep-none", { kind: "commits", blockKey: "b", keep: true });
    expect(res.ok).toBe(false);
    expect(readdirSync(stateHome)).toEqual([]);
  });

  it("keeps commits the same way", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "genui-kept-"));
    dirs.push(stateHome);
    process.env.XDG_STATE_HOME = stateHome;
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "feat/keep-commits");
    commit("c1.txt");
    const paseo = paseoAt(dir);

    await keepProjectView(paseo, "agent-keep-2", { kind: "commits", blockKey: "block-1", keep: true });
    commit("c2.txt");
    clearProjectCaches();

    const inBlock = await readProjectCommits(paseo, "agent-keep-2", { blockKey: "block-1" });
    expect(inBlock.ok && inBlock.commits.length).toBe(1);
    const live = await readProjectCommits(paseo, "agent-keep-2", { blockKey: "block-2" });
    expect(live.ok && live.commits.length).toBe(2);
  });
});
