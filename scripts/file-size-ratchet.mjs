/**
 * Executable monolith ratchet (second batch): every entry is a file that was
 * already >= 700 lines when the ratchet was introduced.
 *
 * The number is the **measured physical line count**, using ESLint's `max-lines`
 * ruler: split on newlines; a final line without a trailing newline still counts.
 * Four files (auto-reply.ts / useAgentSession.ts / CalendarDialog.tsx /
 * ComposeModal.tsx) end without a newline, so `wc -l` reports one fewer for them;
 * always trust ESLint's number.
 *
 * This array is the single record shared by two consumers:
 *   - eslint.config.mjs enforces `max-lines` at the recorded number;
 *   - scripts/tests/file-size-ratchet.test.mjs requires actual === recorded.
 *
 * That equality is the policy: growing a frozen file fails the test, so the PR
 * must split it instead. Shrinking one also fails until this table is lowered in
 * the same PR, which keeps the ratchet tight instead of silently granting
 * headroom for later regrowth. Raising a number is therefore an explicit,
 * reviewable change to this file, not an incidental edit.
 *
 * New modules extracted from a frozen file are not listed; their own growth is
 * governed by review and by the architectural tests that own their boundary.
 */
export const monolithRatchets = [
  ["apps/server/src/agent/run-engine.ts", 1708],
  ["apps/server/src/agent-rag-worker.ts", 1486],
  ["apps/server/src/sync.ts", 1187],
  ["apps/server/src/agent/mail-tools.ts", 1015],
  ["apps/server/src/sync-moves.ts", 665],
  ["apps/server/src/routes/messages.ts", 928],
  ["apps/server/src/agent/auto-reply.ts", 849],
  ["apps/server/src/db.ts", 188],
  ["apps/server/src/agent/schema.ts", 644],
  ["apps/server/src/agent/sqlite-mail-application-service.ts", 762],
  ["apps/server/src/outbox.ts", 804],
  ["apps/server/src/agent/openai-compatible-provider.ts", 472],
  ["apps/web/src/AddAccountModal.tsx", 1868],
  ["apps/web/src/SettingsModal.tsx", 1032],
  ["apps/web/src/demoProviderCatalog.ts", 1103],
  ["apps/web/src/agent/useAgentSession.ts", 1037],
  ["apps/web/src/CalendarDialog.tsx", 971],
  ["apps/web/src/api.ts", 843],
  ["apps/web/src/ComposeModal.tsx", 686],
  ["apps/desktop/src/desktop-smoke.mts", 1325],
  ["apps/desktop/src/agent/cli.mts", 901],
  ["apps/desktop/src/agent/desktop-broker.mts", 899],
];
