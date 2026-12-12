import { describe, expect, it } from "vitest";
import { compile, evaluate, initialState } from "./core";
import { lastTurnReply, REPAIR_MARKER, repairRequest } from "./fallback";

const noFiles = async () => ({ ok: false as const, error: "no files in this test" });

const LINK_SPEC = `Card("Mergeable PRs", [
  Text("Four can merge"),
  Link("https://github.com/acme/api/pull/1", "PR 1")
])`;

describe("unknown components", () => {
  it("render as an Error node and keep the rest of the block", () => {
    const { program, diagnostics } = compile(LINK_SPEC);
    expect(program).not.toBeNull();
    expect(diagnostics.map((d) => d.severity)).toEqual(["warning"]);
    const { roots, diagnostics: runtime } = evaluate(program!, initialState(program!));
    const card = roots[0];
    expect(card.type).toBe("Card");
    const children = (card.props.children as { type: string }[]).map((child) => child.type);
    expect(children).toEqual(["Text", "Error"]);
    expect(runtime[0].message).toContain("`Link` is not a component");
  });

  it("stay errors when the name is a function call that needs a value", () => {
    expect(compile(`x = 1\nCard("a", [Text(x())])`).program).toBeNull();
  });
});

describe("repairRequest", () => {
  it("lists each failing ```ui block for the agent", async () => {
    const reply = `Answer.\n\n\`\`\`ui\nCard("ok", [Text("fine")])\n\`\`\`\n\n\`\`\`ui\n${LINK_SPEC}\n\`\`\``;
    const request = await repairRequest(reply, noFiles);
    expect(request).toMatch(/^\[genui\]/);
    expect(request).toContain("Block 2:");
    expect(request).not.toContain("Block 1:");
    expect(request).toContain("`Link` is not a component");
  });

  it("is null when every block renders", async () => {
    expect(await repairRequest('```ui\nCard("ok", [Text("fine")])\n```', noFiles)).toBeNull();
    expect(await repairRequest("No UI here.", noFiles)).toBeNull();
  });
});

describe("repairRequest across messages", () => {
  const cutOff = 'Summary.\n\n```ui\nCard("Summary", [\n  Text("first line"),\n  Callout("cut of';
  const full = 'Summary.\n\n```ui\nCard("Summary", [\n  Text("first line"),\n  Callout("complete", tone: "info")\n])\n```';

  it("does not let a cut-off fence swallow the next message", async () => {
    expect(await repairRequest([cutOff, full], noFiles)).toBeNull();
  });
});

describe("lastTurnReply", () => {
  const user = (text: string) => ({ type: "user_message", text });
  const reply = (text: string) => ({ type: "assistant_message", text });
  const tool = { type: "tool_call" };

  it("returns the replies after the last user message", () => {
    expect(lastTurnReply([reply("old"), user("hi"), reply("a"), tool, reply("b")], false)).toEqual({
      repair: false,
      reply: ["a", "b"],
    });
  });

  it("asks for a longer page when a partial window has no user message", () => {
    expect(lastTurnReply([tool, reply("a"), tool], false)).toBeNull();
  });

  it("reads a window holding the whole timeline as the turn", () => {
    expect(lastTurnReply([reply("a")], true)).toEqual({ repair: false, reply: ["a"] });
  });

  it("flags a turn that answered a repair request", () => {
    expect(lastTurnReply([user(`${REPAIR_MARKER} fix`), reply("a")], false)).toEqual({ repair: true });
  });
});

