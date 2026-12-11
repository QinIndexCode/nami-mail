import type { VerificationMailNotice } from "@nami/agent-contracts";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { request } from "../api";

export function verificationNoticeKey(notice: VerificationMailNotice): string {
  return JSON.stringify([notice.messageId, notice.mailbox, notice.uid, notice.uidValidity, notice.incarnation]);
}

export function useVerificationMailNotices(enabled: boolean) {
  const [notices, setNotices] = useState<VerificationMailNotice[]>([]);
  const dismissed = useRef(new Map<string, number>());
  const [revision, incrementRevision] = useReducer((value: number) => value + 1, 0);
  const refresh = useCallback(() => { if (enabled) incrementRevision(); }, [enabled]);
  const dismiss = useCallback((notice: VerificationMailNotice) => {
    const key = verificationNoticeKey(notice);
    dismissed.current.set(key, notice.expiresAt);
    setNotices((items) => items.filter((item) => verificationNoticeKey(item) !== key));
  }, []);

  useEffect(() => {
    if (!enabled) {
      setNotices([]);
      return;
    }
    const controller = new AbortController();
    void request<{ items: VerificationMailNotice[] }>("/api/mail/verification-notices", { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        const now = Date.now();
        for (const [id, expiresAt] of dismissed.current) {
          if (expiresAt <= now) dismissed.current.delete(id);
        }
        setNotices(items.filter((item) => item.expiresAt > now && !dismissed.current.has(verificationNoticeKey(item))));
      })
      .catch(() => { /* The next sync notification or poll retries the read. */ });
    return () => controller.abort();
  }, [enabled, revision]);

  const expiry = Math.min(...notices.map((notice) => notice.expiresAt));
  useEffect(() => {
    if (!enabled || !Number.isFinite(expiry)) return;
    const timer = window.setTimeout(() => {
      setNotices((items) => items.filter((item) => item.expiresAt > Date.now()));
    }, Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [enabled, expiry]);

  return { notices: enabled ? notices : [], dismiss, refresh };
}
