import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clientProfilesPath, type DesktopSafeStorage } from "../src/agent/broker-state.mts";
import { createWindowsPairingStorage, prepareWindowsCliSessionPath } from "../src/agent/windows-pairing-storage.mts";

const isWindows = process.platform === "win32";
const legacyStorage: DesktopSafeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: () => { throw new Error("unexpected legacy encryption"); },
  decryptString: () => { throw new Error("unexpected legacy decryption"); },
};

test("keeps the platform's existing pairing storage outside Windows", { skip: isWindows }, () => {
  assert.equal(createWindowsPairingStorage(legacyStorage), legacyStorage);
  assert.equal(prepareWindowsCliSessionPath("unused-profile-directory"), undefined);
});

test("Windows pairing profiles round-trip through separate CurrentUser DPAPI processes", { skip: !isWindows }, async () => {
  const plainText = "样例配对凭据\r\n' & $fixture 😀";
  const writer = createWindowsPairingStorage(legacyStorage);
  const reader = createWindowsPairingStorage(legacyStorage);
  assert.equal(writer.isEncryptionAvailable(), true);

  const encrypted = await writer.encryptString(plainText);
  const prefix = Buffer.from("NAMI-PAIR-DPAPI-V1\0");
  assert.deepEqual(encrypted.subarray(0, prefix.length), prefix);
  assert.equal(encrypted.includes(Buffer.from(plainText)), false);
  assert.equal(await reader.decryptString(encrypted), plainText);

  const corrupted = Buffer.from(encrypted);
  const lastByte = corrupted.length - 1;
  corrupted.writeUInt8(corrupted.readUInt8(lastByte) ^ 1, lastByte);
  await assert.rejects(async () => reader.decryptString(corrupted), { message: "Windows pairing profile protection failed" });
});

test("Windows pairing storage reads existing Electron ciphertext through legacy storage", { skip: !isWindows }, async () => {
  const oldCiphertext = Buffer.from("v10existing-profile");
  const unreadableCiphertext = Buffer.from("v10unreadable-profile");
  const storage = createWindowsPairingStorage({
    ...legacyStorage,
    decryptString(ciphertext) {
      if (ciphertext === unreadableCiphertext) throw new Error("existing profile unreadable");
      assert.equal(ciphertext, oldCiphertext);
      return "existing profile";
    },
  });

  assert.equal(await storage.decryptString(oldCiphertext), "existing profile");
  await assert.rejects(async () => storage.decryptString(unreadableCiphertext), /existing profile unreadable/);
});

test("Windows CLI isolates Chromium session data without moving its pairing profile", { skip: !isWindows }, async (t) => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), "nami-cli-session-"));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const profilePath = clientProfilesPath(userDataPath);
  const sessionPath = path.join(userDataPath, "agent-cli-session");

  assert.equal(prepareWindowsCliSessionPath(userDataPath), sessionPath);
  assert.equal((await fs.stat(sessionPath)).isDirectory(), true);
  await assert.rejects(fs.stat(profilePath), { code: "ENOENT" });

  const envelope = JSON.stringify({
    schemaVersion: 1,
    encrypted: Buffer.from("NAMI-PAIR-DPAPI-V1\0opaque-ciphertext").toString("base64"),
  });
  await fs.writeFile(profilePath, envelope);
  assert.equal(prepareWindowsCliSessionPath(userDataPath), sessionPath);
  assert.equal(await fs.readFile(profilePath, "utf8"), envelope);
});

test("Windows CLI keeps the original Chromium session for legacy or invalid profiles", { skip: !isWindows }, async (t) => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), "nami-cli-legacy-session-"));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const profilePath = clientProfilesPath(userDataPath);
  const envelopes = [
    JSON.stringify({ schemaVersion: 1, encrypted: Buffer.from("v10legacy-profile").toString("base64") }),
    "invalid JSON",
    JSON.stringify({ schemaVersion: 1, encrypted: Buffer.from("NAMI-PAIR-DPAPI-V1\0").toString("base64") }),
  ];

  for (const envelope of envelopes) {
    await fs.writeFile(profilePath, envelope);
    assert.equal(prepareWindowsCliSessionPath(userDataPath), undefined);
    assert.equal(await fs.readFile(profilePath, "utf8"), envelope);
  }
  await assert.rejects(fs.stat(path.join(userDataPath, "agent-cli-session")), { code: "ENOENT" });
});
