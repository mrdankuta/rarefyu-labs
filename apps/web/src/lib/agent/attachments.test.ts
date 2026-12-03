import { describe, expect, test } from "bun:test";
import {
  extractClipboardFiles,
  formatFileSize,
  isImageMime,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  sanitizeAttachmentName,
  validateAttachments,
} from "./attachments";

describe("chat attachment helpers", () => {
  test("isImageMime and formatFileSize", () => {
    expect(isImageMime("image/png")).toBe(true);
    expect(isImageMime("image/webp")).toBe(true);
    expect(isImageMime("application/pdf")).toBe(false);
    expect(isImageMime(undefined)).toBe(false);

    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  test("sanitizeAttachmentName keeps safe names, adds extension from mime, and strips paths", () => {
    expect(sanitizeAttachmentName("", "image/png", "abc")).toBe("abc-pasted-image.png");
    expect(sanitizeAttachmentName("../weird/path/My Screen Shot!.png", "image/png", "abc")).toBe("abc-My-Screen-Shot-.png");
    expect(sanitizeAttachmentName("notes", "text/markdown", "xyz")).toBe("xyz-notes.md");
    expect(sanitizeAttachmentName("", "application/octet-stream", "n1")).toBe("n1-attachment");
  });

  test("validateAttachments enforces size and count limits", () => {
    const small = new File(["ok"], "a.png", { type: "image/png" });
    const huge = new File([new Uint8Array(MAX_CHAT_ATTACHMENT_BYTES + 1)], "huge.png", { type: "image/png" });

    expect(validateAttachments(0, [small])).toEqual({ accepted: [small], error: null });

    const overSize = validateAttachments(0, [huge, small]);
    expect(overSize.accepted).toEqual([small]);
    expect(overSize.error).toContain("huge.png");

    const many = Array.from({ length: MAX_CHAT_ATTACHMENTS + 1 }, (_, i) => new File(["x"], `f${i}.txt`, { type: "text/plain" }));
    const overCount = validateAttachments(1, many);
    expect(overCount.accepted).toHaveLength(MAX_CHAT_ATTACHMENTS - 1);
    expect(overCount.error).toContain(String(MAX_CHAT_ATTACHMENTS));
  });

  test("extractClipboardFiles reads .files or falls back to .items", () => {
    const f1 = new File(["img"], "clip.png", { type: "image/png" });
    expect(extractClipboardFiles({ files: [f1] } as unknown as DataTransfer)).toEqual([f1]);
    expect(
      extractClipboardFiles({
        files: [],
        items: [
          { kind: "string", getAsFile: () => null },
          { kind: "file", getAsFile: () => f1 },
        ],
      } as unknown as DataTransfer),
    ).toEqual([f1]);
    expect(extractClipboardFiles(null)).toEqual([]);
  });
});
