import { describe, expect, it } from "vitest";
import { sameFlagsSet } from "../src/sync-flags-set.js";

describe("sameFlagsSet", () => {
  it("treats flags as unordered sets regardless of ordering or duplicates", () => {
    expect(sameFlagsSet(JSON.stringify(["\\Seen", "\\Flagged"]), ["\\Flagged", "\\Seen"])).toBe(true);
    expect(sameFlagsSet(JSON.stringify(["\\Seen", "\\Seen"]), ["\\Seen"])).toBe(true);
    expect(sameFlagsSet(JSON.stringify([]), [])).toBe(true);
  });

  it("detects added, removed, or changed flags", () => {
    expect(sameFlagsSet(JSON.stringify(["\\Seen"]), [])).toBe(false);
    expect(sameFlagsSet(JSON.stringify(["\\Seen"]), ["\\Seen", "\\Flagged"])).toBe(false);
    expect(sameFlagsSet(JSON.stringify(["\\Answered"]), ["\\Flagged"])).toBe(false);
  });

  it("returns false for invalid, non-string, or non-array stored values", () => {
    expect(sameFlagsSet(null, [])).toBe(false);
    expect(sameFlagsSet(undefined, [])).toBe(false);
    expect(sameFlagsSet("{not-json", [])).toBe(false);
    expect(sameFlagsSet(JSON.stringify({ seen: true }), [])).toBe(false);
    expect(sameFlagsSet(JSON.stringify([123]), ["123"])).toBe(false);
  });
});
