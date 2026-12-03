/** Pure helpers for chat composer file/image attachments (paste, drag-and-drop, file picker). */

export const MAX_CHAT_ATTACHMENTS = 5;
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "text/csv": "csv",
};

export function isImageMime(mime?: string): boolean {
  return Boolean(mime && mime.startsWith("image/"));
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Produce a safe, unique filename inside `.lab/attachments` while preserving a useful extension. */
export function sanitizeAttachmentName(rawName: string, mime?: string, nonce?: string): string {
  const leaf = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = leaf.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  const fallbackBase = isImageMime(mime) ? "pasted-image" : "attachment";
  const extFromMime = mime ? MIME_EXT[mime.toLowerCase()] : undefined;

  let base = cleaned || fallbackBase;
  let ext = "";
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    ext = base.slice(dot + 1).toLowerCase();
    base = base.slice(0, dot);
  } else if (extFromMime) {
    ext = extFromMime;
  }

  const trimmedBase = (base.replace(/^\.+/, "") || fallbackBase).slice(0, 60);
  const tag = nonce ?? Date.now().toString(36);
  return ext ? `${tag}-${trimmedBase}.${ext}` : `${tag}-${trimmedBase}`;
}

/** Validate incoming files against per-file size and total attachment count caps. */
export function validateAttachments(
  existingCount: number,
  incoming: File[],
): { accepted: File[]; error: string | null } {
  const accepted: File[] = [];
  const errors: string[] = [];

  for (const file of incoming) {
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      errors.push(`${file.name || "File"} is larger than ${MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
      continue;
    }
    if (existingCount + accepted.length >= MAX_CHAT_ATTACHMENTS) {
      errors.push(`You can attach up to ${MAX_CHAT_ATTACHMENTS} files per message.`);
      break;
    }
    accepted.push(file);
  }

  return {
    accepted,
    error: errors.length ? errors[0]! : null,
  };
}

/** Extract files from a paste or drop DataTransfer, supporting both `.files` and `.items`. */
export function extractClipboardFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  if (dt.files && dt.files.length > 0) return Array.from(dt.files);
  if (!dt.items) return [];
  const out: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue;
    const f = item.getAsFile();
    if (f) out.push(f);
  }
  return out;
}
