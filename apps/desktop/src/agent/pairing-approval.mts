import { createHash, randomUUID } from "node:crypto";
import { externalPairingConfirmationPrefix, type ExternalPairingPrompt } from "@nami/agent-contracts";
import type { ServerBridgeHandle } from "../server-bridge.mjs";
import {
  DesktopClientProfileStore,
  clientProfilesPath,
  pairingRequestDeadline,
  readPairingRequest,
  writePairingOutcome,
  type BrokerClientProfile,
  type PairingFailure,
  type PairingOutcome,
  type PairingProfileStorage,
  type PairingRequest,
} from "./broker-state.mjs";
import type { AgentConfirmationDecision } from "./confirmation-ipc.mjs";
import type { DesktopAgentBrokerHost } from "./desktop-broker.mjs";

type PairingService = Pick<ServerBridgeHandle, "listExternalPairingAccountIds" | "readSettings">;
type PairingBroker = Pick<DesktopAgentBrokerHost, "createReadOnlyPairing" | "revokeReadOnlyPairing"> & {
  getDiscovery: () => Pick<NonNullable<ReturnType<DesktopAgentBrokerHost["getDiscovery"]>>, "hostId" | "hostPublicKeyPem"> | undefined;
};
type PairingReview = Pick<ExternalPairingPrompt, "accountIds" | "accessLevels">;
type PairingDecision = Omit<PairingOutcome, "schemaVersion" | "requestId" | "completedAt" | "status"> & {
  status: Exclude<PairingOutcome["status"], "committing">;
};

type Options = {
  getUserDataPath: () => string;
  profileStorage: PairingProfileStorage;
  waitForBoot: () => Promise<void> | undefined;
  restoreWindow: () => Promise<boolean>;
  getService: () => PairingService | undefined;
  getBroker: () => PairingBroker | undefined;
  restoreBroker: () => Promise<void>;
  onPromptChanged: (prompt: ExternalPairingPrompt | null) => void;
  onPairingsChanged: () => void;
};

type PendingPairing = {
  root: string;
  request: PairingRequest;
  prompt: ExternalPairingPrompt;
  expiresAt: number;
  deciding: boolean;
  committing: boolean;
  release: () => void;
  timer: ReturnType<typeof setTimeout>;
};

async function readReview(service: PairingService, operation: PairingRequest["operation"]): Promise<PairingReview> {
  const [settings, accountIds] = await Promise.all([
    service.readSettings(),
    operation === "pair" ? service.listExternalPairingAccountIds() : [],
  ]);
  return {
    accountIds,
    accessLevels: { cli: settings.agentCliAccessLevel, mcp: settings.agentMcpAccessLevel },
  };
}

function sameReview(previous: PairingReview, current: PairingReview): boolean {
  return previous.accessLevels.cli === current.accessLevels.cli
    && previous.accessLevels.mcp === current.accessLevels.mcp
    && previous.accountIds.length === current.accountIds.length
    && previous.accountIds.every((id, index) => id === current.accountIds[index]);
}

function matchesProfile(request: PairingRequest, profile: BrokerClientProfile | undefined): profile is BrokerClientProfile {
  return Boolean(profile && profile.clientId === request.clientId && profile.publicKeyPem === request.clientPublicKeyPem);
}

function noAccounts(prompt: ExternalPairingPrompt): boolean {
  return prompt.operation === "pair" && prompt.accountIds.length === 0;
}

function newConfirmationId(): string {
  return `${externalPairingConfirmationPrefix}${randomUUID()}`;
}

/** Owns the pending desktop approval and the outcome read by the CLI. */
export class PairingApproval {
  private queue: Promise<void> = Promise.resolve();
  private readonly queuedIds = new Set<string>();
  private pending: PendingPairing | undefined;

  constructor(private readonly options: Options) {}

  getPrompt(): ExternalPairingPrompt | null {
    return this.pending?.prompt ?? null;
  }

  schedule(requestIds: readonly string[]): void {
    for (const requestId of requestIds) {
      if (this.queuedIds.has(requestId)) continue;
      this.queuedIds.add(requestId);
      const root = this.options.getUserDataPath();
      this.queue = this.queue.then(async () => {
        await this.options.waitForBoot();
        await this.present(root, requestId);
      }).catch(() => this.recordFailure(root, requestId)).finally(() => {
        this.queuedIds.delete(requestId);
      });
    }
  }

  async revoke(clientId: string): Promise<boolean> {
    const revoked = await this.options.getBroker()?.revokeReadOnlyPairing(clientId);
    if (revoked) this.options.onPairingsChanged();
    return revoked ?? false;
  }

  private profileStore(root: string): DesktopClientProfileStore {
    return new DesktopClientProfileStore(clientProfilesPath(root), this.options.profileStorage);
  }

  private async recordFailure(root: string, requestId: string, failure?: PairingFailure): Promise<void> {
    if (!await readPairingRequest(root, requestId)) return;
    await writePairingOutcome(root, { requestId, status: "failed", ...(failure ? { failure } : {}) }).catch(() => undefined);
  }

  private async present(root: string, requestId: string): Promise<void> {
    const request = await readPairingRequest(root, requestId);
    if (!request) return;
    const expiresAt = pairingRequestDeadline(request);
    if (Date.now() >= expiresAt) return this.recordFailure(root, requestId, "expired");
    const service = this.options.getService();
    if (!service) return this.recordFailure(root, requestId, "host-unavailable");
    const profile = await this.profileStore(root).read(request.profile).catch(() => undefined);
    if (!matchesProfile(request, profile)) return this.recordFailure(root, requestId, "profile-unavailable");
    if (request.operation === "pair" && profile.pairedAt) return this.recordFailure(root, requestId, "already-paired");
    if (!await this.options.restoreWindow().catch(() => false)) return this.recordFailure(root, requestId, "window-unavailable");

    const review = await readReview(service, request.operation);
    const prompt: ExternalPairingPrompt = {
      ...review,
      confirmationId: newConfirmationId(),
      operation: request.operation,
      profile: request.profile,
      fingerprint: createHash("sha256").update(request.clientPublicKeyPem).digest("hex").slice(0, 16).toUpperCase(),
      expiresAt: new Date(expiresAt).toISOString(),
    };
    if (!noAccounts(prompt)) {
      try {
        await this.options.restoreBroker();
      } catch {
        return this.recordFailure(root, requestId, "host-unavailable");
      }
      if (!this.options.getBroker()) return this.recordFailure(root, requestId, "host-unavailable");
    }
    if (!await readPairingRequest(root, requestId) || Date.now() >= expiresAt) return this.recordFailure(root, requestId, "expired");

    await new Promise<void>((release) => {
      const pending: PendingPairing = {
        root, request, prompt, expiresAt, deciding: false, committing: false, release,
        timer: setTimeout(() => {
          if (!pending.committing) void this.finish(pending, { status: "failed", failure: "expired" });
        }, Math.max(0, expiresAt - Date.now())),
      };
      this.pending = pending;
      pending.timer.unref();
      this.options.onPromptChanged(prompt);
    });
  }

  private async isPending(pending: PendingPairing): Promise<boolean> {
    const current = await readPairingRequest(pending.root, pending.request.requestId);
    return this.pending === pending && Date.now() < pending.expiresAt
      && current?.operation === pending.request.operation
      && current.clientId === pending.request.clientId && current.profile === pending.request.profile
      && current.clientPublicKeyPem === pending.request.clientPublicKeyPem;
  }

  async resolve(confirmationId: string, decision: AgentConfirmationDecision): Promise<{ ok: boolean }> {
    const pending = this.pending;
    if (!pending || pending.prompt.confirmationId !== confirmationId || pending.deciding) return { ok: false };
    pending.deciding = true;
    try {
      if (!await this.isPending(pending)) return { ok: await this.finish(pending, { status: "failed", failure: "expired" }, false) };
      if (noAccounts(pending.prompt)) return { ok: await this.finish(pending, { status: "failed", failure: "no-accounts" }, decision === "reject") };
      if (decision === "reject") return { ok: await this.finish(pending, { status: "rejected" }) };

      const service = this.options.getService();
      const broker = this.options.getBroker();
      if (!service || !broker) return { ok: await this.finish(pending, { status: "failed", failure: "host-unavailable" }, false) };
      const store = this.profileStore(pending.root);
      const [review, profile] = await Promise.all([readReview(service, pending.request.operation), store.read(pending.request.profile)]);
      if (!await this.isPending(pending)) return { ok: await this.finish(pending, { status: "failed", failure: "expired" }, false) };
      if (!matchesProfile(pending.request, profile)) return { ok: await this.finish(pending, { status: "failed", failure: "profile-unavailable" }, false) };
      if (pending.request.operation === "pair" && profile.pairedAt) {
        return { ok: await this.finish(pending, { status: "failed", failure: "already-paired" }, false) };
      }
      if (!sameReview(pending.prompt, review)) {
        pending.prompt = { ...pending.prompt, ...review, confirmationId: newConfirmationId(), reviewUpdated: true };
        this.options.onPromptChanged(pending.prompt);
        return { ok: false };
      }

      // The CLI accepts a short commit window only after the user has made a timely decision.
      pending.committing = true;
      await writePairingOutcome(pending.root, { requestId: pending.request.requestId, status: "committing" });
      if (!await this.isPending(pending)) return { ok: await this.finish(pending, { status: "failed", failure: "expired" }, false) };
      return { ok: await this.commit(pending, broker, store) };
    } catch {
      return { ok: await this.finish(pending, { status: "failed" }, false) };
    } finally {
      pending.deciding = false;
    }
  }

  private async commit(pending: PendingPairing, broker: PairingBroker, store: DesktopClientProfileStore): Promise<boolean> {
    const { request } = pending;
    if (request.operation === "revoke") {
      const discovery = broker.getDiscovery();
      if (!discovery || !await broker.revokeReadOnlyPairing(request.clientId)) throw new Error("Pairing record was not found.");
      this.options.onPairingsChanged();
      await store.remove(request.profile);
      return this.finish(pending, { status: "approved", hostId: discovery.hostId, hostPublicKeyPem: discovery.hostPublicKeyPem });
    }
    const host = await broker.createReadOnlyPairing({ clientId: request.clientId, clientPublicKeyPem: request.clientPublicKeyPem, accountIds: pending.prompt.accountIds });
    try {
      await store.completePairing(request.profile, {
        schemaVersion: 1, requestId: request.requestId, status: "approved", completedAt: new Date().toISOString(), ...host,
      });
    } catch (error) {
      await broker.revokeReadOnlyPairing(request.clientId).catch(() => undefined);
      throw error;
    }
    this.options.onPairingsChanged();
    return this.finish(pending, { status: "approved", ...host });
  }

  private async finish(pending: PendingPairing, outcome: PairingDecision, ok = true): Promise<boolean> {
    if (this.pending !== pending) return false;
    this.pending = undefined;
    clearTimeout(pending.timer);
    try {
      if (!await readPairingRequest(pending.root, pending.request.requestId)) return false;
      await writePairingOutcome(pending.root, { requestId: pending.request.requestId, ...outcome });
      return ok;
    } catch {
      return false;
    } finally {
      this.options.onPromptChanged(null);
      pending.release();
    }
  }
}
