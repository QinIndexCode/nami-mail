import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DesktopDiagnostics,
  DesktopEventLoopDelayProbe,
  diagnosticLogMaxAgeMs,
  formatConsoleArgs,
  isDesktopStartupLogDisabled,
  runtimeLogDuplicateBurstLimit,
  runtimeLogDuplicateWindowMs,
  runtimeLogMaxLines,
  runtimeLogSessionPruneThreshold,
  serializeRuntimeError,
  shouldForwardServerOutputLine,
  startupLogMaxLines,
} from "../src/desktop-diagnostics.mts";

async function temporaryProfile(t: test.TestContext): Promise<string> {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nami-desktop-diagnostics-"));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  return profile;
}

async function readJsonLines(filePath: string): Promise<Array<Record<string, unknown>>> {
  const contents = await fs.readFile(filePath, "utf8");
  return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("writes the summary file and the append-only stage log", async (t) => {
  const profile = await temporaryProfile(t);
  const diagnostics = new DesktopDiagnostics();
  diagnostics.initialize(profile);

  diagnostics.recordStartupTiming("boot-start", 12);
  diagnostics.appendStartupLog("main-window-create-start", 40, "renderer");

  const summary = JSON.parse(await fs.readFile(path.join(profile, "startup-timings.json"), "utf8")) as {
    startedAt: string;
    timings: Array<{ stage: string; elapsedMs: number }>;
  };
  assert.equal(summary.timings.length, 1);
  assert.deepEqual(summary.timings[0], { stage: "boot-start", elapsedMs: 12 });
  assert.ok(Number.isFinite(Date.parse(summary.startedAt)));

  const lines = await readJsonLines(path.join(profile, "startup-log.jsonl"));
  // The stage log keeps every recorded stage, including the ones that only
  // ever went to the per-launch summary before.
  assert.deepEqual(lines.map((line) => [line.stage, line.ms, line.pid]), [
    ["boot-start", 12, "main"],
    ["main-window-create-start", 40, "renderer"],
  ]);
});

test("bounds both logs to their trailing window", async (t) => {
  const profile = await temporaryProfile(t);
  const diagnostics = new DesktopDiagnostics();
  diagnostics.initialize(profile);

  // One over each bound, so the head must be dropped and the tail kept.
  for (let index = 0; index < startupLogMaxLines + 1; index += 1) {
    diagnostics.appendStartupLog(`stage-${index}`, index);
  }
  diagnostics.pruneStartupLog();
  const startupLines = await readJsonLines(path.join(profile, "startup-log.jsonl"));
  assert.equal(startupLines.length, startupLogMaxLines);
  assert.equal(startupLines[0]?.stage, "stage-1");

  for (let index = 0; index < runtimeLogMaxLines + 5; index += 1) {
    diagnostics.appendRuntimeLog("event", { index });
  }
  // The runtime log is bounded at boot, not on every append.
  diagnostics.initialize(profile);
  const runtimeLines = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.equal(runtimeLines.length, runtimeLogMaxLines);
  assert.equal(runtimeLines.at(-1)?.index, runtimeLogMaxLines + 4);
});

test("truncates long runtime messages and never writes an empty one", async (t) => {
  const profile = await temporaryProfile(t);
  const diagnostics = new DesktopDiagnostics();
  diagnostics.initialize(profile);
  diagnostics.appendRuntimeLog("uncaught-exception", { message: "x".repeat(4000), stack: "y".repeat(4000) });

  const [line] = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.equal((line?.message as string).length, 512);
  assert.equal((line?.stack as string).length, 512);
  assert.equal(line?.event, "uncaught-exception");
});

test("stays inert before initialize and when the kill switch is set", async (t) => {
  const profile = await temporaryProfile(t);
  const uninitialized = new DesktopDiagnostics();
  // No paths yet: appending must not create files anywhere.
  uninitialized.appendStartupLog("too-early", 1);
  uninitialized.appendRuntimeLog("too-early");
  uninitialized.recordStartupTiming("too-early", 1);
  assert.deepEqual(await fs.readdir(profile), []);

  const previous = process.env.NAMI_MAIL_NO_STARTUP_LOG;
  process.env.NAMI_MAIL_NO_STARTUP_LOG = "1";
  try {
    assert.equal(isDesktopStartupLogDisabled(), true);
    uninitialized.initialize(profile);
    uninitialized.appendStartupLog("suppressed", 1);
    uninitialized.appendRuntimeLog("suppressed");
    await assert.rejects(fs.access(path.join(profile, "startup-log.jsonl")));
    await assert.rejects(fs.access(path.join(profile, "runtime-log.jsonl")));
  } finally {
    if (previous === undefined) delete process.env.NAMI_MAIL_NO_STARTUP_LOG;
    else process.env.NAMI_MAIL_NO_STARTUP_LOG = previous;
  }
});

test("records a blocked event loop as a delay above the sampling floor", async () => {
  const probe = new DesktopEventLoopDelayProbe();
  probe.start();
  // Block this thread without yielding: the sampler can only run afterwards and
  // records the whole block as one late tick, which is the signal a slow stage
  // alone cannot provide.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(gate, 0, 0, 150);
  // Give the delayed sample and the following one time to be recorded.
  await new Promise((resolve) => setTimeout(resolve, 80));
  const snapshot = probe.snapshot();
  assert.ok(snapshot.samples > 0, "The event-loop probe recorded no samples.");
  assert.ok(snapshot.maxMs >= 100, `The event-loop probe reported ${snapshot.maxMs}ms for a 150ms block.`);
  assert.ok(snapshot.maxMs >= snapshot.meanMs);
});

test("formats console arguments and errors for the runtime log", () => {
  assert.equal(formatConsoleArgs(["translation failed", new Error("socket closed"), { code: 42 }]), "translation failed socket closed {\"code\":42}");
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(formatConsoleArgs([circular]), "[object Object]");
  const serialized = serializeRuntimeError(new Error("boom"));
  assert.equal(serialized.message, "boom");
  assert.match(String(serialized.stack), /^Error: boom/);
  assert.deepEqual(serializeRuntimeError("plain"), { message: "plain" });
});

test("filters Fastify access chatter from forwarded server stdout while keeping lifecycle and errors", () => {
  assert.equal(shouldForwardServerOutputLine('{"level":30,"msg":"incoming request","reqId":"req-1"}', "stdout"), false);
  assert.equal(shouldForwardServerOutputLine('{"level":30,"msg":"request completed","responseTime":2.1}', "stdout"), false);
  assert.equal(shouldForwardServerOutputLine('{"level":30,"msg":"Sealed migrated task payloads"}', "stdout"), true);
  assert.equal(shouldForwardServerOutputLine('{"level":40,"msg":"request completed"}', "stdout"), true);
  assert.equal(shouldForwardServerOutputLine('{"level":30,"msg":"incoming request"}', "stderr"), true);
  assert.equal(shouldForwardServerOutputLine("Unhandled rejection: boom", "stderr"), true);
});

test("throttles identical runtime log bursts and enforces in-session runtime log bounding", async (t) => {
  const profile = await temporaryProfile(t);
  let clock = 1_000;
  const diagnostics = new DesktopDiagnostics(() => clock);
  diagnostics.initialize(profile);

  for (let attempt = 0; attempt < runtimeLogDuplicateBurstLimit + 10; attempt += 1) {
    diagnostics.appendRuntimeLog("console.warn", { message: "IMAP socket ECONNRESET" });
  }
  const throttled = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.equal(throttled.length, runtimeLogDuplicateBurstLimit);

  clock += runtimeLogDuplicateWindowMs + 1;
  diagnostics.appendRuntimeLog("console.warn", { message: "IMAP socket ECONNRESET" });
  const afterWindow = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.equal(afterWindow.length, runtimeLogDuplicateBurstLimit + 1);

  for (let index = 0; index < runtimeLogSessionPruneThreshold; index += 1) {
    diagnostics.appendRuntimeLog("distinct-event", { index });
  }
  const bounded = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.ok(bounded.length <= runtimeLogMaxLines + 10, `Expected in-session bounded runtime log, got ${bounded.length} lines`);
  diagnostics.dispose();
});

test("expires old entries across runtime-log, startup-log, and startup-timings while skipping unnecessary rewrites", async (t) => {
  const profile = await temporaryProfile(t);
  const baseNow = Date.parse("2026-12-17T12:00:00.000Z");
  let clock = baseNow;
  const diagnostics = new DesktopDiagnostics(() => clock);
  t.after(() => diagnostics.dispose());
  diagnostics.initialize(profile);

  diagnostics.recordStartupTiming("old-boot", 10);
  diagnostics.appendRuntimeLog("old-error", { message: "stale" });

  // Advance just past the 14-day retention window and record fresh entries.
  clock = baseNow + diagnosticLogMaxAgeMs + 60_000;
  diagnostics.appendStartupLog("fresh-boot", 5, "main");
  diagnostics.appendRuntimeLog("fresh-error", { message: "recent" });
  diagnostics.pruneExpiredLogs();

  const runtimeLines = await readJsonLines(path.join(profile, "runtime-log.jsonl"));
  assert.deepEqual(runtimeLines.map((entry) => entry.event), ["fresh-error"]);
  const startupLines = await readJsonLines(path.join(profile, "startup-log.jsonl"));
  assert.deepEqual(startupLines.map((entry) => entry.stage), ["fresh-boot"]);
  await assert.rejects(fs.access(path.join(profile, "startup-timings.json")));

  // No-op prune must not rewrite active files when nothing is expired or over limit.
  const beforeStat = await fs.stat(path.join(profile, "runtime-log.jsonl"));
  diagnostics.pruneExpiredLogs();
  const afterStat = await fs.stat(path.join(profile, "runtime-log.jsonl"));
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

  // When every remaining line expires too, the log files are deleted cleanly.
  clock += diagnosticLogMaxAgeMs + 60_000;
  diagnostics.pruneExpiredLogs();
  await assert.rejects(fs.access(path.join(profile, "runtime-log.jsonl")));
  await assert.rejects(fs.access(path.join(profile, "startup-log.jsonl")));
});
