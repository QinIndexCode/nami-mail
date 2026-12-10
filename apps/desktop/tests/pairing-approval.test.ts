import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  clientProfilesPath,
  DesktopBrokerState,
  DesktopClientProfileStore,
  pairingRequestDeadline,
  readPairingOutcome,
  writePairingRequest,
} from "../src/agent/broker-state.mts";
import { PairingApproval } from "../src/agent/pairing-approval.mts";
import { defaultServerBridgeSettings } from "../src/server-bridge.mts";

const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain),
  decryptString: (encrypted: Buffer) => encrypted.toString(),
};

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nami-pairing-review-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = new DesktopBrokerState(path.join(root, "broker.json"), storage);
  const identity = await state.hostIdentity();
  const host = { hostId: identity.hostId, hostPublicKeyPem: identity.publicKeyPem };
  const readProfile = () => new DesktopClientProfileStore(clientProfilesPath(root), storage).read("work");
  const settings = { ...defaultServerBridgeSettings };
  const accounts = ["work-mail"];
  const events: string[] = [];
  const approval = new PairingApproval({
    getUserDataPath: () => root,
    profileStorage: storage,
    waitForBoot: () => undefined,
    restoreWindow: async () => { events.push("restore"); return true; },
    getService: () => ({
      listExternalPairingAccountIds: async () => [...accounts],
      readSettings: async () => ({ ...settings }),
    }),
    getBroker: () => ({
      createReadOnlyPairing: async (input) => {
        assert.equal((await readPairingOutcome(root, request.requestId))?.status, "committing");
        await state.createReadOnlyPairing(input);
        return host;
      },
      revokeReadOnlyPairing: (id) => state.revoke(id, new Date().toISOString()),
      getDiscovery: () => host,
    }),
    restoreBroker: async () => undefined,
    onPromptChanged: (prompt) => { events.push(prompt ? "prompt" : "closed"); },
    onPairingsChanged: () => { events.push("changed"); },
  });
  const profileStore = new DesktopClientProfileStore(clientProfilesPath(root), storage);
  const profile = await profileStore.createPending("work");
  const request = await writePairingRequest(root, {
    profile: profile.profile, clientId: profile.clientId, clientPublicKeyPem: profile.publicKeyPem,
  });
  return { approval, root, state, settings, accounts, request, readProfile, events };
}

async function until<T>(probe: () => T | Promise<T>, condition: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await probe();
    if (condition(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("The expected pairing state did not arrive.");
}

test("restores the window and publishes both permission levels before applying a pairing", async (t) => {
  const { approval, root, settings, state, request, readProfile, events } = await fixture(t);
  settings.agentCliAccessLevel = "full-access";
  settings.agentMcpAccessLevel = "send-confirmed";
  approval.schedule([request.requestId, request.requestId]);
  const prompt = await until(() => approval.getPrompt(), Boolean);
  assert.ok(prompt);
  assert.deepEqual(events, ["restore", "prompt"]);
  assert.deepEqual(prompt.accessLevels, { cli: "full-access", mcp: "send-confirmed" });
  assert.deepEqual(prompt.accountIds, ["work-mail"]);
  assert.equal((await state.list()).length, 0);

  assert.deepEqual(await approval.resolve(prompt.confirmationId, "approve"), { ok: true });
  assert.equal((await readPairingOutcome(root, request.requestId))?.status, "approved");
  assert.ok((await readProfile())?.pairedAt);
  assert.deepEqual((await state.list())[0]?.accountIds, ["work-mail"]);
  assert.deepEqual(events, ["restore", "prompt", "changed", "closed"]);
});

test("a changed permission or mailbox scope must be reviewed again", async (t) => {
  const { approval, root, settings, accounts, state, request, events } = await fixture(t);
  settings.agentMcpAccessLevel = "full-access";
  approval.schedule([request.requestId]);
  const first = await until(() => approval.getPrompt(), Boolean);
  assert.ok(first);
  assert.deepEqual(first.accessLevels, { cli: "read-only", mcp: "full-access" });
  settings.agentMcpAccessLevel = "read-only";
  accounts.push("other-mail");

  assert.deepEqual(await approval.resolve(first.confirmationId, "approve"), { ok: false });
  const renewed = approval.getPrompt();
  assert.ok(renewed?.reviewUpdated);
  assert.notEqual(renewed.confirmationId, first.confirmationId);
  assert.deepEqual(renewed.accessLevels, { cli: "read-only", mcp: "read-only" });
  assert.deepEqual(renewed.accountIds, ["work-mail", "other-mail"]);
  assert.equal(await readPairingOutcome(root, request.requestId), undefined);
  assert.deepEqual(await approval.resolve(first.confirmationId, "approve"), { ok: false });
  assert.deepEqual(await approval.resolve(renewed.confirmationId, "reject"), { ok: true });
  assert.equal((await readPairingOutcome(root, request.requestId))?.status, "rejected");
  assert.equal((await state.list()).length, 0);
  assert.deepEqual(events, ["restore", "prompt", "prompt", "closed"]);
});

test("a late click cannot grant access after the CLI deadline", async (t) => {
  const { approval, root, request, state, events } = await fixture(t);
  approval.schedule([request.requestId]);
  const prompt = await until(() => approval.getPrompt(), Boolean);
  assert.ok(prompt);
  t.mock.method(Date, "now", () => pairingRequestDeadline(request));

  assert.deepEqual(await approval.resolve(prompt.confirmationId, "approve"), { ok: false });
  assert.equal((await readPairingOutcome(root, request.requestId))?.failure, "expired");
  assert.equal((await state.list()).length, 0);
  assert.deepEqual(events, ["restore", "prompt", "closed"]);
});

test("pairing with no attached mailboxes can be dismissed, and grants no access", async (t) => {
  const { approval, root, request, accounts, state, events } = await fixture(t);
  accounts.length = 0;
  approval.schedule([request.requestId]);
  const prompt = await until(() => approval.getPrompt(), Boolean);
  assert.ok(prompt);
  assert.deepEqual(prompt.accountIds, []);

  assert.deepEqual(await approval.resolve(prompt.confirmationId, "reject"), { ok: true });
  assert.equal((await readPairingOutcome(root, request.requestId))?.failure, "no-accounts");
  assert.equal((await state.list()).length, 0);
  assert.deepEqual(events, ["restore", "prompt", "closed"]);
});

test("the in-app revoke decision revokes the pairing and refreshes the client list", async (t) => {
  const { approval, root, request, readProfile, state, events } = await fixture(t);
  approval.schedule([request.requestId]);
  const pair = await until(() => approval.getPrompt(), Boolean);
  assert.ok(pair);
  assert.deepEqual(await approval.resolve(pair.confirmationId, "approve"), { ok: true });
  const revocation = await writePairingRequest(root, {
    operation: "revoke", profile: request.profile, clientId: request.clientId, clientPublicKeyPem: request.clientPublicKeyPem,
  });
  approval.schedule([revocation.requestId]);
  const revoke = await until(() => approval.getPrompt(), Boolean);
  assert.ok(revoke);
  assert.equal(revoke.operation, "revoke");
  assert.deepEqual(await approval.resolve(revoke.confirmationId, "approve"), { ok: true });
  assert.equal((await readPairingOutcome(root, revocation.requestId))?.status, "approved");
  assert.ok((await state.list())[0]?.revokedAt);
  assert.equal(await readProfile(), undefined);
  assert.deepEqual(events, ["restore", "prompt", "changed", "closed", "restore", "prompt", "changed", "closed"]);
});
