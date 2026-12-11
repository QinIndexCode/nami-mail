import { useCallback, useEffect, useState } from "react";
import {
  useRealtimeSync,
  type RealtimeConnectionState,
  type RealtimeSyncOptions,
  type TaskProgressPayload,
  type TaskSettledPayload,
} from "../realtimeSync";
import { useCloudSyncTasks, type CloudSyncTasks } from "./useCloudSyncTasks";
import { useVerificationMailNotices } from "./useVerificationMailNotices";

type AppRealtimeSyncOptions = Omit<RealtimeSyncOptions, "onTaskSettled" | "onTaskProgress" | "onMailChanged" | "onVerificationMailChanged">;

/**
 * The shell's binding of the push stream to its own consequences.
 *
 * A settled task means the target state the server committed at acceptance is
 * now the provider's too, so the mailbox refreshes instead of waiting for the
 * poll; a mail-changed frame is a write from outside this renderer (the Agent)
 * that has no optimistic state here, so a refresh is the only way it becomes
 * visible before the fallback poll. Both re-read the open conversation in case
 * a member was one of the rows that changed, which is why the tick lives here
 * rather than beside the thread panel.
 *
 * Both refresh triggers go through the shell's one visibility-gated entry
 * point (refreshMailbox). A hidden window defers its mailbox snapshot, and the
 * gate already coalesces the per-task burst a batch settlement produces.
 *
 * The cloud-sync list is composed here for the same reason: it reads the two
 * task frames, and this hook already owns the shell's one subscription to them.
 * A page could not mount a second `useRealtimeSync` to get its own — the stream
 * is one connection per shell — so the panel's list is fed from this routing
 * point, after the refresh each frame also triggers.
 */
export function useAppRealtimeSync(options: AppRealtimeSyncOptions): {
  connectionState: RealtimeConnectionState;
  reconnect: () => void;
  threadRefreshTick: number;
  cloudSync: CloudSyncTasks;
  verificationMail: ReturnType<typeof useVerificationMailNotices>;
} {
  const { onRefresh: refreshMailbox } = options;
  const verificationMail = useVerificationMailNotices(options.enabled);
  const { refresh: refreshVerificationMail } = verificationMail;
  const onRefresh = useCallback(() => {
    refreshMailbox();
    refreshVerificationMail();
  }, [refreshMailbox, refreshVerificationMail]);
  const [threadRefreshTick, setThreadRefreshTick] = useState(0);
  const bumpThreadRefresh = useCallback(() => setThreadRefreshTick((value) => value + 1), []);
  const cloudSync = useCloudSyncTasks(options.enabled);
  const { applyProgress, applySettled } = cloudSync;
  const onTaskProgress = useCallback((progress: TaskProgressPayload) => {
    applyProgress(progress);
  }, [applyProgress]);
  const onTaskSettled = useCallback((settled: TaskSettledPayload) => {
    bumpThreadRefresh();
    onRefresh();
    applySettled(settled);
  }, [bumpThreadRefresh, onRefresh, applySettled]);
  const onMailChanged = useCallback(() => {
    bumpThreadRefresh();
    onRefresh();
  }, [bumpThreadRefresh, onRefresh]);
  const handle = useRealtimeSync({ ...options, onRefresh, onVerificationMailChanged: refreshVerificationMail, onTaskProgress, onTaskSettled, onMailChanged });
  useEffect(() => {
    if (!options.enabled) return;
    if (handle.connectionState === "live") {
      refreshVerificationMail();
      return;
    }
    // The local feed stays available when the user disables push or the stream reconnects.
    const timer = window.setInterval(refreshVerificationMail, 15_000);
    return () => window.clearInterval(timer);
  }, [handle.connectionState, options.enabled, refreshVerificationMail]);
  return { ...handle, threadRefreshTick, cloudSync, verificationMail };
}
