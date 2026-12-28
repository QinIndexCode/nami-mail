import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import test from "node:test";
import { CUSTOM_NOTIFICATION_SOUNDS, generateNotificationSoundWav, getNotificationSoundFile, playCustomNotificationSound, warmUpNotificationSoundPlayer, type PlayerRunner } from "../src/desktop-notification-sound.mts";

/** Minimal RIFF/WAVE reader so the assertions describe the container, not offsets. */
function readWavHeader(buffer: Buffer) {
  return {
    riff: buffer.toString("ascii", 0, 4),
    riffSize: buffer.readUInt32LE(4),
    wave: buffer.toString("ascii", 8, 12),
    format: buffer.toString("ascii", 12, 16),
    formatSize: buffer.readUInt32LE(16),
    audioFormat: buffer.readUInt16LE(20),
    channels: buffer.readUInt16LE(22),
    sampleRate: buffer.readUInt32LE(24),
    byteRate: buffer.readUInt32LE(28),
    blockAlign: buffer.readUInt16LE(32),
    bitsPerSample: buffer.readUInt16LE(34),
    data: buffer.toString("ascii", 36, 40),
    dataSize: buffer.readUInt32LE(40),
  };
}

test("generates a valid 16-bit mono PCM WAV container", () => {
  const buffer = generateNotificationSoundWav("soft");
  const { riffSize, dataSize, ...fields } = readWavHeader(buffer);
  assert.deepEqual(fields, {
    riff: "RIFF",
    wave: "WAVE",
    format: "fmt ",
    formatSize: 16,
    audioFormat: 1,
    channels: 1,
    sampleRate: 44100,
    byteRate: 88200,
    blockAlign: 2,
    bitsPerSample: 16,
    data: "data",
  });
  // Sizes must agree with each other and with the buffer that was allocated.
  assert.equal(riffSize, 36 + dataSize);
  assert.equal(buffer.length, 44 + dataSize);
  assert.equal(dataSize, buffer.length - 44);
});

test("renders distinct, non-silent audio for each sound", () => {
  const peak = (buffer: Buffer) => {
    let max = 0;
    for (let offset = 44; offset < buffer.length; offset += 2) {
      max = Math.max(max, Math.abs(buffer.readInt16LE(offset)));
    }
    return max;
  };

  for (const sound of CUSTOM_NOTIFICATION_SOUNDS) {
    const wav = generateNotificationSoundWav(sound);
    // Stays inside int16 with headroom and has standard notification amplitude.
    assert.ok(peak(wav) >= 15000 && peak(wav) <= 32000, `${sound} expected to have standard notification peak`);
    // The envelope must start and end at silence, so the tone never clicks.
    assert.equal(wav.readInt16LE(44), 0, `${sound} expected to start with zero`);
    assert.equal(wav.readInt16LE(wav.length - 2), 0, `${sound} expected to end with zero`);
  }
});

test("caches the generated file and reuses it across calls", () => {
  const first = getNotificationSoundFile("bright");
  assert.ok(first, "expected a generated sound file path");
  assert.ok(existsSync(first));
  assert.ok(statSync(first).size > 44);
  assert.equal(getNotificationSoundFile("bright"), first);
  assert.notEqual(getNotificationSoundFile("soft"), first);
});

function stubExec(outcome: "success" | "failure", seen: { file?: string; args?: readonly string[]; env?: NodeJS.ProcessEnv; timeout?: number }): PlayerRunner {
  return (file, args, options, callback) => {
    seen.file = file;
    seen.args = args;
    seen.env = options.env;
    seen.timeout = options.timeout;
    queueMicrotask(() => callback(outcome === "success" ? null : new Error("player failed")));
  };
}

test("playCustomNotificationSound resolves true after a successful playback", async () => {
  const seen: { file?: string; args?: readonly string[]; env?: NodeJS.ProcessEnv; timeout?: number } = {};
  const result = await playCustomNotificationSound("soft", stubExec("success", seen));
  assert.equal(result, true);
  // Windows guards: the sound path is passed via NAMI_SOUND_PATH (no shell
  // interpolation) and the call is hard-capped so a wedged player can never
  // delay the notification indefinitely.
  assert.ok(seen.env?.NAMI_SOUND_PATH?.includes("nami-notification-soft.wav"));
  assert.ok(seen.file && seen.file.length > 0);
  assert.equal(seen.timeout, 4000);
});

test("playCustomNotificationSound resolves false when the player fails", async () => {
  const seen: { file?: string; args?: readonly string[]; env?: NodeJS.ProcessEnv; timeout?: number } = {};
  const result = await playCustomNotificationSound("bright", stubExec("failure", seen));
  assert.equal(result, false);
});

test("warmUpNotificationSoundPlayer pre-starts the OS player without waiting", async () => {
  let completed = false;
  warmUpNotificationSoundPlayer((_file, _args, _options, callback) => {
    completed = true;
    callback(null);
  });
  // Fire-and-forget: the warm-up must not block the caller.
  assert.equal(completed, true);
});
