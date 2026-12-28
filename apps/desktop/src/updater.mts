import fs from "node:fs/promises";
import path from "node:path";
import {
  discoverGitHubZipUpdate,
  downloadGitHubZipUpdate,
  hasVerifiedCachedUpdate,
  loadGitHubUpdateSource,
  removeCachedGitHubZipUpdate,
  sweepUpdateVersionCaches,
  type GitHubZipUpdate,
} from "./github-zip-update.mjs";
import {
  resolveUpdatePromptPolicy,
  skipUpdateVersion,
  snoozeUpdateVersion,
  UpdatePreferencesStore,
} from "./update-preferences.mjs";
import {
  defaultUpdateCheckIntervalMs,
  defaultUpdateRetryBaseDelayMs,
  defaultUpdateRetryMaxDelayMs,
  jitteredDelay,
  prepareAndBeginUpdateInstall,
  updateRetryDelay,
} from "./update-policy.mjs";
import {
  removeUpdateVersionCache,
  UpdateInstallResultStore,
  updateInstallResultPath,
  type UpdateInstallFailure,
} from "./update-install-result.mjs";
import {
  PendingUpdateInstallStore,
  pendingInstallObservationDelayMs,
  pendingUpdateInstallPath,
  resolvePendingUpdateInstall,
} from "./update-pending-install.mjs";
import { classifyUpdateError, createUpdateSnapshot, type DesktopUpdateSnapshot } from "./update-status.mjs";
import { loadEmbeddedUpdateTrust, verifyEd25519UpdateManifest, type Ed25519UpdateTrust } from "./update-trust.mjs";
import {
  launchZipUpdateInstaller,
  readTrustedWindowsSigner,
  type TrustedWindowsSigner,
  type ZipUpdateInstallerTrust,
  type ZipUpdateInstallerPlan,
} from "./zip-update-installer.mjs";

type DesktopUpdaterOptions = {
  currentVersion: string;
  isPackaged: boolean;
  updateConfigPath: string;
  updateTrustPath: string;
  userDataPath: string;
  executablePath: string;
  disabled: boolean;
  platform?: NodeJS.Platform;
  automaticCheckDelayMs?: number;
  periodicCheckIntervalMs?: number;
  /** Grace period before a leftover install record is judged (tests shorten it). */
  pendingInstallObservationDelayMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  random?: () => number;
  now?: () => number;
  fetchImpl?: typeof globalThis.fetch;
  readTrustedSigner?: (executablePath: string) => Promise<TrustedWindowsSigner | undefined>;
  launchInstaller?: (plan: ZipUpdateInstallerPlan) => Promise<boolean>;
  removeCachedVersion?: typeof removeUpdateVersionCache;
  broadcast: (snapshot: DesktopUpdateSnapshot) => void;
  prepareForInstall: () => Promise<boolean>;
  recoverAfterInstallFailure: () => void;
  quitForInstall: () => void;
};

const defaultAutomaticCheckDelayMs = 3_000;
const updateCacheDirectoryName = "updates";
const updatePreferencesFileName = "update-preferences.json";

export class DesktopUpdater {
  private snapshot: DesktopUpdateSnapshot;
  private started = false;
  private enabled = false;
  private disposed = false;
  private checkPromise: Promise<DesktopUpdateSnapshot> | undefined;
  private downloadPromise: Promise<DesktopUpdateSnapshot> | undefined;
  private installPromise: Promise<{ accepted: boolean; snapshot: DesktopUpdateSnapshot }> | undefined;
  private automaticCheckTimer: NodeJS.Timeout | undefined;
  private consecutiveCheckFailures = 0;
  private readonly preferences: UpdatePreferencesStore;
  private readonly installResults: UpdateInstallResultStore;
  private readonly pendingInstall: PendingUpdateInstallStore;
  private readonly cacheDirectory: string;
  private cacheSwept = false;
  private update: GitHubZipUpdate | undefined;
  private updateTrust: { kind: "authenticode"; signer: TrustedWindowsSigner } | { kind: "ed25519"; trust: Ed25519UpdateTrust } | undefined;

  constructor(private readonly options: DesktopUpdaterOptions) {
    this.snapshot = createUpdateSnapshot(
      options.currentVersion,
      "unavailable",
      "initializing",
    );
    this.cacheDirectory = path.join(options.userDataPath, updateCacheDirectoryName);
    this.preferences = new UpdatePreferencesStore(path.join(options.userDataPath, updatePreferencesFileName));
    this.installResults = new UpdateInstallResultStore(updateInstallResultPath(this.cacheDirectory));
    this.pendingInstall = new PendingUpdateInstallStore(pendingUpdateInstallPath(this.cacheDirectory));
  }

  getSnapshot(): DesktopUpdateSnapshot {
    return { ...this.snapshot, args: { ...this.snapshot.args } };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private publish(snapshot: DesktopUpdateSnapshot): DesktopUpdateSnapshot {
    this.snapshot = snapshot;
    this.options.broadcast(this.getSnapshot());
    return this.getSnapshot();
  }

  private transition(
    phase: DesktopUpdateSnapshot["phase"],
    reason: DesktopUpdateSnapshot["reason"],
    patch: Partial<Omit<DesktopUpdateSnapshot, "schemaVersion" | "currentVersion" | "phase" | "reason">> = {},
  ): DesktopUpdateSnapshot {
    return this.publish(createUpdateSnapshot(this.options.currentVersion, phase, reason, {
      targetVersion: this.snapshot.targetVersion,
      checkedAt: this.snapshot.checkedAt,
      suppression: this.snapshot.suppression,
      remindAt: this.snapshot.remindAt,
      ...patch,
    }));
  }

  private clearCachedVersion(version: string): Promise<boolean> {
    return (this.options.removeCachedVersion ?? removeUpdateVersionCache)(this.cacheDirectory, version);
  }

  /**
   * Collects version directories no record points at any more, once per launch.
   *
   * Runs after a check has resolved the offered version, not on the startup
   * path: at startup nothing yet knows which cached archive is still the
   * current offer, so sweeping there would delete a downloaded, verified
   * "ready" update and force a re-download on every launch. A check that fails
   * (offline) skips the sweep and a later one collects it.
   *
   * Not awaited by the check: the result changes no snapshot, every failure is
   * logged and swallowed rather than surfaced, and a slow disk must not delay
   * the transition the user is waiting for.
   */
  private sweepUpdateCache(): void {
    if (this.cacheSwept) return;
    this.cacheSwept = true;
    // Captured here, not inside the task: a check resolving in between must not
    // make the sweep forget the version it was told to keep.
    const offeredVersion = this.update?.version;
    void (async () => {
      try {
        const keep = new Set<string>([this.options.currentVersion]);
        if (offeredVersion) keep.add(offeredVersion);
        const installFailure = await this.installResults.readFailure();
        if (installFailure) keep.add(installFailure.version);
        const pendingInstall = await this.pendingInstall.read();
        if (pendingInstall) {
          keep.add(pendingInstall.fromVersion);
          keep.add(pendingInstall.toVersion);
        }
        const removed = await sweepUpdateVersionCaches(this.cacheDirectory, keep);
        if (removed.length > 0) {
          console.debug(`[updater] removed unreferenced update version directories: ${removed.join(", ")}`);
        }
      } catch (error) {
        // Best-effort housekeeping that must never surface, but it is also the
        // only way to notice it stopped working: `debug` is dropped in
        // packaged builds, so a failed sweep would otherwise leave nothing
        // behind to diagnose.
        console.warn(`[updater] could not collect unreferenced update caches: ${String(error)}`);
      }
    })();
  }

  private async publishInstallResult(installFailure: UpdateInstallFailure): Promise<DesktopUpdateSnapshot> {
    const cacheCleared = await this.clearCachedVersion(installFailure.version);
    if (cacheCleared) await this.installResults.clearFailure();
    if (installFailure.stage === "cleanup" && cacheCleared) {
      return this.transition("up-to-date", "installResult", {
        targetVersion: this.options.currentVersion,
        checkedAt: installFailure.occurredAt,
        percent: null,
        suppression: "none",
        remindAt: null,
        args: { installStage: "cleanup", cleanupComplete: true },
      });
    }
    return this.transition("error", "installResult", {
      targetVersion: installFailure.version,
      checkedAt: installFailure.occurredAt,
      percent: null,
      suppression: "none",
      remindAt: null,
      args: installFailure.stage === "cleanup"
        ? { installStage: "cleanup", cleanupComplete: false }
        : { installStage: installFailure.stage },
    });
  }

  /**
   * Interprets a leftover install record for the version that is running now.
   * Returns true when it published a snapshot of its own.
   *
   * A helper that reports success while the program files never changed leaves
   * no failure record at all, so without this the next launch would announce
   * "up to date" for a version the user believes they installed. A record that
   * is still inside the helper's own working window ("pending") is kept for a
   * later launch to judge rather than guessed at now.
   */
  private async reportUnappliedPendingInstall(): Promise<boolean> {
    const record = await this.pendingInstall.read();
    if (!record) return false;
    const outcome = resolvePendingUpdateInstall(
      record,
      this.options.currentVersion,
      this.now(),
      this.options.pendingInstallObservationDelayMs ?? pendingInstallObservationDelayMs,
    );
    if (outcome === "pending") return false;
    // Both "landed" and "invalid" describe a record that can never say anything
    // more: the app is either the target version already or the record does not
    // describe this installation.
    await this.pendingInstall.clear();
    if (outcome !== "not-applied") return false;
    await this.clearCachedVersion(record.toVersion);
    this.transition("error", "installNotApplied", {
      targetVersion: record.toVersion,
      checkedAt: record.startedAt,
      percent: null,
      suppression: "none",
      remindAt: null,
      args: {},
    });
    return true;
  }

  private clearScheduledCheck(): void {
    if (this.automaticCheckTimer) clearTimeout(this.automaticCheckTimer);
    this.automaticCheckTimer = undefined;
  }

  private scheduleCheck(delayMs: number): void {
    if (!this.enabled || this.disposed || this.snapshot.phase === "downloading" || (this.snapshot.phase === "ready" && this.snapshot.suppression === "none")) return;
    this.clearScheduledCheck();
    this.automaticCheckTimer = setTimeout(() => {
      this.automaticCheckTimer = undefined;
      void this.checkForUpdates();
    }, Math.max(1_000, delayMs));
    this.automaticCheckTimer.unref();
  }

  private schedulePeriodicCheck(): void {
    this.consecutiveCheckFailures = 0;
    const intervalMs = Math.max(60_000, this.options.periodicCheckIntervalMs ?? defaultUpdateCheckIntervalMs);
    const reminderDelay = this.snapshot.suppression === "snoozed" && this.snapshot.remindAt
      ? Math.max(1_000, Date.parse(this.snapshot.remindAt) - this.now())
      : intervalMs;
    this.scheduleCheck(Math.min(jitteredDelay(intervalMs, this.options.random, 0.1), reminderDelay));
  }

  private scheduleRetry(): void {
    if (this.automaticCheckTimer || !this.enabled || this.disposed) return;
    this.consecutiveCheckFailures += 1;
    const retryDelayMs = updateRetryDelay(this.consecutiveCheckFailures, {
      baseDelayMs: this.options.retryBaseDelayMs ?? defaultUpdateRetryBaseDelayMs,
      maximumDelayMs: this.options.retryMaxDelayMs ?? defaultUpdateRetryMaxDelayMs,
      random: this.options.random,
    });
    // An active reminder outranks the backoff: waking only at the end of a
    // growing retry sequence would leave an installable snoozed update
    // hidden past the time the user chose. The earlier of the two deadlines
    // wins; expiry takes the local verification path above.
    const reminderRemainingMs = this.snapshot.suppression === "snoozed" && this.snapshot.remindAt
      ? Math.max(1_000, Date.parse(this.snapshot.remindAt) - this.now())
      : Number.POSITIVE_INFINITY;
    this.scheduleCheck(Math.min(retryDelayMs, reminderRemainingMs));
  }

  async start(): Promise<DesktopUpdateSnapshot> {
    if (this.started) return this.getSnapshot();
    this.started = true;

    if (this.options.disabled) {
      return this.transition("unavailable", "disabled", { percent: null });
    }
    if (!this.options.isPackaged) {
      return this.transition("unavailable", "unpackaged", { percent: null });
    }
    if ((this.options.platform ?? process.platform) !== "win32") {
      return this.transition("unavailable", "platformUnsupported", { percent: null });
    }
    try {
      const source = await loadGitHubUpdateSource(this.options.updateConfigPath);
      if (!source) {
        return this.transition("unavailable", "sourceUnconfigured", { percent: null });
      }
      const trustedSigner = await (this.options.readTrustedSigner ?? readTrustedWindowsSigner)(this.options.executablePath);
      if (trustedSigner) {
        this.updateTrust = { kind: "authenticode", signer: trustedSigner };
      } else {
        const embeddedTrust = await loadEmbeddedUpdateTrust(this.options.updateTrustPath);
        if (embeddedTrust?.kind === "disabled") {
          return this.transition(
            "unavailable",
            "trustDisabledByBuild",
            { percent: null },
          );
        }
        if (!embeddedTrust) {
          return this.transition(
            "unavailable",
            "trustUnavailable",
            { percent: null },
          );
        }
        this.updateTrust = { kind: "ed25519", trust: embeddedTrust };
      }
      await this.preferences.load();
      this.enabled = true;
      const installFailure = await this.installResults.readFailure();
      if (installFailure) {
        // A failed helper may leave its randomly named PowerShell file, the
        // extracted installer, or the ZIP behind. Clear only the validated
        // version directory and keep the recovery record when Windows still
        // has a file locked, so a later startup can retry safely.
        await this.publishInstallResult(installFailure);
      } else if (!await this.reportUnappliedPendingInstall()) {
        this.transition("idle", "scheduled", { percent: null });
      }
      this.scheduleCheck(Math.max(1_000, this.options.automaticCheckDelayMs ?? defaultAutomaticCheckDelayMs));
      return this.getSnapshot();
    } catch (error) {
      return this.transition("unavailable", classifyUpdateError(error), { percent: null });
    }
  }

  private publishAvailableUpdate(update: GitHubZipUpdate, cached: boolean): DesktopUpdateSnapshot {
    const policy = resolveUpdatePromptPolicy(this.preferences.get(), update.version, this.now());
    if (cached) {
      return this.transition("ready", "downloadReady", {
        targetVersion: update.version,
        checkedAt: new Date(this.now()).toISOString(),
        percent: 100,
        suppression: policy.suppression,
        remindAt: policy.remindAt,
      });
    }
    return this.transition("available", "releaseAvailable", {
      targetVersion: update.version,
      checkedAt: new Date(this.now()).toISOString(),
      percent: null,
      suppression: policy.suppression,
      remindAt: policy.remindAt,
    });
  }

  /**
   * A remote failure after a ready snapshot must not demote an archive that
   * still verifies to an error: `installDownloadedUpdate` only opens on
   * "ready", so an offline reminder expiry would lock an installable package
   * behind "reconnect to re-check". Returns false when the cache no longer
   * passes the same verification the install path uses — an invalid cache
   * falls back to the error branch exactly as before.
   */
  private async restoreReadyAfterFailedCheck(prior: DesktopUpdateSnapshot): Promise<boolean> {
    if (prior.phase !== "ready" || !this.update) return false;
    if (!await hasVerifiedCachedUpdate(this.cacheDirectory, this.update)) return false;
    // The policy is re-read after the verification await: if the user
    // committed a skip while it ran, their choice owns the snapshot — do not
    // overwrite it with a restored ready state.
    const policy = resolveUpdatePromptPolicy(this.preferences.get(), this.update.version, this.now());
    if (policy.suppression === "skipped") return true;
    this.transition("ready", "downloadReady", {
      targetVersion: prior.targetVersion ?? this.update.version,
      // The failed remote attempt is not a successful check: keep the
      // truthful checkedAt from the snapshot taken before it started.
      checkedAt: prior.checkedAt,
      percent: 100,
      suppression: policy.suppression,
      remindAt: policy.remindAt,
    });
    return true;
  }

  async checkForUpdates(): Promise<DesktopUpdateSnapshot> {
    if (!this.enabled) return this.getSnapshot();
    if (this.snapshot.phase === "downloading" || (this.snapshot.phase === "ready" && this.snapshot.suppression === "none")) return this.getSnapshot();
    if (this.checkPromise) return this.checkPromise;
    this.clearScheduledCheck();

    // The snooze-expiry verification runs inside the shared checkPromise so
    // a timer wakeup and a resume/manual check cannot hash the same archive
    // concurrently: the second caller joins the first, and any user action
    // committed while it runs keeps ownership of the published state.
    this.checkPromise = (async () => {
      const priorSnapshot = this.getSnapshot();
      try {
        // Snooze expiry is resolved locally: re-parse the reminder preference and
        // re-verify the already-downloaded archive instead of pushing an
        // installable package through a remote check that can fail offline. No
        // check is recorded (checkedAt stays as it was) and no verification is
        // relaxed — an archive that no longer verifies falls through to the
        // remote path below, which still applies the error state on failure.
        if (priorSnapshot.phase === "ready" && priorSnapshot.suppression === "snoozed" && this.update) {
          const policy = resolveUpdatePromptPolicy(this.preferences.get(), this.update.version, this.now());
          if (policy.suppression !== "snoozed" && await hasVerifiedCachedUpdate(this.cacheDirectory, this.update)) {
            // The preference is re-read after the await: a skip or a new snooze
            // the user committed while the archive was hashing must not be
            // overwritten by the policy captured before it.
            const current = resolveUpdatePromptPolicy(this.preferences.get(), this.update.version, this.now());
            if (current.suppression === "skipped") return this.getSnapshot();
            return this.transition("ready", "downloadReady", {
              percent: 100,
              suppression: current.suppression,
              remindAt: current.remindAt,
            });
          }
        }
        const installFailure = await this.installResults.readFailure();
        if (installFailure?.stage === "cleanup") {
          const cleanupResult = await this.publishInstallResult(installFailure);
          this.schedulePeriodicCheck();
          return cleanupResult;
        }
        this.transition("checking", "checking", {
          percent: null,
          suppression: "none",
          remindAt: null,
        });
        const source = await loadGitHubUpdateSource(this.options.updateConfigPath);
        if (!source) {
          this.transition("error", "sourceUnconfigured", { percent: null, suppression: "none", remindAt: null });
          this.scheduleRetry();
          return this.getSnapshot();
        }
        const updateTrust = this.updateTrust;
        if (!updateTrust) {
          this.transition("error", "trustUnavailable", { percent: null, suppression: "none", remindAt: null });
          this.scheduleRetry();
          return this.getSnapshot();
        }
        const update = await discoverGitHubZipUpdate({
          source,
          currentVersion: this.options.currentVersion,
          fetchImpl: this.options.fetchImpl,
          verifyManifestSignature: updateTrust.kind === "ed25519"
            ? (input) => verifyEd25519UpdateManifest(updateTrust.trust, input)
            : undefined,
        });
        if (!update) {
          this.update = undefined;
          this.sweepUpdateCache();
          this.transition("up-to-date", "upToDate", {
            targetVersion: this.options.currentVersion,
            checkedAt: new Date(this.now()).toISOString(),
            percent: null,
            suppression: "none",
            remindAt: null,
          });
        } else {
          this.update = update;
          this.sweepUpdateCache();
          const policy = resolveUpdatePromptPolicy(this.preferences.get(), update.version, this.now());
          const cached = policy.suppression !== "skipped" && await hasVerifiedCachedUpdate(this.cacheDirectory, update);
          if (policy.suppression === "skipped") await removeCachedGitHubZipUpdate(this.cacheDirectory, update);
          this.publishAvailableUpdate(update, cached);
        }
        this.schedulePeriodicCheck();
      } catch (error) {
        if (!await this.restoreReadyAfterFailedCheck(priorSnapshot)) {
          this.transition("error", classifyUpdateError(error), { percent: null, suppression: "none", remindAt: null });
        }
        this.scheduleRetry();
      } finally {
        this.checkPromise = undefined;
      }
      return this.getSnapshot();
    })();
    return this.checkPromise;
  }

  async downloadAvailableUpdate(): Promise<DesktopUpdateSnapshot> {
    if (!this.enabled || !this.update || this.snapshot.phase !== "available" || this.snapshot.suppression !== "none") return this.getSnapshot();
    if (this.downloadPromise) return this.downloadPromise;
    this.clearScheduledCheck();
    const update = this.update;
    this.downloadPromise = (async () => {
      try {
        this.transition("downloading", "downloading", {
          targetVersion: update.version,
          percent: 0,
          suppression: "none",
          remindAt: null,
        });
        await downloadGitHubZipUpdate({
          cacheDirectory: this.cacheDirectory,
          update,
          fetchImpl: this.options.fetchImpl,
          onProgress: (progress) => {
            this.transition("downloading", "downloading", {
              targetVersion: update.version,
              percent: progress.percent,
            });
          },
        });
        this.publishAvailableUpdate(update, true);
      } catch (error) {
        this.transition("error", classifyUpdateError(error), { targetVersion: update.version, percent: null });
        this.scheduleRetry();
      } finally {
        this.downloadPromise = undefined;
      }
      return this.getSnapshot();
    })();
    return this.downloadPromise;
  }

  async skipAvailableUpdate(): Promise<DesktopUpdateSnapshot> {
    if (!this.enabled || !this.update || !["available", "ready"].includes(this.snapshot.phase)) return this.getSnapshot();
    const update = this.update;
    // The preference commit is the operation the caller sees: if it cannot be
    // persisted the error propagates and memory keeps the old preference
    // (UpdatePreferencesStore only commits after the atomic rename). Once it
    // is committed, a leftover archive is the cache's problem — the next
    // check removes the archive again for a skipped policy — so a cleanup
    // failure must not deny that the preference is now "skipped".
    await this.preferences.save(skipUpdateVersion(this.preferences.get(), update.version));
    await removeCachedGitHubZipUpdate(this.cacheDirectory, update).catch(() => undefined);
    this.publishAvailableUpdate(update, false);
    this.schedulePeriodicCheck();
    return this.getSnapshot();
  }

  async snoozeAvailableUpdate(durationMinutes: number): Promise<DesktopUpdateSnapshot> {
    if (!this.enabled || !this.update || !["available", "ready"].includes(this.snapshot.phase)) return this.getSnapshot();
    try {
      await this.preferences.save(snoozeUpdateVersion(this.preferences.get(), this.update.version, durationMinutes, this.now()));
      const cached = await hasVerifiedCachedUpdate(this.cacheDirectory, this.update);
      this.publishAvailableUpdate(this.update, cached);
      this.schedulePeriodicCheck();
    } catch (error) {
      this.transition("error", classifyUpdateError(error), { percent: null });
    }
    return this.getSnapshot();
  }

  checkAfterExternalTrigger(): Promise<DesktopUpdateSnapshot> {
    if (!this.enabled || this.snapshot.phase === "downloading" || (this.snapshot.phase === "ready" && this.snapshot.suppression === "none")) {
      return Promise.resolve(this.getSnapshot());
    }
    this.clearScheduledCheck();
    return this.checkForUpdates();
  }

  async installDownloadedUpdate(): Promise<{ accepted: boolean; snapshot: DesktopUpdateSnapshot }> {
    if (this.installPromise) return this.installPromise;
    if (!this.enabled || !this.update || !this.updateTrust || this.snapshot.phase !== "ready" || this.snapshot.suppression !== "none") {
      return { accepted: false, snapshot: this.getSnapshot() };
    }
    const promise = this.performInstallDownloadedUpdate().finally(() => {
      if (this.installPromise === promise) this.installPromise = undefined;
    });
    this.installPromise = promise;
    return promise;
  }

  private async performInstallDownloadedUpdate(): Promise<{ accepted: boolean; snapshot: DesktopUpdateSnapshot }> {
    if (!this.enabled || !this.update || !this.updateTrust || this.snapshot.phase !== "ready" || this.snapshot.suppression !== "none") {
      return { accepted: false, snapshot: this.getSnapshot() };
    }
    const update = this.update;
    const updateTrust = this.updateTrust;
    if (!updateTrust) return { accepted: false, snapshot: this.getSnapshot() };
    const archivePath = path.join(this.cacheDirectory, update.version, update.archiveName);
    if (!await hasVerifiedCachedUpdate(this.cacheDirectory, update)) {
      const snapshot = this.transition("error", "archiveIntegrityInvalid", { percent: null });
      return { accepted: false, snapshot };
    }
    if (typeof fs.statfs === "function") {
      try {
        const stats = await fs.statfs(this.cacheDirectory);
        if (stats && typeof stats.bavail === "number" && typeof stats.bsize === "number") {
          const availableBytes = BigInt(stats.bavail) * BigInt(stats.bsize);
          const requiredBytes = BigInt(Math.max(update.archiveSize * 2, 200 * 1024 * 1024));
          if (availableBytes < requiredBytes) {
            const snapshot = this.transition("error", "storageInsufficient", { percent: null });
            return { accepted: false, snapshot };
          }
        }
      } catch {
        // Fall through if statfs is unavailable
      }
    }
    try {
      const result = await prepareAndBeginUpdateInstall(
        this.options.prepareForInstall,
        async () => {
          // Record the intent only once the app is committed to handing over:
          // an install that never starts must not leave a record behind, and a
          // record that exists must mean the helper was really launched.
          await this.pendingInstall.write({
            schemaVersion: 1,
            fromVersion: this.options.currentVersion,
            toVersion: update.version,
            startedAt: new Date(this.now()).toISOString(),
          });
          return (this.options.launchInstaller ?? launchZipUpdateInstaller)({
            cacheDirectory: this.cacheDirectory,
            archivePath,
            archiveSize: update.archiveSize,
            archiveSha512: update.archiveSha512,
            targetVersion: update.version,
            installerName: update.installerName,
            currentExecutablePath: this.options.executablePath,
            trust: updateTrust.kind === "authenticode"
              ? { kind: "authenticode", signer: updateTrust.signer }
              : { kind: "ed25519" } as ZipUpdateInstallerTrust,
            parentProcessId: process.pid,
          });
        },
        this.options.quitForInstall,
        this.options.recoverAfterInstallFailure,
      );
      if (result === "not-prepared") {
        const snapshot = this.transition(
          "error",
          "mailDataBusy",
          { percent: null },
        );
        return { accepted: false, snapshot };
      }
      if (result === "installer-not-started") {
        await this.pendingInstall.clear();
        const snapshot = this.transition("error", "installerNotStarted", { percent: null });
        return { accepted: false, snapshot };
      }
      return { accepted: true, snapshot: this.getSnapshot() };
    } catch (error) {
      // The helper never took over, so the record would only produce a false
      // "update did not apply" notice on the next launch.
      await this.pendingInstall.clear();
      const snapshot = this.transition("error", classifyUpdateError(error), { percent: null });
      return { accepted: false, snapshot };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.clearScheduledCheck();
  }
}
