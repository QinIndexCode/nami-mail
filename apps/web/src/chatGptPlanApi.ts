import type {
  ChatGptPlanAttempt,
  ChatGptPlanConnectStart,
  ChatGptPlanCredentialList,
  ChatGptPlanCredentialSummary,
} from "./agentTypes";

type RequestFn = <T>(path: string, init?: RequestInit) => Promise<T>;

/**
 * ChatGPT plan account endpoints live here so `api.ts` stays inside its
 * file-size ratchet. The factory takes `request` explicitly: the module does not
 * import back from `api.ts`, so the request layer remains acyclic.
 *
 * The settings surface is hidden until these credentials are wired into the
 * provider layer; see the PR #262 review for the enforcement boundary.
 */
export function createChatGptPlanApi(request: RequestFn) {
  return {
    chatGptPlanCredentials: () => request<ChatGptPlanCredentialList>("/api/agent/chatgpt-plan/credentials"),
    startChatGptPlanConnect: (credentialId?: string) =>
      request<ChatGptPlanConnectStart>("/api/agent/chatgpt-plan/connect/start", {
        method: "POST",
        body: JSON.stringify(credentialId ? { credentialId } : {}),
      }),
    chatGptPlanAttempt: (attemptId: string) =>
      request<{ ok: true; attempt: ChatGptPlanAttempt }>(`/api/agent/chatgpt-plan/attempts/${encodeURIComponent(attemptId)}`),
    setChatGptPlanConsent: (credentialId: string, enabled: boolean) =>
      request<{ ok: true; item: ChatGptPlanCredentialSummary }>(`/api/agent/chatgpt-plan/credentials/${encodeURIComponent(credentialId)}/consent`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      }),
    disconnectChatGptPlan: (credentialId: string) =>
      request<{ ok: true; revokedRemote: boolean; item?: ChatGptPlanCredentialSummary }>(`/api/agent/chatgpt-plan/credentials/${encodeURIComponent(credentialId)}/disconnect`, {
        method: "POST",
      }),
    deleteQuarantinedChatGptPlan: (credentialId: string) =>
      request<{ ok: true }>(`/api/agent/chatgpt-plan/credentials/${encodeURIComponent(credentialId)}`, {
        method: "DELETE",
      }),
  };
}
