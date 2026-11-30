import { MAX_SEAT_CODE_TTL_MIN } from "./seats";

/**
 * Validation of what an admin sends to create or re-key seats (dashboard, #seat-management). Pure: no I/O, and no error
 * message ever contains (or is derived from) a key. Labels are shown to other admins and exported to CSV, so control
 * characters are refused outright; markup, formulas and commas are legal data and are escaped where they are rendered.
 */
export const MAX_SEATS_PER_CALL = 500;
export const MAX_LABEL_LEN = 80;
export const MIN_KEY_LEN = 8;
export const MAX_KEY_LEN = 512;

// Control characters (C0, DEL, C1), Unicode line/paragraph separators, and bidi overrides/isolates that can reorder text.
// eslint-disable-next-line no-control-regex
const BAD_LABEL_CHAR = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f" + String.fromCharCode(0x2028, 0x2029) + String.fromCharCode(0x202a) + "-" + String.fromCharCode(0x202e) + String.fromCharCode(0x2066) + "-" + String.fromCharCode(0x2069) + "]");
// A key is printable ASCII with no whitespace at all (so a stray newline or a pasted trailing space is an error, not a silent edit).
const KEY_SHAPE = /^[!-~]+$/;

export type KeyCheck = { ok: true; key: string } | { ok: false; error: string };
export function validateKey(key: unknown): KeyCheck {
  if (typeof key !== "string" || !key) return { ok: false, error: "a key is required" };
  if (key.length < MIN_KEY_LEN) return { ok: false, error: `a key must be at least ${MIN_KEY_LEN} characters` };
  if (key.length > MAX_KEY_LEN) return { ok: false, error: `a key must be at most ${MAX_KEY_LEN} characters` };
  if (!KEY_SHAPE.test(key)) return { ok: false, error: "a key must be printable ASCII with no spaces, line breaks or control characters" };
  return { ok: true, key };
}

export type LabelCheck = { ok: true; label: string } | { ok: false; error: string };
export function validateLabel(label: unknown): LabelCheck {
  if (typeof label !== "string") return { ok: false, error: "a label is required" };
  const t = label.trim();
  if (!t) return { ok: false, error: "a label is required" };
  if (t.length > MAX_LABEL_LEN) return { ok: false, error: `a label must be at most ${MAX_LABEL_LEN} characters` };
  if (BAD_LABEL_CHAR.test(t)) return { ok: false, error: "a label cannot contain control characters or line breaks" };
  return { ok: true, label: t };
}

export type NewSeats = { ok: true; seats: { label: string; key: string }[]; expiresInMin: number | undefined } | { ok: false; error: string };

/** `{seats:[{label, key?}], sharedKey?, expiresInMin?}`: a seat's own key wins over the shared one. Errors name the 1-based row, never a key. */
export function validateNewSeats(body: unknown): NewSeats {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send {seats:[{label,key?}], sharedKey?, expiresInMin?}" };
  const b = body as { seats?: unknown; sharedKey?: unknown; expiresInMin?: unknown };
  if (!Array.isArray(b.seats) || b.seats.length < 1 || b.seats.length > MAX_SEATS_PER_CALL) return { ok: false, error: `send 1-${MAX_SEATS_PER_CALL} seats` };
  let shared: string | undefined;
  if (b.sharedKey !== undefined && b.sharedKey !== null && b.sharedKey !== "") {
    const k = validateKey(b.sharedKey);
    if (!k.ok) return { ok: false, error: `shared key: ${k.error}` };
    shared = k.key;
  }
  let expiresInMin: number | undefined;
  if (b.expiresInMin !== undefined) {
    const m = b.expiresInMin;
    if (!(typeof m === "number" && Number.isInteger(m) && m >= 1 && m <= MAX_SEAT_CODE_TTL_MIN)) return { ok: false, error: `expiresInMin must be a whole number of minutes, 1-${MAX_SEAT_CODE_TTL_MIN}` };
    expiresInMin = m;
  }
  const seen = new Map<string, number>();
  const seats: { label: string; key: string }[] = [];
  for (let i = 0; i < b.seats.length; i++) {
    const row = b.seats[i];
    const at = `row ${i + 1}`;
    if (!row || typeof row !== "object" || Array.isArray(row)) return { ok: false, error: `${at}: expected {label,key?}` };
    const l = validateLabel((row as { label?: unknown }).label);
    if (!l.ok) return { ok: false, error: `${at}: ${l.error}` };
    const dupKey = l.label.toLowerCase();
    if (seen.has(dupKey)) return { ok: false, error: `${at}: duplicate label (same as row ${seen.get(dupKey)})` };
    seen.set(dupKey, i + 1);
    const own = (row as { key?: unknown }).key;
    if (own === undefined || own === null || own === "") {
      if (shared === undefined) return { ok: false, error: `${at}: no key (give this seat a key or send a shared key)` };
      seats.push({ label: l.label, key: shared });
      continue;
    }
    const k = validateKey(own);
    if (!k.ok) return { ok: false, error: `${at}: ${k.error}` };
    seats.push({ label: l.label, key: k.key });
  }
  return { ok: true, seats, expiresInMin };
}
