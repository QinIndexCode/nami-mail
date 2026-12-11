const junkUse = "\\junk";
const spamUse = "\\spam";

export function isJunkMailbox(path: string, specialUse?: string | null): boolean {
  const use = specialUse?.toLowerCase();
  if (use) return use === junkUse || use === spamUse;
  return /(?:^|[/\\])(?:junk|spam|垃圾邮件)$/i.test(path.trim());
}

export function findJunkFolder<T extends { path: string; specialUse?: string | null }>(folders: readonly T[]): T | undefined {
  return folders.find((folder) => folder.specialUse?.toLowerCase() === junkUse)
    ?? folders.find((folder) => folder.specialUse?.toLowerCase() === spamUse)
    ?? folders.find((folder) => isJunkMailbox(folder.path, folder.specialUse));
}
