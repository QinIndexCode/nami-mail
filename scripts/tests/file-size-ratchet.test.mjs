import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { monolithRatchets } from "../file-size-ratchet.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** ESLint max-lines ruler: physical lines, final line counts even without \n. */
function physicalLineCount(text) {
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

test("frozen files match their recorded line budget", () => {
  const drift = [];
  for (const [file, budget] of monolithRatchets) {
    const actual = physicalLineCount(readFileSync(join(repoRoot, file), "utf8"));
    if (actual !== budget) {
      drift.push(`${file}: recorded ${budget}, actual ${actual}`);
    }
  }
  assert.deepEqual(
    drift,
    [],
    `Frozen-file line budgets drifted:\n${drift.join("\n")}\n` +
      "If a file grew, split it rather than raising the budget. If it shrank, " +
      "lower the number in scripts/file-size-ratchet.mjs in this PR.",
  );
});
