import { Icon } from "@getpaseo/plugin/client/react-native";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "../typography";
import { acceptanceVerdict, checkLabel, readAcceptance, verdictLine } from "../../shared/core/acceptance";
import { readCompare } from "../../shared/core/compare";
import {
  changeTotals,
  checkCounts,
  parseChangesTarget,
  parseCommitLimit,
  parsePathFilter,
  parsePullRequestTarget,
  parseThreadIds,
  relativeTime,
  scopeLabel,
  threadStatusLabel,
  type ChangesResult,
  type CommitsResult,
  type EnvironmentsResult,
  type PullRequestResult,
  type ThreadsResult,
} from "../../shared/core/project";
import { chainSummary, mismatchText, readProvenance } from "../../shared/core/provenance";
import { analyse, countsText as werCountsText, formatWer, readTracks } from "../../shared/core/transcript";
import { optionalText, type Props } from "../../shared/logic/values";
import { useProjectRpc } from "../loaders";
import { ErrorLine } from "../node-renderer";
import { useUiRuntime } from "../runtime";
import { LoadedImageView } from "./content";
import { Diff } from "./data";

const CHANGES_ROWS = 50;

/** Refresh, and Keep / Let go for a card in a reply. A kept card shows what it showed when kept. */
function CardActions({
  stored,
  takenAt,
  canKeep,
  busy,
  onRefresh,
  onKeep,
}: {
  stored: boolean;
  takenAt: number;
  canKeep: boolean;
  busy: boolean;
  onRefresh(): void;
  onKeep(keep: boolean): void;
}) {
  const { theme } = useUiRuntime();
  const link = { color: busy ? theme.colors.foregroundMuted : theme.colors.accent, fontSize: 12 };
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      {stored ? <Text style={muted}>Kept {relativeTime(takenAt, Date.now())}</Text> : null}
      {stored ? null : (
        <Pressable accessibilityRole="button" disabled={busy} onPress={onRefresh}>
          <Text style={link}>Refresh</Text>
        </Pressable>
      )}
      {canKeep ? (
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => onKeep(!stored)}>
          <Text style={link}>{stored ? "Show live" : "Keep"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function useKeepableCard<T extends { ok: true } | { ok: false; message: string }>(
  refreshSignal: number | undefined,
) {
  const [state, setState] = useState<T | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const refreshCount = refreshTick + (refreshSignal ?? 0);
  // Only the read a Refresh asked for skips the cache, not every later one.
  const sentRefresh = useRef(refreshCount);
  const [keepBusy, setKeepBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [keepError, setKeepError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);
  // Which request set each busy flag: a superseded request still clears the flag it set.
  const refreshOwner = useRef(0);
  const keepOwner = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRead = (load: (refresh: boolean) => Promise<T>) => {
    const reqId = ++reqIdRef.current;
    const refresh = refreshCount !== sentRefresh.current;
    sentRefresh.current = refreshCount;
    if (refresh) {
      refreshOwner.current = reqId;
      setRefreshing(true);
      setKeepError(null);
    }
    void load(refresh)
      .then((res) => {
        if (mountedRef.current && reqIdRef.current === reqId) setState(res);
      })
      .catch((cause: unknown) => {
        if (mountedRef.current && reqIdRef.current === reqId) {
          setState({
            ok: false,
            reason: "unavailable",
            message: cause instanceof Error ? cause.message : String(cause),
          } as unknown as T);
        }
      })
      .finally(() => {
        if (mountedRef.current && refreshOwner.current === reqId) setRefreshing(false);
      });
  };

  const runKeep = (save: () => Promise<T | { ok: false; message: string } | null>) => {
    const reqId = ++reqIdRef.current;
    keepOwner.current = reqId;
    setKeepBusy(true);
    setKeepError(null);
    void save()
      .then((res) => {
        if (!mountedRef.current || reqIdRef.current !== reqId || res === null) return;
        if (res.ok) setState(res);
        else setKeepError(res.message);
      })
      .catch((cause: unknown) => {
        if (mountedRef.current && reqIdRef.current === reqId) {
          setKeepError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (mountedRef.current && keepOwner.current === reqId) setKeepBusy(false);
      });
  };

  return {
    state,
    refreshCount,
    busy: keepBusy || refreshing,
    keepError,
    refresh: () => setRefreshTick((n) => n + 1),
    runRead,
    runKeep,
  };
}

export function Changes({ props }: { props: Props }) {
  const { theme, monoFont, agentId, blockKey, streaming, refreshSignal } = useUiRuntime();
  const projectRpc = useProjectRpc();
  const card = useKeepableCard<ChangesResult>(refreshSignal);
  const rawTarget = optionalText(props.target);
  const pathsKey = JSON.stringify(props.paths ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parsedPaths = useMemo(() => parsePathFilter(props.paths), [pathsKey]);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  // Keyed by the request so a new target or path filter starts collapsed again.
  const requestKey = `${rawTarget ?? ""}|${JSON.stringify(parsedPaths.ok ? parsedPaths.value : null)}`;
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const showAll = expandedFor === requestKey;

  useEffect(() => {
    if (streaming) return;
    const parsedTarget = parseChangesTarget(rawTarget);
    if (!parsedTarget.ok || !parsedPaths.ok) return;
    card.runRead((refresh) =>
      projectRpc.changes({
        agentId: agentId ?? "gallery",
        target: rawTarget,
        paths: parsedPaths.value ? [...parsedPaths.value] : null,
        blockKey,
        refresh,
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, blockKey, parsedPaths, projectRpc, rawTarget, card.refreshCount, streaming]);

  const keepChanges = (keep: boolean) => {
    if (blockKey === null || agentId === null || !parsedPaths.ok) return;
    card.runKeep(async () => {
      const res = await projectRpc.keep({
        kind: "changes",
        agentId,
        blockKey,
        target: rawTarget,
        paths: parsedPaths.value ? [...parsedPaths.value] : null,
        keep,
      });
      if (!res.ok) return res;
      return "files" in res ? res : null;
    });
  };

  if (!parsedPaths.ok) return <ErrorLine message={parsedPaths.error} />;
  if (card.state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Reading changes…</Text>
      </View>
    );
  }
  if (!card.state.ok) return <ErrorLine message={card.state.message} />;
  const state = card.state;

  const totals = changeTotals(state.files);
  const patchByPath = new Map(state.patches.map((p) => [p.path, p]));
  const shownFiles = showAll ? state.files : state.files.slice(0, CHANGES_ROWS);
  const hiddenFiles = state.files.length - shownFiles.length;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
          {scopeLabel(state.scope)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: monoFont }}>
            {totals.files} files ·{" "}
            <Text style={{ color: theme.colors.statusSuccess }}>+{totals.additions}</Text>{" "}
            <Text style={{ color: theme.colors.statusDanger }}>−{totals.deletions}</Text>
          </Text>
          <CardActions
            stored={state.stored}
            takenAt={state.takenAt}
            canKeep={blockKey !== null && agentId !== null}
            busy={card.busy}
            onRefresh={card.refresh}
            onKeep={keepChanges}
          />
        </View>
      </View>
      {card.keepError !== null ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12, paddingHorizontal: 10, paddingTop: 6 }}>
          {card.keepError}
        </Text>
      ) : null}
      {shownFiles.map((file, idx) => {
        const patch = patchByPath.get(file.path);
        const isOpen = expandedFile === file.path;
        return (
          <View
            key={file.path}
            style={{
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <Pressable
              onPress={() => setExpandedFile(isOpen ? null : file.path)}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                paddingHorizontal: 10,
                paddingVertical: 7,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontFamily: monoFont, fontSize: 12, flex: 1 }}>
                {file.path}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontFamily: monoFont, fontSize: 12 }}>
                <Text style={{ color: theme.colors.statusSuccess }}>+{file.additions}</Text>{" "}
                <Text style={{ color: theme.colors.statusDanger }}>−{file.deletions}</Text>
              </Text>
            </Pressable>
            {isOpen && patch && !patch.truncated ? (
              <View style={{ paddingHorizontal: 10, paddingBottom: 8 }}>
                <Diff props={{ patch: patch.patch }} />
              </View>
            ) : isOpen &&
              file.diff === "inline" &&
              (patch?.truncated ||
                (state.stored && state.patches.length === 0 && file.additions + file.deletions > 0)) ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingHorizontal: 10, paddingBottom: 8 }}>
                {patch?.truncated
                  ? "This diff is too large, or git couldn't produce it in time."
                  : "This diff wasn't kept with the card."}
              </Text>
            ) : null}
          </View>
        );
      })}
      {hiddenFiles > 0 ? (
        <Pressable
          onPress={() => setExpandedFor(requestKey)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Show {hiddenFiles} more file{hiddenFiles === 1 ? "" : "s"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Commits({ props }: { props: Props }) {
  const { theme, monoFont, agentId, blockKey, streaming, refreshSignal } = useUiRuntime();
  const projectRpc = useProjectRpc();
  const limitParsed = parseCommitLimit(props.limit);
  const card = useKeepableCard<CommitsResult>(refreshSignal);

  useEffect(() => {
    if (streaming || !limitParsed.ok) return;
    card.runRead((refresh) => projectRpc.commits({ agentId: agentId ?? "gallery", blockKey, refresh }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, blockKey, limitParsed.ok, projectRpc, card.refreshCount, streaming]);

  const keepCommits = (keep: boolean) => {
    if (blockKey === null || agentId === null) return;
    card.runKeep(async () => {
      const res = await projectRpc.keep({ kind: "commits", agentId, blockKey, keep });
      if (!res.ok) return res;
      return "commits" in res ? res : null;
    });
  };

  if (!limitParsed.ok) return <ErrorLine message={limitParsed.error} />;
  if (card.state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Reading commits…</Text>
      </View>
    );
  }
  if (!card.state.ok) return <ErrorLine message={card.state.message} />;
  const state = card.state;

  const commits = limitParsed.value ? state.commits.slice(0, limitParsed.value) : state.commits;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
          {state.branch ?? "HEAD"} vs {state.base}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {commits.length} commit{commits.length === 1 ? "" : "s"}
          </Text>
          <CardActions
            stored={state.stored}
            takenAt={state.takenAt}
            canKeep={blockKey !== null && agentId !== null}
            busy={card.busy}
            onRefresh={card.refresh}
            onKeep={keepCommits}
          />
        </View>
      </View>
      {card.keepError !== null ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12, paddingHorizontal: 10, paddingTop: 6 }}>
          {card.keepError}
        </Text>
      ) : null}
      {commits.map((c, idx) => (
        <View
          key={c.sha}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontFamily: monoFont, fontSize: 12 }}>
            {c.shortSha}
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12.5, flex: 1 }}>
            {c.subject}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{c.author}</Text>
        </View>
      ))}
    </View>
  );
}

export function PullRequest({ props }: { props: Props }) {
  const { theme, agentId, streaming, refreshSignal } = useUiRuntime();
  const projectRpc = useProjectRpc();
  const rawTarget = optionalText(props.target);
  const parsedTarget = parsePullRequestTarget(rawTarget);
  const [state, setState] = useState<PullRequestResult | null>(null);

  // A new agent or target starts from "Reading…"; a refresh keeps the card until the answer arrives.
  const requestKey = `${agentId ?? ""}|${rawTarget ?? ""}`;
  const shownFor = useRef(requestKey);
  const sentRefresh = useRef(refreshSignal ?? 0);

  useEffect(() => {
    if (streaming || !parsePullRequestTarget(rawTarget).ok) return;
    let live = true;
    if (shownFor.current !== requestKey) {
      shownFor.current = requestKey;
      setState(null);
    }
    const refresh = (refreshSignal ?? 0) !== sentRefresh.current;
    sentRefresh.current = refreshSignal ?? 0;
    void projectRpc
      .pullRequest({ agentId: agentId ?? "gallery", target: rawTarget, refresh })
      .then((res) => {
        if (live) setState(res);
      })
      .catch((cause: unknown) => {
        if (live) {
          setState({
            ok: false,
            reason: "unavailable",
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
      });
    return () => {
      live = false;
    };
  }, [agentId, projectRpc, rawTarget, refreshSignal, requestKey, streaming]);

  if (!parsedTarget.ok) return <ErrorLine message={parsedTarget.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Reading pull request…</Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;
  if (!state.pullRequest) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          No open pull request for {state.branch ?? "this branch"}
        </Text>
      </View>
    );
  }

  const pr = state.pullRequest;
  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <ExternalLink href={pr.url}>
          <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: "600" }}>
            #{pr.number} {pr.title}
          </Text>
        </ExternalLink>
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 11.5, fontWeight: "600" }}>
          {pr.state}
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {pr.headRef} → {pr.baseRef} · Checks: {checkCounts(pr.checks)} · Review: {pr.review.state}
      </Text>
    </View>
  );
}

export function Threads({ props }: { props: Props }) {
  const { theme, agentId, streaming } = useUiRuntime();
  const projectRpc = useProjectRpc();
  const idsKey = JSON.stringify(props.ids ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parsedIds = useMemo(() => parseThreadIds(props.ids), [idsKey]);
  const [state, setState] = useState<ThreadsResult | null>(null);

  useEffect(() => {
    if (streaming || !parsedIds.ok) return;
    let live = true;
    void projectRpc
      .threads({
        agentId: agentId ?? "gallery",
        ids: parsedIds.value ? [...parsedIds.value] : null,
      })
      .then((res) => {
        if (live) setState(res);
      });
    return () => {
      live = false;
    };
  }, [agentId, parsedIds, projectRpc, streaming]);

  if (!parsedIds.ok) return <ErrorLine message={parsedIds.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Reading threads…</Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  return (
    <View style={{ gap: 6 }}>
      {state.threads.map((t) =>
        t.found ? (
          <View
            key={t.id}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                {t.title}
              </Text>
              <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>
                {threadStatusLabel(t)}
              </Text>
            </View>
            {t.lastMessage ? (
              <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t.lastMessage.text}
              </Text>
            ) : null}
          </View>
        ) : (
          <ErrorLine key={t.id} message={`Thread ${t.id} not found`} />
        ),
      )}
    </View>
  );
}

export function Environments() {
  const { theme, monoFont, agentId, streaming } = useUiRuntime();
  const projectRpc = useProjectRpc();
  const [state, setState] = useState<EnvironmentsResult | null>(null);

  useEffect(() => {
    if (streaming) return;
    let live = true;
    void projectRpc.environments({ agentId: agentId ?? "gallery" }).then((res) => {
      if (live) setState(res);
    });
    return () => {
      live = false;
    };
  }, [agentId, projectRpc, streaming]);

  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Reading environments…</Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  return (
    <View style={{ gap: 6 }}>
      {state.environments.map((env) => (
        <View
          key={env.id}
          style={{
            borderRadius: 8,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: 10,
            gap: 4,
          }}
        >
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {env.name ?? env.id} {env.branch ? `(${env.branch})` : ""}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
              {env.kind} · {env.threadCounts.live} active
            </Text>
          </View>
          {env.path ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontFamily: monoFont, fontSize: 11.5 }}>
              {env.path}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function Acceptance({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const parsed = useMemo(
    () => readAcceptance(props.criteria, props.columns),
    [props.criteria, props.columns],
  );
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;
  const verdict = acceptanceVerdict(report);

  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {verdictLine(verdict)}
        </Text>
      </View>
      <View
        style={{
          borderRadius: 8,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          overflow: "hidden",
        }}
      >
        {report.criteria.map((crit, idx) => (
          <View
            key={idx}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
              gap: 4,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
              {crit.name}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(crit.cells ?? [crit.own]).map((chk, cIdx) => {
                const color =
                  chk.status === "passed"
                    ? theme.colors.statusSuccess
                    : chk.status === "failed"
                      ? theme.colors.statusDanger
                      : chk.status === "claimed" || chk.status === "blocked"
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted;
                return (
                  <Text key={cIdx} style={{ color, fontSize: 11.5 }}>
                    {report.columns[cIdx] ? `${report.columns[cIdx]}: ` : ""}
                    {checkLabel(chk)}
                  </Text>
                );
              })}
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

export function Compare({ props }: { props: Props }) {
  const { theme, compact } = useUiRuntime();
  const parsed = useMemo(() => readCompare(props.images), [props.images]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { images } = parsed;

  return (
    <View style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
      {images.map((img, idx) => (
        <View
          key={idx}
          style={{
            flex: 1,
            borderRadius: 8,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: 8,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {img.label}
          </Text>
          <LoadedImageView src={img.src} alt={img.label} height={180} />
        </View>
      ))}
    </View>
  );
}

export function Transcript({ props }: { props: Props }) {
  const { theme, loadAudio, playAudio } = useUiRuntime();
  const parsed = useMemo(() => readTracks(props.tracks), [props.tracks]);
  const audioPath = optionalText(props.audio);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const analysis = useMemo(() => analyse(parsed.tracks), [parsed.tracks]);

  return (
    <View style={{ gap: 8 }}>
      {audioPath && loadAudio && playAudio ? (
        <Pressable
          onPress={() => {
            void loadAudio(audioPath).then((res) => {
              if (res.ok) void playAudio(res.url);
            });
          }}
          style={{
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Icon name="Play" size={12} color={theme.colors.accentForeground} />
          <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
            Play recording
          </Text>
        </Pressable>
      ) : null}
      {parsed.tracks.map((track, idx) => {
        const comp = idx > 0 && analysis ? analysis.comparisons[idx - 1] : null;
        return (
          <View
            key={idx}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                {track.name}
              </Text>
              {comp ? (
                <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>
                  {comp.wer !== null ? `WER ${formatWer(comp.wer)} · ` : ""}
                  {werCountsText(comp.counts)}
                </Text>
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>Reference</Text>
              )}
            </View>
            <Text selectable style={{ color: theme.colors.foreground, fontSize: 12.5, lineHeight: 19 }}>
              {track.words.map((w) => w.text).join(" ")}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function Provenance({ props }: { props: Props }) {
  const { theme, monoFont } = useUiRuntime();
  const parsed = useMemo(
    () => readProvenance(props.stages, props.expected),
    [props.stages, props.expected],
  );
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { provenance } = parsed;

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
        {chainSummary(provenance)}
      </Text>
      {provenance.mismatches.map((m, idx) => (
        <View
          key={idx}
          style={{
            padding: 8,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.statusDanger,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {mismatchText(provenance.stages, m)}
          </Text>
        </View>
      ))}
      <View style={{ gap: 6 }}>
        {provenance.stages.map((stage, idx) => (
          <View
            key={idx}
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {idx + 1}. {stage.name}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{stage.status}</Text>
            </View>
            {stage.facts.length > 0 ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontFamily: monoFont }}>
                {stage.facts.map((f) => `${f.key}: ${f.value}`).join(" · ")}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
}
