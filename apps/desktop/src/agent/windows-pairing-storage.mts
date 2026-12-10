import { execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { minimalSpawnEnvironment } from "../spawn-environment.mjs";
import { clientProfilesPath, type DesktopSafeStorage, type PairingProfileStorage } from "./broker-state.mjs";

const envelopePrefix = Buffer.from("NAMI-PAIR-DPAPI-V1\0");
const maxBuffer = 128 * 1024;
const timeout = 5_000;

function hasDpapiPrefix(cipherText: Buffer): boolean {
  return cipherText.subarray(0, envelopePrefix.length).equals(envelopePrefix);
}

export function prepareWindowsCliSessionPath(userDataPath: string): string | undefined {
  if (process.platform !== "win32") return undefined;

  try {
    const profile = JSON.parse(readFileSync(clientProfilesPath(userDataPath), "utf8")) as {
      schemaVersion?: unknown;
      encrypted?: unknown;
    } | null;
    if (profile?.schemaVersion !== 1 || typeof profile.encrypted !== "string") return undefined;
    const cipherText = Buffer.from(profile.encrypted, "base64");
    if (cipherText.length <= envelopePrefix.length || !hasDpapiPrefix(cipherText) || cipherText.toString("base64") !== profile.encrypted) {
      return undefined;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }

  // A Windows CLI with no legacy profile does not need the GUI's Chromium key.
  const cliSessionPath = path.join(userDataPath, "agent-cli-session");
  mkdirSync(cliSessionPath, { recursive: true });
  return cliSessionPath;
}

function runDpapi(operation: "Protect" | "Unprotect", input: Buffer): Promise<Buffer> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $outputBytes = [System.Security.Cryptography.ProtectedData]::${operation}(
      $inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($outputBytes))
  `;

  return new Promise((resolve, reject) => {
    let inputError = false;
    const child = execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      env: minimalSpawnEnvironment(),
      maxBuffer,
      timeout,
      windowsHide: true,
    }, (error, stdout) => {
      const output = Buffer.from(stdout, "base64");
      if (error || inputError || output.length === 0 || output.toString("base64") !== stdout) {
        return reject(new Error("Windows pairing profile protection failed"));
      }
      resolve(output);
    });
    child.stdin?.on("error", () => { inputError = true; });
    child.stdin?.end(input.toString("base64"));
  });
}

export function createWindowsPairingStorage(legacyStorage: DesktopSafeStorage): PairingProfileStorage {
  if (process.platform !== "win32") return legacyStorage;

  // Current-user DPAPI works across a cold CLI and GUI while Electron is still
  // initializing the Chromium key for a new profile.
  return {
    isEncryptionAvailable: () => true,
    async encryptString(plainText) {
      const encrypted = await runDpapi("Protect", Buffer.from(plainText, "utf8"));
      return Buffer.concat([envelopePrefix, encrypted]);
    },
    async decryptString(cipherText) {
      if (!hasDpapiPrefix(cipherText)) {
        return legacyStorage.decryptString(cipherText);
      }
      return (await runDpapi("Unprotect", cipherText.subarray(envelopePrefix.length))).toString("utf8");
    },
  };
}
