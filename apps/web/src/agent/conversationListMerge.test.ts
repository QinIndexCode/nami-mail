import { describe, expect, it } from "vitest";
import type { AgentConversationSummary } from "../agentTypes";
import { mergeConversationList } from "./conversationListMerge";

function row(id: string, updatedAt: string): AgentConversationSummary {
  return { id, title: id, preview: "", updatedAt };
}

describe("mergeConversationList", () => {
  it("drops stale local-only rows on authoritative reconcile even when newer than newestServer", () => {
    const merged = mergeConversationList({
      current: [row("deleted-new", "2026-12-26T10:05:00Z"), row("kept-old", "2026-12-26T10:01:00Z")],
      serverItems: [row("kept-old", "2026-12-26T10:01:00Z")],
      pendingDeleteIds: new Set(),
      createdThisSession: new Set(),
      query: "",
      authoritative: true,
    });
    expect(merged.map((item) => item.id)).toEqual(["kept-old"]);
  });

  it("drops all stale rows on authoritative reconcile when serverItems is empty", () => {
    const merged = mergeConversationList({
      current: [row("d1", "2026-12-26T10:05:00Z"), row("d2", "2026-12-26T10:04:00Z")],
      serverItems: [],
      pendingDeleteIds: new Set(),
      createdThisSession: new Set(),
      query: "",
      authoritative: true,
    });
    expect(merged).toEqual([]);
  });

  it("keeps createdThisSession rows and still filters pendingDeleteIds on authoritative reconcile", () => {
    const merged = mergeConversationList({
      current: [
        row("stale-deleted", "2026-12-26T10:05:00Z"),
        row("just-created", "2026-12-26T10:04:00Z"),
        row("deleting-now", "2026-12-26T10:03:00Z"),
      ],
      serverItems: [
        row("deleting-now", "2026-12-26T10:03:00Z"),
        row("existing", "2026-12-26T10:01:00Z"),
      ],
      pendingDeleteIds: new Set(["deleting-now"]),
      createdThisSession: new Set(["just-created"]),
      query: "",
      authoritative: true,
    });
    expect(merged.map((item) => item.id)).toEqual(["just-created", "existing"]);
  });

  it("preserves default non-authoritative freshEnough behavior when authoritative is omitted", () => {
    const merged = mergeConversationList({
      current: [row("local-fresh", "2026-12-26T10:05:00Z")],
      serverItems: [row("server-older", "2026-12-26T10:01:00Z")],
      pendingDeleteIds: new Set(),
      createdThisSession: new Set(),
      query: "",
    });
    expect(merged.map((item) => item.id)).toEqual(["local-fresh", "server-older"]);
  });
});
