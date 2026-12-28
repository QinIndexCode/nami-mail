/**
 * Compares a stored JSON flags array with a freshly fetched IMAP flags list
 * as unordered sets so legacy unsorted rows do not trigger spurious metadata
 * refreshes or duplicate Agent source events on sync.
 */
export function sameFlagsSet(storedFlagsJson: unknown, nextFlags: readonly string[]): boolean {
  if (typeof storedFlagsJson !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedFlagsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  const stored = new Set(parsed.filter((flag): flag is string => typeof flag === "string"));
  const next = new Set(nextFlags);
  if (stored.size !== next.size) return false;
  for (const flag of next) {
    if (!stored.has(flag)) return false;
  }
  return true;
}
