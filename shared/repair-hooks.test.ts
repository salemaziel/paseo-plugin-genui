import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { REPAIR_MARKER } from "./fallback";
import { genuiSettings } from "./settings";

const broken = '\`\`\`ui\nUnknownComponent()\n\`\`\`';

function entry(seq: number, type: string, text = "") {
  return { seqStart: seq, seqEnd: seq, item: { type, text } };
}

function setup(before: ReturnType<typeof entry>[], after: ReturnType<typeof entry>[]) {
  let timeline = before;
  const refetch = vi.fn(async ({ limit }: { limit: number }) => ({ entries: timeline.slice(-limit) }));
  const send = vi.fn();
  const context = { paseo: { agents: { ref: () => ({ timeline: { refetch }, send }) } } };
  const event = { agent: { id: "agent" }, outcome: { kind: "completed" } };
  type Handler = (input: typeof event, pluginContext: typeof context) => void | Promise<void>;
  const handlers = new Map<string, Handler>();
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: genuiSettings.schema.parse({}) }),
      subscribe: () => () => undefined,
    }),
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    before: () => () => undefined,
    handle: () => undefined,
  } as unknown as PluginServerContext);

  return {
    refetch,
    send,
    async finish() {
      try {
        await handlers.get("agent.turn_started")!(event, context);
        timeline = after;
        await handlers.get("agent.turn_ended")!(event, context);
      } finally {
        cleanup();
      }
    },
  };
}

describe("automatic repair timeline reads", () => {
  it("checks a short queued turn without repairing a previous reply", async () => {
    const before = [entry(1, "user_message", "Earlier prompt"), entry(2, "assistant_message", broken)];
    const run = setup(before, [...before, entry(3, "assistant_message", "Current reply")]);
    await run.finish();

    expect(run.refetch.mock.calls.map(([page]) => page.limit)).toEqual([1, 10]);
    expect(run.send).not.toHaveBeenCalled();
  });

  it("expands the page when the short read omits the turn boundary", async () => {
    const before = [entry(1, "user_message", "Prompt")];
    const after = [
      ...before,
      entry(2, "assistant_message", broken),
      ...Array.from({ length: 10 }, (_, i) => entry(i + 3, "tool_call")),
    ];
    const run = setup(before, after);
    await run.finish();

    expect(run.refetch.mock.calls.map(([page]) => page.limit)).toEqual([1, 10, 40]);
    expect(run.send).toHaveBeenCalledWith(expect.stringContaining(REPAIR_MARKER));
  });

  it("does not send a second repair request", async () => {
    const before = [entry(1, "user_message", REPAIR_MARKER + " Repair the previous block")];
    const run = setup(before, [...before, entry(2, "assistant_message", broken)]);
    await run.finish();

    expect(run.send).not.toHaveBeenCalled();
  });
});
