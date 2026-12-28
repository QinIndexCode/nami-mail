import { ApiError } from "../api";
import type { AgentConversation } from "../agentTypes";

export function initialRestoreCandidates(
  lastActiveId: string | null,
  conversationIds: readonly string[],
  initialNewConversation: boolean,
): string[] {
  if (initialNewConversation) return [];
  const seen = new Set<string>();
  const candidates: string[] = [];
  if (lastActiveId) {
    seen.add(lastActiveId);
    candidates.push(lastActiveId);
  }
  for (const id of conversationIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    candidates.push(id);
  }
  return candidates;
}

export async function restoreFirstAvailableConversation({
  candidates,
  fetchConversation,
  isCurrent,
  clearLastActive,
}: {
  candidates: readonly string[];
  fetchConversation: (id: string) => Promise<AgentConversation>;
  isCurrent: () => boolean;
  clearLastActive: () => void;
}): Promise<AgentConversation | null> {
  for (const id of candidates) {
    try {
      const conversation = await fetchConversation(id);
      if (!isCurrent()) return null;
      return conversation;
    } catch (error) {
      if (!isCurrent()) return null;
      if (error instanceof ApiError && error.status === 404) continue;
      throw error;
    }
  }
  if (isCurrent()) clearLastActive();
  return null;
}
