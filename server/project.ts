import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  EnvironmentDetail,
  EnvironmentDetailResult,
  EnvironmentInfo,
  EnvironmentThread,
} from "../shared/core/environments";
import {
  matchesPathFilter,
  MAX_COMMITS,
  parseChangesTarget,
  parsePathFilter,
  type ChangedFile,
  type ChangeKind,
  type ChangesResult,
  type ChangesScope,
  type ChangesTarget,
  type ChangesView,
  type CommitsResult,
  type CommitsView,
  type EnvironmentsResult,
  type FilePatch,
  type MissingThread,
  type PatchesResult,
  type ProjectFailure,
  type ProjectRequest,
  type ProjectResult,
  type PullRequestInfo,
  type PullRequestResult,
  type PullRequestTarget,
  type ThreadDisplayStatus,
  type ThreadInfo,
  type ThreadsResult,
} from "../shared/core/project";
import { lastMessage } from "../shared/core/thread-activity";
import { resolveAgentCwd } from "./data-source";
import { keptPath, readKept, removeKept, writeKept } from "./kept";

type PaseoApi = PluginHandlerContext["paseo"];

const execFileAsync = promisify(execFile);

const MAX_CONCURRENT_GIT = 4;
const MAX_CONCURRENT_TIMELINES = 4;
const MAX_AUTO_THREADS = 25;
const MAX_TTL_ENTRIES = 200;
const MAX_TTL_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_CACHE_BYTES = 4 * 1024 * 1024;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
/** A patch run can be larger than the rest; past this it fails and the files show without diffs. */
const PATCH_MAX_BUFFER = 16 * 1024 * 1024;
/** One file's diff past this is left out (shown as too large), as are diffs past the whole budget. */
const MAX_PATCH_CHARS = 256 * 1024;
const MAX_PATCHES_CHARS = 2 * 1024 * 1024;

const GIT_BRANCHES_TTL_MS = 10_000;
const CHANGES_TTL_MS = 10_000;
const COMMITS_TTL_MS = 15_000;
const PR_TTL_MS = 30_000;
const THREADS_TTL_MS = 5_000;
const ENVIRONMENTS_TTL_MS = 10_000;

function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) {
        next();
      } else {
        active -= 1;
      }
    }
  };
}

const limitGit = createLimiter(MAX_CONCURRENT_GIT);
const limitTimeline = createLimiter(MAX_CONCURRENT_TIMELINES);

let cacheGeneration = 0;
const inFlight = new Map<string, Promise<unknown>>();
const ttlCache = new Map<string, { at: number; bytes: number; value: unknown }>();
let ttlCacheBytes = 0;

function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return 1024;
  }
}

function setTtlEntry(key: string, value: unknown): void {
  const bytes = estimateBytes(value);
  if (bytes > MAX_SINGLE_CACHE_BYTES) return;
  const prev = ttlCache.get(key);
  if (prev !== undefined) {
    ttlCacheBytes -= prev.bytes;
    ttlCache.delete(key);
  }
  ttlCache.set(key, { at: Date.now(), bytes, value });
  ttlCacheBytes += bytes;
  while (ttlCache.size > MAX_TTL_ENTRIES || ttlCacheBytes > MAX_TTL_BYTES) {
    const oldest = ttlCache.entries().next().value;
    if (oldest === undefined) break;
    ttlCache.delete(oldest[0]);
    ttlCacheBytes -= oldest[1].bytes;
  }
}

async function cachedCall<T>(
  key: string,
  ttlMs: number,
  task: () => Promise<T>,
  shouldCache: (value: T) => boolean = () => true,
  bypassCache = false,
): Promise<T> {
  if (!bypassCache && ttlMs > 0) {
    const hit = ttlCache.get(key);
    if (hit !== undefined && Date.now() - hit.at < ttlMs) {
      return hit.value as T;
    }
  }
  const existing = inFlight.get(key);
  if (existing !== undefined && !bypassCache) return existing as Promise<T>;

  const gen = cacheGeneration;
  const run = existing !== undefined ? () => existing.catch(() => undefined).then(task) : task;
  const pending = run()
    .then((result) => {
      if (gen === cacheGeneration && ttlMs > 0 && shouldCache(result)) {
        setTtlEntry(key, result);
      }
      return result;
    })
    .finally(() => {
      if (inFlight.get(key) === pending) {
        inFlight.delete(key);
      }
    });
  inFlight.set(key, pending);
  return pending;
}

export function clearProjectCaches(): void {
  cacheGeneration += 1;
  inFlight.clear();
  ttlCache.clear();
  ttlCacheBytes = 0;
}

function failure(reason: ProjectFailure["reason"], message: string): ProjectFailure {
  return { ok: false, reason, message };
}

async function runGit(
  cwd: string,
  args: readonly string[],
  maxBuffer = GIT_MAX_BUFFER,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  return limitGit(async () => {
    try {
      const { stdout } = await execFileAsync("git", [...args], {
        cwd,
        maxBuffer,
        timeout: 10_000,
      });
      return { ok: true, stdout };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  });
}

function toRootLiteralPathspecs(filter: readonly string[]): string[] {
  return filter.map((entry) => `:(top,literal)${entry}`);
}

export async function detectGitBranches(cwd: string): Promise<
  | {
      ok: true;
      branch: string | null;
      head: string | null;
      base: string;
      /** The ref to diff against: origin/<base> when it exists, so a stale local branch doesn't skew it. */
      baseRef: string;
      checkout: "branch" | "detached" | "unborn";
    }
  | ProjectFailure
> {
  return cachedCall(
    `branches:${cwd}`,
    GIT_BRANCHES_TTL_MS,
    async () => {
      const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
      if (!inside.ok || inside.stdout.trim() !== "true") {
        return failure("not-git", "This agent's workspace isn't a git checkout");
      }
      const [sym, headRes, originHead] = await Promise.all([
        runGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]),
        runGit(cwd, ["rev-parse", "--verify", "-q", "HEAD"]),
        runGit(cwd, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]),
      ]);
      const head = headRes.ok ? headRes.stdout.trim().slice(0, 7) : null;
      const branch = sym.ok ? sym.stdout.trim() || null : null;
      const checkout = head === null ? "unborn" : branch !== null ? "branch" : "detached";

      const defaultBranch = originHead.ok ? originHead.stdout.trim().replace(/^origin\//, "") : "";
      const { base, baseRef } = await closestBase(cwd, branch, head !== null, defaultBranch);
      return { ok: true as const, branch, head, base, baseRef, checkout };
    },
    (res) => res.ok,
  );
}

const BASE_CANDIDATES = ["main", "master", "dev", "develop"];

/** Feature branches often fork from dev rather than the default branch, so pick the candidate fewest commits behind HEAD. */
async function closestBase(
  cwd: string,
  branch: string | null,
  hasHead: boolean,
  defaultBranch: string,
): Promise<{ base: string; baseRef: string }> {
  const names = [...new Set([defaultBranch, ...BASE_CANDIDATES].filter(Boolean))];
  // Both the remote and local ref of each name compete, so neither a stale origin nor a stale local copy wins.
  const refs = names.flatMap((name) => [
    { name, ref: `origin/${name}`, fullRef: `refs/remotes/origin/${name}` },
    { name, ref: name, fullRef: `refs/heads/${name}` },
  ]);
  const listed = await runGit(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    ...refs.map((c) => c.fullRef),
  ]);
  const present = new Set(
    listed.ok ? listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [],
  );
  const existing = refs.filter((c) => present.has(c.fullRef));
  const fallback = existing[0] ?? { name: defaultBranch || "main", ref: defaultBranch || "main" };
  const own = existing.find((c) => c.name === branch);
  if (own) return { base: own.name, baseRef: own.ref };
  if (!hasHead || existing.length < 2) return { base: fallback.name, baseRef: fallback.ref };

  const scored = await Promise.all(
    existing.map(async (c) => {
      const counts = await runGit(cwd, ["rev-list", "--left-right", "--count", `${c.fullRef}...HEAD`]);
      if (!counts.ok) return { ...c, ahead: Number.POSITIVE_INFINITY, mergedIn: false };
      const [behindStr, aheadStr] = counts.stdout.trim().split(/\s+/);
      const behindCount = Number(behindStr);
      const aheadCount = Number(aheadStr);
      const ahead = Number.isFinite(aheadCount) ? aheadCount : Number.POSITIVE_INFINITY;
      // A ref that already holds every HEAD commit and more has merged this branch; it isn't where it forked from.
      const mergedIn = ahead === 0 && Number.isFinite(behindCount) && behindCount > 0;
      return { ...c, ahead, mergedIn };
    }),
  );
  const pool = scored.some((c) => !c.mergedIn) ? scored.filter((c) => !c.mergedIn) : scored;
  const best = pool.reduce((a, b) => (b.ahead < a.ahead ? b : a));
  return { base: best.name, baseRef: best.ref };
}

function mapStatusChar(code: string): ChangeKind {
  switch (code[0]) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified";
  }
}

function isSyntheticGalleryAgent(agentId: string): boolean {
  return agentId === "gallery" || agentId.startsWith("thr_");
}

function demoChanges(target: ChangesTarget, filter: readonly string[] | null): ChangesResult {
  const allFiles: ChangedFile[] = [
    {
      path: "src/worker/retry.ts",
      previousPath: null,
      kind: "modified",
      additions: 28,
      deletions: 6,
      untracked: false,
      diff: "inline",
    },
    {
      path: "src/worker/retry.test.ts",
      previousPath: null,
      kind: "added",
      additions: 54,
      deletions: 0,
      untracked: false,
      diff: "inline",
    },
    {
      path: "src/config/limits.ts",
      previousPath: null,
      kind: "modified",
      additions: 4,
      deletions: 2,
      untracked: false,
      diff: "inline",
    },
  ];
  const files = allFiles.filter((file) => matchesPathFilter(file.path, filter));
  const patches: FilePatch[] = [
    {
      path: "src/worker/retry.ts",
      patch: `@@ -14,6 +14,12 @@ export async function scheduleRetry(job: Job, status: number) {\n-  const waitMs = Math.min(30_000, 1_000 * 2 ** job.attempt);\n+  const retryAfter = job.headers?.["retry-after"];\n+  const parsed = retryAfter ? Number(retryAfter) * 1_000 : NaN;\n+  const waitMs = Number.isFinite(parsed)\n+    ? Math.min(60_000, Math.max(1_000, parsed))\n+    : Math.min(30_000, 1_000 * 2 ** job.attempt);\n   await queue.delay(job.id, waitMs);\n }`,
      truncated: false,
    },
    {
      path: "src/worker/retry.test.ts",
      patch: `@@ -0,0 +1,12 @@\n+import { describe, expect, it } from "vitest";\n+import { scheduleRetry } from "./retry";\n+\n+describe("scheduleRetry", () => {\n+  it("respects Retry-After on 429 responses", async () => {\n+    const delay = await scheduleRetry({ id: "j_1", attempt: 1, headers: { "retry-after": "8" } }, 429);\n+    expect(delay).toBe(8_000);\n+  });\n+});`,
      truncated: false,
    },
    {
      path: "src/config/limits.ts",
      patch: `@@ -4,2 +4,4 @@\n-export const MAX_RETRY_MS = 30_000;\n+export const MAX_RETRY_MS = 60_000;\n+export const MIN_RETRY_MS = 1_000;`,
      truncated: false,
    },
  ];
  const scope: ChangesScope =
    target.kind === "commit"
      ? { kind: "commit", sha: target.sha, subject: "Honour Retry-After on 429" }
      : target.kind === "uncommitted"
        ? { kind: "uncommitted", branch: "feat/retry-after", unborn: false }
        : { kind: "branch", branch: "feat/retry-after", head: "a4f91c2", base: "main", onBase: false };
  return {
    ok: true,
    scope,
    files,
    totalFiles: allFiles.length,
    filter,
    listTruncated: false,
    patches: patches.filter((p) => files.some((f) => f.path === p.path)),
    livePatches: true,
    takenAt: Date.now(),
    stored: false,
  };
}

function demoCommits(): CommitsResult {
  const now = Math.floor(Date.now() / 1000);
  return {
    ok: true,
    branch: "feat/retry-after",
    checkout: "branch",
    head: "a4f91c2",
    base: "main",
    onBase: false,
    ahead: 3,
    behind: 0,
    commits: [
      {
        sha: "a4f91c28b019e4321c98d71a0e92341b87c65120",
        shortSha: "a4f91c2",
        subject: "Cover Retry-After header parsing in worker tests",
        author: "Ada Lovelace",
        authoredAt: now - 900,
      },
      {
        sha: "7b3d08e912a4f50c11e9823a4b5c6d7e8f901234",
        shortSha: "7b3d08e",
        subject: "Honour Retry-After header on 429 responses",
        author: "Ada Lovelace",
        authoredAt: now - 2400,
      },
      {
        sha: "1c8e44a092b3d18f7e6a5c4b3a291807f6e5d4c3",
        shortSha: "1c8e44a",
        subject: "Raise max retry cap to 60s",
        author: "Ada Lovelace",
        authoredAt: now - 5400,
      },
    ],
    commitsTruncated: false,
    takenAt: Date.now(),
    stored: false,
  };
}

function demoPullRequest(): PullRequestResult {
  return {
    ok: true,
    branch: "feat/retry-after",
    pullRequest: {
      number: 142,
      title: "Honour Retry-After on 429 worker responses",
      url: "https://github.com/acme/worker/pull/142",
      state: "open",
      baseRef: "main",
      headRef: "feat/retry-after",
      checks: {
        state: "passing",
        passed: 6,
        failed: 0,
        pending: 0,
        total: 6,
      },
      review: {
        state: "approved",
        requests: 0,
      },
      mergeability: "mergeable",
      attention: "ready_to_merge",
      autoMerge: false,
      inMergeQueue: false,
      updatedAt: Date.now() - 600_000,
    },
    fetchedAt: Date.now(),
  };
}

function demoThreads(ids: readonly string[] | null): ThreadsResult {
  const sample: ThreadInfo[] = [
    {
      found: true,
      id: "thr_worker_tests",
      title: "Verify retry backoff edge cases",
      status: "idle",
      needsInput: false,
      archived: false,
      provider: { id: "claude", name: "Claude Code", logoUrl: null },
      model: "claude-sonnet-4-6",
      reasoning: "high",
      updatedAt: Date.now() - 300_000,
      lastMessage: {
        text: "All 14 retry backoff tests pass, including malformed Retry-After headers.",
        truncated: false,
      },
      pending: null,
      runningWorkers: 0,
    },
    {
      found: true,
      id: "thr_worker_bench",
      title: "Benchmark queue throughput under 429 storms",
      status: "active",
      needsInput: false,
      archived: false,
      provider: { id: "codex", name: "Codex", logoUrl: null },
      model: "gpt-5.4",
      reasoning: "medium",
      updatedAt: Date.now() - 45_000,
      lastMessage: {
        text: "Running hyperfine across 1,000 synthetic 429 jobs...",
        truncated: false,
      },
      pending: null,
      runningWorkers: 1,
    },
  ];
  return {
    ok: true,
    mode: ids === null ? "subthreads" : "ids",
    threads: sample,
    truncated: false,
    fetchedAt: Date.now(),
  };
}

function demoEnvironments(): EnvironmentsResult {
  const now = Date.now();
  const envs: EnvironmentInfo[] = [
    {
      id: "env_main",
      name: "retry-after",
      kind: "managed-worktree",
      provider: "git-worktree",
      path: "/workspace/worker-retry-after",
      branch: "feat/retry-after",
      defaultBranch: "main",
      base: "main",
      git: true,
      life: "ready",
      current: true,
      threads: [
        {
          id: "thr_1",
          title: "Honour Retry-After on 429",
          status: "idle",
          needsInput: false,
          archived: false,
          subthread: false,
          activeAt: now - 120_000,
        },
      ],
      threadCounts: { total: 1, live: 1, running: 0, needsInput: 0 },
      activeAt: now - 120_000,
      updatedAt: now - 120_000,
      detail: {
        ok: true,
        id: "env_main",
        checkout: {
          ok: true,
          branch: "feat/retry-after",
          checkout: "branch",
          head: "a4f91c2",
          defaultBranch: "main",
          base: "main",
          onBase: false,
          ahead: 3,
          behind: 0,
          uncommitted: { files: 3, additions: 86, deletions: 8, complete: true },
        },
        pull: {
          ok: true,
          pullRequest: {
            number: 142,
            title: "Honour Retry-After on 429 worker responses",
            url: "https://github.com/acme/worker/pull/142",
            state: "open",
            baseRef: "main",
            headRef: "feat/retry-after",
            checks: { state: "passing", passed: 6, failed: 0, pending: 0, total: 6 },
            review: { state: "approved", requests: 0 },
            mergeability: "mergeable",
            attention: "ready_to_merge",
            autoMerge: false,
            inMergeQueue: false,
            updatedAt: now - 600_000,
          },
        },
        fetchedAt: now,
      },
    },
    {
      id: "env_checkout",
      name: "main",
      kind: "checkout",
      provider: "project-checkout",
      path: "/workspace/worker",
      branch: "main",
      defaultBranch: "main",
      base: "main",
      git: true,
      life: "ready",
      current: false,
      threads: [],
      threadCounts: { total: 0, live: 0, running: 0, needsInput: 0 },
      activeAt: null,
      updatedAt: now - 3_600_000,
      detail: {
        ok: true,
        id: "env_checkout",
        checkout: {
          ok: true,
          branch: "main",
          checkout: "branch",
          head: "9f12bc4",
          defaultBranch: "main",
          base: "main",
          onBase: true,
          ahead: null,
          behind: null,
          uncommitted: { files: 0, additions: 0, deletions: 0, complete: true },
        },
        pull: null,
        fetchedAt: now,
      },
    },
  ];
  return {
    ok: true,
    environments: envs,
    threadsTruncated: false,
    fetchedAt: now,
  };
}

export async function readProjectChanges(
  paseo: PaseoApi,
  agentId: string,
  rawTarget: string | null,
  rawPaths: readonly string[] | null,
  options: { refresh?: boolean; blockKey?: string | null } = {},
): Promise<ChangesResult> {
  const parsedTarget = parseChangesTarget(rawTarget);
  if (!parsedTarget.ok) return failure("invalid", parsedTarget.error);
  const parsedPaths = parsePathFilter(rawPaths);
  if (!parsedPaths.ok) return failure("invalid", parsedPaths.error);
  const target = parsedTarget.value;
  const filter = parsedPaths.value;

  if (isSyntheticGalleryAgent(agentId)) return demoChanges(target, filter);

  const reqKey = changesRequestKey(target, filter);
  if (options.blockKey) {
    const kept = await readKept<ChangesView>(
      keptPath(agentId, "changes", options.blockKey, reqKey),
      "changes",
    );
    if (kept !== null) return kept;
  }

  const cwd = await resolveAgentCwd(paseo, agentId);
  if (!cwd) return demoChanges(target, filter);

  const cacheKey = `changes:${cwd}|${reqKey}`;
  // A failed patch run (a timeout, or past the buffer) is not cached, so the next read tries again.
  const entry = await cachedCall(
    cacheKey,
    CHANGES_TTL_MS,
    async (): Promise<{ result: ChangesResult; cacheable: boolean }> => {
      const gitInfo = await detectGitBranches(cwd);
      if (!gitInfo.ok) return { result: gitInfo, cacheable: false };

      let diffArgs: string[];
      let listArgs: string[];
      let scope: ChangesScope;

      if (target.kind === "commit") {
        const subj = await runGit(cwd, ["show", "-s", "--format=%s", target.sha]);
        scope = {
          kind: "commit",
          sha: target.sha,
          subject: subj.ok ? subj.stdout.trim() || null : null,
        };
        diffArgs = ["show", "--format=", "--unified=3", target.sha];
        listArgs = ["show", "--format=", target.sha];
      } else if (target.kind === "uncommitted" || gitInfo.checkout === "unborn" || gitInfo.branch === gitInfo.base) {
        scope =
          target.kind === "uncommitted" || gitInfo.checkout === "unborn"
            ? { kind: "uncommitted", branch: gitInfo.branch, unborn: gitInfo.checkout === "unborn" }
            : { kind: "branch", branch: gitInfo.branch, head: gitInfo.head, base: gitInfo.base, onBase: true };
        diffArgs = ["diff", "HEAD", "--unified=3"];
        listArgs = ["diff", "HEAD"];
      } else {
        scope = {
          kind: "branch",
          branch: gitInfo.branch,
          head: gitInfo.head,
          base: gitInfo.base,
          onBase: false,
        };
        diffArgs = ["diff", `${gitInfo.baseRef}...HEAD`, "--unified=3"];
        listArgs = ["diff", `${gitInfo.baseRef}...HEAD`];
      }

      // The listing stays unfiltered: git applies a pathspec before pairing renames, so a filtered
      // listing would show a renamed file as added. The patch run, the large one, is filtered.
      const listRes = await runGit(cwd, [...listArgs, "--raw", "--numstat", "--find-renames", "-z"]);
      if (!listRes.ok) return { result: failure("unavailable", listRes.error), cacheable: false };

      const allFiles = parseRawNumstat(listRes.stdout);
      const files = allFiles.filter(
        (f) => matchesPathFilter(f.path, filter) || (f.previousPath !== null && matchesPathFilter(f.previousPath, filter)),
      );
      let patchRes: Awaited<ReturnType<typeof runGit>> = { ok: true, stdout: "" };
      if (files.some((f) => f.diff === "inline")) {
        // Both sides of a rename go in, so git still pairs them in the patch.
        const pathspecs =
          filter !== null && filter.length > 0
            ? [
                "--",
                ...toRootLiteralPathspecs([
                  ...new Set([...filter, ...files.flatMap((f) => (f.previousPath === null ? [] : [f.previousPath, f.path]))]),
                ]),
              ]
            : [];
        patchRes = await runGit(cwd, ["-c", "core.quotepath=false", ...diffArgs, ...pathspecs], PATCH_MAX_BUFFER);
      }
      const patches = limitPatches(
        files,
        patchRes.ok ? parseUnifiedPatches(patchRes.stdout) : null,
      );

      return {
        result: {
          ok: true,
          scope,
          files,
          totalFiles: allFiles.length,
          filter,
          listTruncated: false,
          patches,
          livePatches: true,
          takenAt: Date.now(),
          stored: false,
        },
        cacheable: patchRes.ok,
      };
    },
    (item) => item.cacheable,
    Boolean(options.refresh),
  );
  return entry.result;
}

/**
 * Parses `git diff --raw --numstat --find-renames -z`: the raw records give each file's change kind
 * and old path, the numstat records its line counts. NUL-separated, so renamed and odd paths stay whole.
 */
export function parseRawNumstat(stdout: string): ChangedFile[] {
  const tokens = stdout.split("\0");
  const kinds = new Map<string, { kind: ChangeKind; previousPath: string | null }>();
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const order: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = (tokens[index] ?? "").replace(/^\n+/, "");
    // Merge commits print combined records with one colon per parent ("::100644 ...").
    if (/^:+[0-7]{6} /.test(token)) {
      const code = token.split(" ").pop() ?? "M";
      const twoPaths = code.startsWith("R") || code.startsWith("C");
      const previousPath = twoPaths ? (tokens[index + 1] ?? null) : null;
      const filePath = tokens[index + (twoPaths ? 2 : 1)];
      index += twoPaths ? 3 : 2;
      if (!filePath) continue;
      if (!kinds.has(filePath) && !counts.has(filePath)) order.push(filePath);
      kinds.set(filePath, { kind: mapStatusChar(code), previousPath });
      continue;
    }
    const numstat = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(token);
    if (numstat === null) {
      index += 1;
      continue;
    }
    // A rename prints an empty path here, then the old and new paths as their own tokens.
    const filePath = numstat[3] === "" ? tokens[index + 2] : numstat[3];
    index += numstat[3] === "" ? 3 : 1;
    if (!filePath) continue;
    const binary = numstat[1] === "-" || numstat[2] === "-";
    if (!kinds.has(filePath) && !counts.has(filePath)) order.push(filePath);
    counts.set(filePath, {
      additions: binary ? 0 : Number(numstat[1]) || 0,
      deletions: binary ? 0 : Number(numstat[2]) || 0,
      binary,
    });
  }
  return order.map((filePath) => {
    const meta = kinds.get(filePath) ?? { kind: "modified" as const, previousPath: null };
    const count = counts.get(filePath) ?? { additions: 0, deletions: 0, binary: false };
    return {
      path: filePath,
      previousPath: meta.previousPath,
      kind: meta.kind,
      additions: count.additions,
      deletions: count.deletions,
      untracked: false,
      diff: count.binary ? "binary" : "inline",
    };
  });
}

/**
 * Keeps the listed files' patches within the size budget. A diff left out stays as an empty,
 * truncated patch so the card can say it is too large; null (the patch run failed) leaves out all.
 */
export function limitPatches(files: readonly ChangedFile[], parsed: readonly FilePatch[] | null): FilePatch[] {
  if (parsed === null) {
    return files.filter((f) => f.diff === "inline").map((f) => ({ path: f.path, patch: "", truncated: true }));
  }
  const listed = new Set(files.map((f) => f.path));
  let budget = MAX_PATCHES_CHARS;
  const kept: FilePatch[] = [];
  for (const patch of parsed) {
    if (!listed.has(patch.path)) continue;
    if (patch.patch.length > MAX_PATCH_CHARS || patch.patch.length > budget) {
      kept.push({ path: patch.path, patch: "", truncated: true });
      continue;
    }
    budget -= patch.patch.length;
    kept.push(patch);
  }
  return kept;
}

function parseUnifiedPatches(rawDiff: string): FilePatch[] {
  const patches: FilePatch[] = [];
  const chunks = rawDiff.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const lines = chunk.split("\n");
    const header = lines[0] ?? "";
    const match = / b\/(.+)$/.exec(header);
    const filePath = match?.[1]?.trim();
    if (!filePath) continue;
    const hunkStart = lines.findIndex((line) => line.startsWith("@@ "));
    if (hunkStart === -1) continue;
    patches.push({
      path: filePath,
      patch: lines.slice(hunkStart).join("\n").trimEnd(),
      truncated: false,
    });
  }
  return patches;
}

export async function readProjectPatches(
  paseo: PaseoApi,
  agentId: string,
  rawTarget: string | null,
  paths: readonly string[],
): Promise<PatchesResult> {
  const changes = await readProjectChanges(paseo, agentId, rawTarget, paths);
  if (!changes.ok) return changes;
  return { ok: true, patches: changes.patches };
}

export async function readProjectCommits(
  paseo: PaseoApi,
  agentId: string,
  options: { refresh?: boolean; blockKey?: string | null } = {},
): Promise<CommitsResult> {
  if (isSyntheticGalleryAgent(agentId)) return demoCommits();

  if (options.blockKey) {
    const kept = await readKept<CommitsView>(keptPath(agentId, "commits", options.blockKey, ""), "commits");
    if (kept !== null) return kept;
  }

  const cwd = await resolveAgentCwd(paseo, agentId);
  if (!cwd) return demoCommits();

  return cachedCall(
    `commits:${cwd}`,
    COMMITS_TTL_MS,
    async (): Promise<CommitsResult> => {
      const gitInfo = await detectGitBranches(cwd);
      if (!gitInfo.ok) return gitInfo;

      const onBase = gitInfo.branch === gitInfo.base;
      const range = onBase ? `-n ${MAX_COMMITS}` : `${gitInfo.baseRef}..HEAD`;
      const logArgs = onBase
        ? ["log", `-n`, String(MAX_COMMITS), "--format=%H%x09%h%x09%s%x09%an%x09%at"]
        : ["log", range, "--format=%H%x09%h%x09%s%x09%an%x09%at"];
      const logRes = await runGit(cwd, logArgs);
      const commits = (logRes.ok ? logRes.stdout.split("\n") : [])
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const [sha = "", shortSha = "", subject = "", author = "", authoredAtStr = "0"] = line.split("\t");
          return {
            sha,
            shortSha,
            subject,
            author,
            authoredAt: Number(authoredAtStr) || 0,
          };
        });

      let ahead: number | null = null;
      let behind: number | null = null;
      if (!onBase) {
        const counts = await runGit(cwd, ["rev-list", "--left-right", "--count", `${gitInfo.baseRef}...HEAD`]);
        if (counts.ok) {
          const [bStr, aStr] = counts.stdout.trim().split(/\s+/);
          behind = Number(bStr) || 0;
          ahead = Number(aStr) || 0;
        }
      }

      return {
        ok: true,
        branch: gitInfo.branch,
        checkout: gitInfo.checkout,
        head: gitInfo.head,
        base: gitInfo.base,
        onBase,
        ahead,
        behind,
        commits: commits.slice(0, MAX_COMMITS),
        commitsTruncated: commits.length > MAX_COMMITS,
        takenAt: Date.now(),
        stored: false,
      };
    },
    (res) => res.ok,
    Boolean(options.refresh),
  );
}

function changesTargetKey(target: ChangesTarget): string {
  return target.kind === "commit" ? `commit:${target.sha}` : target.kind;
}

function changesRequestKey(target: ChangesTarget, filter: readonly string[] | null): string {
  return `${changesTargetKey(target)}|${JSON.stringify(filter)}`;
}

export type KeepRequest =
  | { kind: "changes"; blockKey: string; target: string | null; paths: readonly string[] | null; keep: boolean }
  | { kind: "commits"; blockKey: string; keep: boolean };

/**
 * Keeps a card's current result for its reply, or lets it go live again. A kept card shows what it
 * showed when kept, across restarts, until it is let go.
 */
export async function keepProjectView(
  paseo: PaseoApi,
  agentId: string,
  request: KeepRequest,
): Promise<ChangesResult | CommitsResult> {
  // Only a real checkout is kept: without one the cards show demo data.
  if (isSyntheticGalleryAgent(agentId) || !(await resolveAgentCwd(paseo, agentId))) {
    return failure("no-environment", "This agent has no checkout to keep changes from.");
  }
  if (request.kind === "changes") {
    const parsedTarget = parseChangesTarget(request.target);
    if (!parsedTarget.ok) return failure("invalid", parsedTarget.error);
    const parsedPaths = parsePathFilter(request.paths);
    if (!parsedPaths.ok) return failure("invalid", parsedPaths.error);
    const file = keptPath(
      agentId,
      "changes",
      request.blockKey,
      changesRequestKey(parsedTarget.value, parsedPaths.value),
    );
    if (!request.keep) {
      await removeKept(file);
      return readProjectChanges(paseo, agentId, request.target, request.paths, { refresh: true });
    }
    const live = await readProjectChanges(paseo, agentId, request.target, request.paths);
    if (!live.ok) return live;
    return (await writeKept(file, live)) ?? failure("unavailable", "These changes are too large to keep.");
  }
  const file = keptPath(agentId, "commits", request.blockKey, "");
  if (!request.keep) {
    await removeKept(file);
    return readProjectCommits(paseo, agentId, { refresh: true });
  }
  const live = await readProjectCommits(paseo, agentId);
  if (!live.ok) return live;
  return (await writeKept(file, live)) ?? failure("unavailable", "These commits are too large to keep.");
}

export async function readProjectPullRequest(
  paseo: PaseoApi,
  agentId: string,
  target: PullRequestTarget = { kind: "branch" },
  options: { refresh?: boolean } = {},
): Promise<PullRequestResult> {
  if (isSyntheticGalleryAgent(agentId)) return demoPullRequest();
  const cwd = await resolveAgentCwd(paseo, agentId);
  // A target that names its repository needs no checkout: gh reads it from anywhere.
  const named = target.kind === "number" && target.repo !== null;
  if (!cwd && target.kind === "branch") return demoPullRequest();
  if (!cwd && target.kind === "number" && target.repo === null) {
    const number = target.number;
    return failure(
      "no-environment",
      `This agent has no workspace to read pull request #${number} from; name its repository, as in "owner/repo#${number}"`,
    );
  }

  const targetKey =
    target.kind === "branch" ? "branch" : `${target.repo ?? ""}#${target.number}`;
  const cacheKey = `pr:${named ? (target.repo ?? "") : (cwd ?? "")}|${targetKey}`;

  return cachedCall(
    cacheKey,
    PR_TTL_MS,
    async (): Promise<PullRequestResult> => {
      let gitInfo: { branch: string | null; base: string } | null = null;
      if (cwd && !named) {
        const detected = await detectGitBranches(cwd);
        if (!detected.ok) return detected;
        gitInfo = detected;
      }
      const selector =
        target.kind === "branch"
          ? []
          : target.repo === null
            ? [String(target.number)]
            : [String(target.number), "--repo", target.repo];

      try {
        const { stdout } = await execFileAsync(
          "gh",
          [
            "pr",
            "view",
            ...selector,
            "--json",
            "number,title,url,state,isDraft,baseRefName,headRefName,reviewDecision,reviewRequests,mergeStateStatus,statusCheckRollup,updatedAt,autoMergeRequest",
          ],
          // A named repository is read without the workspace, which may be gone.
          { cwd: named ? undefined : (cwd ?? undefined), timeout: 10_000 },
        );
        const pr = JSON.parse(stdout) as Record<string, unknown>;
        const rawState = String(pr.state ?? "OPEN").toUpperCase();
        const state: PullRequestInfo["state"] =
          rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
        const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
        let passed = 0;
        let failed = 0;
        let pending = 0;
        for (const check of rollup) {
          if (typeof check !== "object" || check === null) continue;
          const c = check as Record<string, unknown>;
          const conclusion = String(c.conclusion ?? c.state ?? "").toUpperCase();
          if (conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED") passed++;
          else if (conclusion === "FAILURE" || conclusion === "ERROR" || conclusion === "TIMED_OUT") failed++;
          else pending++;
        }
        const total = passed + failed + pending;
        const checksState: PullRequestInfo["checks"]["state"] =
          total === 0 ? "no_checks" : failed > 0 ? "failing" : pending > 0 ? "pending" : "passing";
        const decision = String(pr.reviewDecision ?? "").toUpperCase();
        const reviewRequests = Array.isArray(pr.reviewRequests) ? pr.reviewRequests.length : 0;
        const reviewState: PullRequestInfo["review"]["state"] =
          decision === "APPROVED"
            ? "approved"
            : decision === "CHANGES_REQUESTED"
              ? "changes_requested"
              : reviewRequests > 0
                ? "review_requested"
                : decision === "REVIEW_REQUIRED"
                  ? "review_required"
                  : "none";
        const mergeStatus = String(pr.mergeStateStatus ?? "").toUpperCase();
        const mergeability: PullRequestInfo["mergeability"] =
          mergeStatus === "CLEAN" || mergeStatus === "HAS_HOOKS"
            ? "mergeable"
            : mergeStatus === "DIRTY"
              ? "conflicts"
              : mergeStatus === "BLOCKED"
                ? "blocked"
                : "unknown";
        const attention: PullRequestInfo["attention"] =
          state === "merged"
            ? "merged"
            : state === "closed"
              ? "closed"
              : state === "draft"
                ? "draft"
                : mergeability === "conflicts"
                  ? "conflicts"
                  : checksState === "failing"
                    ? "checks_failed"
                    : reviewState === "changes_requested"
                      ? "changes_requested"
                      : reviewState === "approved" && checksState === "passing"
                        ? "ready_to_merge"
                        : "review_requested";

        return {
          ok: true,
          branch: gitInfo?.branch ?? null,
          pullRequest: {
            number: Number(pr.number) || 0,
            title: String(pr.title ?? ""),
            url: String(pr.url ?? ""),
            state,
            baseRef: String(pr.baseRefName ?? gitInfo?.base ?? ""),
            headRef: String(pr.headRefName ?? gitInfo?.branch ?? ""),
            checks: { state: checksState, passed, failed, pending, total },
            review: { state: reviewState, requests: reviewRequests },
            mergeability,
            attention,
            autoMerge: Boolean(pr.autoMergeRequest),
            inMergeQueue: false,
            updatedAt: typeof pr.updatedAt === "string" ? Date.parse(pr.updatedAt) : null,
          },
          fetchedAt: Date.now(),
        };
      } catch {
        if (target.kind === "number") {
          const name = `${target.repo ?? ""}#${target.number}`;
          return failure("not-found", `gh couldn't read pull request ${name}: it may not exist, or gh isn't signed in for it`);
        }
        return {
          ok: true,
          branch: gitInfo?.branch ?? null,
          pullRequest: null,
          fetchedAt: Date.now(),
        };
      }
    },
    (res) => res.ok,
    Boolean(options.refresh),
  );
}

function mapAgentStatus(status: string): ThreadDisplayStatus {
  if (status === "running") return "active";
  if (status === "initializing") return "starting";
  if (status === "error") return "error";
  return "idle";
}

function parentAgentOf(agent: { runtimeInfo?: unknown; labels?: Record<string, string> }): string | null {
  if (agent.labels && typeof agent.labels.parentAgentId === "string") {
    return agent.labels.parentAgentId;
  }
  const rt = agent.runtimeInfo;
  if (typeof rt === "object" && rt !== null && "parentAgentId" in rt) {
    const val = (rt as { parentAgentId?: unknown }).parentAgentId;
    if (typeof val === "string") return val;
  }
  return null;
}

export async function readProjectThreads(
  paseo: PaseoApi,
  agentId: string,
  ids: readonly string[] | null,
): Promise<ThreadsResult> {
  if (isSyntheticGalleryAgent(agentId)) return demoThreads(ids);
  const cacheKey = `threads:${agentId}|${JSON.stringify(ids)}`;
  return cachedCall(
    cacheKey,
    THREADS_TTL_MS,
    async (): Promise<ThreadsResult> => {
      try {
        const { entries } = await paseo.agents.list();
        const byId = new Map(entries.map((entry) => [entry.agent.id, entry.agent]));
        const own = byId.get(agentId) ?? null;
        const allTargetAgents =
          ids === null
            ? entries
                .map((e) => e.agent)
                .filter((a) => {
                  const p = parentAgentOf(a);
                  if (p === agentId) return true;
                  return own !== null && a.workspaceId === own.workspaceId && a.id !== agentId;
                })
                .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
            : ids.map((id) => byId.get(id) ?? null);
        const truncated = ids === null && allTargetAgents.length > MAX_AUTO_THREADS;
        const targetAgents = truncated ? allTargetAgents.slice(0, MAX_AUTO_THREADS) : allTargetAgents;

        const threads: (ThreadInfo | MissingThread)[] = await Promise.all(
          targetAgents.map(async (agent, index): Promise<ThreadInfo | MissingThread> => {
            if (!agent) {
              return { found: false as const, id: ids?.[index] ?? "unknown" };
            }
            let latestText: string | null = null;
            try {
              const tl = await limitTimeline(() =>
                paseo.agents.ref(agent.id).timeline.refetch({ limit: 10 }),
              );
              for (let i = tl.entries.length - 1; i >= 0; i--) {
                const entry = tl.entries[i];
                if (entry && entry.item.type === "assistant_message") {
                  latestText = entry.item.text;
                  break;
                }
              }
            } catch {
              // Ignore timeline fetch error
            }
            const requiresAttention = Boolean(agent.requiresAttention);
            return {
              found: true as const,
              id: agent.id,
              title: agent.title?.trim() || `Agent ${agent.id.slice(0, 8)}`,
              status: mapAgentStatus(agent.status),
              needsInput: requiresAttention && agent.attentionReason === "permission",
              archived: Boolean(agent.archivedAt),
              provider: { id: agent.provider, name: agent.provider, logoUrl: null },
              model: agent.model ?? null,
              reasoning: agent.thinkingOptionId ?? null,
              updatedAt: Date.parse(agent.updatedAt) || Date.now(),
              lastMessage: lastMessage(latestText),
              pending: null,
              runningWorkers: 0,
            };
          }),
        );

        return {
          ok: true,
          mode: ids === null ? "subthreads" : "ids",
          threads,
          truncated,
          fetchedAt: Date.now(),
        };
      } catch (cause) {
        return failure("unavailable", cause instanceof Error ? cause.message : String(cause));
      }
    },
    (res) => res.ok,
  );
}

export async function readProjectEnvironments(
  paseo: PaseoApi,
  agentId: string,
  withDetails: boolean,
): Promise<EnvironmentsResult> {
  if (isSyntheticGalleryAgent(agentId)) return demoEnvironments();
  return cachedCall(
    `environments:${agentId}|${withDetails ? "1" : "0"}`,
    ENVIRONMENTS_TTL_MS,
    async (): Promise<EnvironmentsResult> => {
      try {
        const [workspacesRes, agentsRes] = await Promise.all([
          paseo.workspaces.list(),
          paseo.agents.list(),
        ]);
        const ownAgent = agentsRes.entries.find((e) => e.agent.id === agentId)?.agent ?? null;
        const ownWorkspace =
          workspacesRes.entries.find((w) => w.id === ownAgent?.workspaceId) ??
          workspacesRes.entries[0] ??
          null;
        if (!ownWorkspace) return demoEnvironments();

        const projectWorkspaces = workspacesRes.entries.filter(
          (w) => w.projectId === ownWorkspace.projectId,
        );
        const environments: EnvironmentInfo[] = await Promise.all(
          projectWorkspaces.map(async (ws): Promise<EnvironmentInfo> => {
            const wsAgents = agentsRes.entries
              .map((e) => e.agent)
              .filter((a) => a.workspaceId === ws.id);
            const threads: EnvironmentThread[] = wsAgents.slice(0, 5).map((a) => ({
              id: a.id,
              title: a.title?.trim() || `Agent ${a.id.slice(0, 8)}`,
              status: mapAgentStatus(a.status),
              needsInput: Boolean(a.requiresAttention) && a.attentionReason === "permission",
              archived: Boolean(a.archivedAt),
              subthread: parentAgentOf(a) !== null,
              activeAt: Date.parse(a.updatedAt) || Date.now(),
            }));
            const live = threads.filter((t) => !t.archived);
            const dir = ws.workspaceDirectory;
            const gitInfo = dir ? await detectGitBranches(dir) : null;
            const branch = gitInfo && gitInfo.ok ? gitInfo.branch : null;
            const base = gitInfo && gitInfo.ok ? gitInfo.base : "main";
            const detail = withDetails ? await readWorkspaceDetail(ws.id, dir) : null;
            return {
              id: ws.id,
              name: ws.title ?? ws.id,
              kind: ws.workspaceKind === "worktree" ? "managed-worktree" : "checkout",
              provider: ws.workspaceKind,
              path: dir,
              branch,
              defaultBranch: base,
              base,
              git: ws.projectKind === "git",
              life: ws.archivingAt ? "retiring" : "ready",
              current: ws.id === ownWorkspace.id,
              threads,
              threadCounts: {
                total: wsAgents.length,
                live: live.length,
                running: live.filter((t) => t.status === "active").length,
                needsInput: live.filter((t) => t.needsInput).length,
              },
              activeAt: threads[0]?.activeAt ?? null,
              updatedAt: Date.now(),
              detail,
            };
          }),
        );

        return {
          ok: true,
          environments,
          threadsTruncated: false,
          fetchedAt: Date.now(),
        };
      } catch (cause) {
        return failure("unavailable", cause instanceof Error ? cause.message : String(cause));
      }
    },
    (res) => res.ok,
  );
}

async function readWorkspaceDetail(
  workspaceId: string,
  directory: string | null,
): Promise<EnvironmentDetail> {
  if (!directory) {
    return {
      ok: true,
      id: workspaceId,
      checkout: {
        ok: false,
        reason: "missing",
        message: "Workspace directory is unavailable",
        path: null,
      },
      pull: null,
      fetchedAt: Date.now(),
    };
  }
  const gitInfo = await detectGitBranches(directory);
  if (!gitInfo.ok) {
    return {
      ok: true,
      id: workspaceId,
      checkout: { ok: false, reason: "not-git", message: gitInfo.message, path: directory },
      pull: null,
      fetchedAt: Date.now(),
    };
  }
  const statusRes = await runGit(directory, ["status", "--porcelain"]);
  const changedLines = statusRes.ok
    ? statusRes.stdout.split("\n").filter((l) => l.trim() !== "")
    : [];
  return {
    ok: true,
    id: workspaceId,
    checkout: {
      ok: true,
      branch: gitInfo.branch,
      checkout: gitInfo.checkout,
      head: gitInfo.head,
      defaultBranch: gitInfo.base,
      base: gitInfo.base,
      onBase: gitInfo.branch === gitInfo.base,
      ahead: null,
      behind: null,
      uncommitted: {
        files: changedLines.length,
        additions: 0,
        deletions: 0,
        complete: true,
      },
    },
    pull: null,
    fetchedAt: Date.now(),
  };
}

export async function readProjectEnvironment(
  paseo: PaseoApi,
  agentId: string,
  environmentId: string,
): Promise<EnvironmentDetailResult> {
  if (isSyntheticGalleryAgent(agentId) || environmentId.startsWith("env_")) {
    const demo = demoEnvironments();
    if (demo.ok) {
      const match = demo.environments.find((e) => e.id === environmentId) ?? demo.environments[0];
      if (match?.detail) return match.detail;
    }
  }
  const workspaces = await paseo.workspaces.list();
  const ws = workspaces.entries.find((w) => w.id === environmentId);
  if (!ws) return { ok: false, reason: "not-found", message: "Workspace not found" };
  return readWorkspaceDetail(ws.id, ws.workspaceDirectory);
}

export function createProjectReader(
  paseo: PaseoApi,
  agentId: string,
): (request: ProjectRequest) => Promise<ProjectResult> {
  return (request) => {
    switch (request.kind) {
      case "changes":
        return readProjectChanges(
          paseo,
          agentId,
          request.target.kind === "commit"
            ? request.target.sha
            : request.target.kind === "uncommitted"
              ? "uncommitted"
              : null,
          request.paths,
        );
      case "commits":
        return readProjectCommits(paseo, agentId);
      case "pullRequest":
        return readProjectPullRequest(paseo, agentId, request.target);
      case "threads":
        return readProjectThreads(paseo, agentId, request.ids);
      case "environments":
        return readProjectEnvironments(paseo, agentId, true);
    }
  };
}
