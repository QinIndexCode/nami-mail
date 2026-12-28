import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { minimalSpawnEnvironment } from "./spawn-environment.mjs";

/**
 * Main-process notification sound playback.
 *
 * The renderer's Web Audio API can only play when the window is focused and the
 * AudioContext has been unlocked by a user gesture. New-mail notifications
 * almost always arrive when the window is NOT focused, so a renderer-side sound
 * never plays and Windows falls back to its default. Generating WAV data here
 * and playing it through a system command works regardless of window focus or
 * AudioContext state — and it removes any need to ship audio assets.
 */

export const CUSTOM_NOTIFICATION_SOUNDS = [
  "soft",
  "bright",
  "chime",
  "bubble",
  "calm",
  "ping",
] as const;

export type CustomNotificationSound = (typeof CUSTOM_NOTIFICATION_SOUNDS)[number];

export function isCustomNotificationSound(sound: unknown): sound is CustomNotificationSound {
  return typeof sound === "string" && (CUSTOM_NOTIFICATION_SOUNDS as readonly string[]).includes(sound);
}

type ToneSpec = { freq: number; start: number; duration: number; volume: number };

const softTones: ToneSpec[] = [
  { freq: 659.25, start: 0.025, duration: 0.23, volume: 0.75 },
  { freq: 783.99, start: 0.145, duration: 0.34, volume: 0.60 },
];

const brightTones: ToneSpec[] = [
  { freq: 880, start: 0.025, duration: 0.14, volume: 0.75 },
  { freq: 1174.66, start: 0.125, duration: 0.18, volume: 0.65 },
  { freq: 1567.98, start: 0.245, duration: 0.28, volume: 0.50 },
];

const chimeTones: ToneSpec[] = [
  { freq: 1046.50, start: 0.025, duration: 0.22, volume: 0.70 },
  { freq: 1318.51, start: 0.125, duration: 0.35, volume: 0.55 },
  { freq: 2093.00, start: 0.135, duration: 0.20, volume: 0.25 },
];

const bubbleTones: ToneSpec[] = [
  { freq: 587.33, start: 0.025, duration: 0.08, volume: 0.65 },
  { freq: 1174.66, start: 0.075, duration: 0.16, volume: 0.75 },
];

const calmTones: ToneSpec[] = [
  { freq: 440.00, start: 0.025, duration: 0.22, volume: 0.50 },
  { freq: 554.37, start: 0.095, duration: 0.26, volume: 0.45 },
  { freq: 659.25, start: 0.165, duration: 0.34, volume: 0.40 },
];

const pingTones: ToneSpec[] = [
  { freq: 783.99, start: 0.025, duration: 0.32, volume: 0.70 },
  { freq: 1567.98, start: 0.025, duration: 0.15, volume: 0.22 },
];

const toneMap: Record<CustomNotificationSound, ToneSpec[]> = {
  soft: softTones,
  bright: brightTones,
  chime: chimeTones,
  bubble: bubbleTones,
  calm: calmTones,
  ping: pingTones,
};

/** Generates a 16-bit PCM mono WAV buffer for the given tone specification. */
export function generateNotificationSoundWav(sound: CustomNotificationSound): Buffer {
  const sampleRate = 44100;
  const tones = toneMap[sound] ?? softTones;
  const totalDuration = Math.max(...tones.map((t) => t.start + t.duration)) + 0.03;
  const totalSamples = Math.ceil(totalDuration * sampleRate);
  const dataSize = totalSamples * 2; // 16-bit mono

  const samples = new Float32Array(totalSamples);
  for (const tone of tones) {
    const startSample = Math.floor(tone.start * sampleRate);
    const durationSamples = Math.floor(tone.duration * sampleRate);
    const fadeSamples = Math.floor(0.015 * sampleRate);
    for (let i = 0; i < durationSamples; i++) {
      const idx = startSample + i;
      if (idx >= totalSamples) break;
      const t = i / sampleRate;
      // Exponential envelope: ramp up over 15ms, then ramp down to silence.
      let envelope: number;
      if (i < fadeSamples) {
        envelope = 0.0001 * Math.pow(tone.volume / 0.0001, i / fadeSamples);
      } else {
        const progress = (i - fadeSamples) / (durationSamples - fadeSamples);
        envelope = tone.volume * Math.pow(0.0001 / tone.volume, progress);
      }
      samples[idx] = (samples[idx] ?? 0) + Math.sin(2 * Math.PI * tone.freq * t) * envelope;
    }
  }

  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < totalSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buffer.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buffer;
}

const soundFilePathCache: Partial<Record<CustomNotificationSound, string>> = {};

let soundCacheDir: string | undefined;

function getSoundCacheDir(): string {
  if (soundCacheDir && existsSync(soundCacheDir)) return soundCacheDir;
  soundCacheDir = mkdtempSync(path.join(tmpdir(), "nami-sound-"));
  return soundCacheDir;
}

/** Removes the private temporary directory holding generated notification WAVs. */
export function cleanupNotificationSoundCache(): void {
  if (!soundCacheDir) return;
  try {
    rmSync(soundCacheDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on shutdown.
  } finally {
    soundCacheDir = undefined;
    for (const key of Object.keys(soundFilePathCache) as CustomNotificationSound[]) {
      delete soundFilePathCache[key];
    }
  }
}

function windowsPowerShellPath(): string {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Lazily generates and caches the WAV file for the given sound in a private directory. */
export function getNotificationSoundFile(sound: CustomNotificationSound): string | undefined {
  const cached = soundFilePathCache[sound];
  if (cached && existsSync(cached)) return cached;
  try {
    const filePath = path.join(getSoundCacheDir(), `nami-notification-${sound}.wav`);
    const wav = generateNotificationSoundWav(sound);
    writeFileSync(filePath, wav, { mode: 0o600 });
    soundFilePathCache[sound] = filePath;
    return filePath;
  } catch {
    return undefined;
  }
}

/** Injectable player command runner (defaults to child_process.execFile). */
export type PlayerRunner = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number },
  callback: (error: Error | null) => void,
) => unknown;

/** Plays a notification sound from the main process using a system command.
 * Resolves true when the playback command completed successfully, false when
 * the file could not be written or the player command failed — the caller must
 * fall back to the OS notification sound instead of staying silent. */
export function playCustomNotificationSound(
  sound: CustomNotificationSound,
  runExecFile: PlayerRunner = execFile,
): Promise<boolean> {
  return new Promise((resolve) => {
    const filePath = getNotificationSoundFile(sound);
    if (!filePath) {
      resolve(false);
      return;
    }
    const env = { ...minimalSpawnEnvironment(), NAMI_SOUND_PATH: filePath };
    let file: string;
    let args: string[];
    if (process.platform === "win32") {
      // Pass the path via environment variable instead of interpolating it into
      // the command string, and resolve PowerShell by absolute system path.
      file = windowsPowerShellPath();
      args = ["-NoProfile", "-NonInteractive", "-Command", "(New-Object Media.SoundPlayer $env:NAMI_SOUND_PATH).PlaySync()"];
    } else if (process.platform === "darwin") {
      file = "/usr/bin/afplay";
      args = [filePath];
    } else {
      file = "aplay";
      args = [filePath];
    }
    // Hard cap so a wedged player process can never delay the notification
    // indefinitely; the caller shows the notification once this settles.
    runExecFile(file, args, { env, timeout: 4000 }, (error) => {
      if (error && process.platform !== "win32" && process.platform !== "darwin") {
        // Fall back to paplay on Linux systems running PipeWire/PulseAudio without aplay.
        runExecFile("paplay", [filePath], { env, timeout: 4000 }, (fallbackError) => {
          resolve(!fallbackError);
        });
        return;
      }
      resolve(!error);
    });
  });
}

const WIN32_PLAYER_WARMUP_MS = 10_000;

/** Prepares the sound pipeline before the first real notification arrives:
 * generates all WAV files up front (so a later tmp-dir failure surfaces in
 * the diagnostics log immediately instead of silently at notification time)
 * and, on Windows, pre-starts PowerShell once so the first real playback
 * skips its ~1.5s cold start. Best effort — failures are ignored because the
 * caller logs them again when an actual notification needs the sound. */
export function warmUpNotificationSoundPlayer(runExecFile: PlayerRunner = execFile): void {
  for (const sound of CUSTOM_NOTIFICATION_SOUNDS) {
    getNotificationSoundFile(sound);
  }
  if (process.platform !== "win32") return;
  runExecFile(
    windowsPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    { env: minimalSpawnEnvironment(), timeout: WIN32_PLAYER_WARMUP_MS },
    () => undefined,
  );
}
