/** What to do with a file before it reaches the editor: normal, reduced features, read-only, or a placeholder. */
export type GuardMode = "normal" | "large" | "readonly" | "binary";
export interface Guard { mode: GuardMode; reason?: string }

/** Past this many characters we keep editing but drop the costly extras (lint, whitespace marks, wrapping). */
export const LARGE_CHARS = 200_000;
/** Past this the file opens read-only: typing into a doc this size on a student laptop is miserable. */
export const READONLY_CHARS = 1_000_000;
const LONG_LINE = 5_000;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|pdf|zip|gz|tgz|tar|7z|rar|mp3|wav|ogg|mp4|mov|webm|woff2?|ttf|otf|eot|bin|exe|dll|so|dylib|wasm|sqlite3?|db|class|jar|pyc)$/i;

export function classifyFile(path: string, content: string, truncated: boolean): Guard {
  if (BINARY_EXT.test(path)) return { mode: "binary", reason: "Binary file: it can't be edited as text." };
  if (content.slice(0, 8192).includes("\u0000")) return { mode: "binary", reason: "This looks like a binary file, so it is not shown as text." };
  // The API sends only the first part of a big file. Saving that would silently cut the rest off the disk.
  if (truncated) return { mode: "readonly", reason: "File is too large to edit here: showing the first part, read-only." };
  if (content.length > READONLY_CHARS) return { mode: "readonly", reason: "Large file: opened read-only." };
  if (content.length > LARGE_CHARS || maxLine(content) > LONG_LINE) return { mode: "large", reason: "Large file: some editor features are turned off." };
  return { mode: "normal" };
}

function maxLine(s: string): number {
  let max = 0, start = 0;
  for (let i = s.indexOf("\n"); ; i = s.indexOf("\n", start)) {
    const end = i < 0 ? s.length : i;
    if (end - start > max) max = end - start;
    if (i < 0) return max;
    start = i + 1;
  }
}

export function detectEol(s: string): "LF" | "CRLF" {
  const i = s.indexOf("\n");
  return i > 0 && s[i - 1] === "\r" ? "CRLF" : "LF";
}
