import { useAgent, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Changes, Commits, PullRequest } from "./components/project";
import { UiRuntimeContext, useTypography, type UiRuntime } from "./runtime";
import { Text, TypographyProvider } from "./typography";

const NO_PROPS = {};

/**
 * The agent's branch, commits, changed files and pull request, read when the panel opens, when the
 * agent finishes a turn, and on Refresh. Nothing polls in between.
 */
export function ProjectStatusPanel(props: PluginAgentPanelProps) {
  const agentId = props.params.agentId;
  const { theme } = props;
  const typography = useTypography(theme, props.layout.platform);
  const status = useAgent(agentId, (agent) => agent.status);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const previousStatus = useRef({ agentId, status });

  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = { agentId, status };
    if (previous.agentId === agentId && previous.status === "running" && status !== "running") {
      setRefreshSignal((n) => n + 1);
    }
  }, [agentId, status]);

  const runtime = useMemo<UiRuntime>(
    () => ({
      setValue: () => undefined,
      run: async () => undefined,
      openFile: null,
      loadImage: null,
      readText: null,
      loadAudio: null,
      playAudio: null,
      answer: null,
      dismiss: () => undefined,
      queue: [],
      setQueued: () => undefined,
      queued: () => null,
      superseded: false,
      streaming: false,
      agentId,
      // Not a reply, so nothing here can be kept.
      blockKey: null,
      refreshSignal,
      theme,
      monoFont: typography.monoFont,
      typography,
      compact: props.layout.compact,
      platform: props.layout.platform,
    }),
    [agentId, props.layout.compact, props.layout.platform, refreshSignal, theme, typography],
  );

  return (
    <TypographyProvider value={typography}>
      <UiRuntimeContext.Provider value={runtime}>
        <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}>Project status</Text>
            <Pressable accessibilityRole="button" onPress={() => setRefreshSignal((n) => n + 1)}>
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>Refresh all</Text>
            </Pressable>
          </View>
          <PullRequest props={NO_PROPS} />
          <Commits props={NO_PROPS} />
          <Changes props={NO_PROPS} />
        </ScrollView>
      </UiRuntimeContext.Provider>
    </TypographyProvider>
  );
}
