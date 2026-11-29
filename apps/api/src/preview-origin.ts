import { createHmac } from "node:crypto";
import { originAllowed, publicOrigins } from "./origin";

/**
 * Separate preview origin (spec #56, ticket #66). OFF unless PREVIEW_ORIGIN_TEMPLATE is set.
 *
 *   PREVIEW_ORIGIN_TEMPLATE=https://p-{label}.rarefytech.com   one origin PER WORKSPACE ("per-workspace")
 *   PREVIEW_ORIGIN_TEMPLATE=https://preview.example.com        one origin for all previews ("shared")
 *
 * The template is a bare origin (scheme, host, optional port; no path). `{label}` (at most once, inside the first host
 * label) is the workspace's host label: a stable 128-bit HMAC of its id, so the origin (and with it localStorage) survives
 * the 30-minute token refresh, differs between workspaces, and reveals nothing. The signed token (#60) stays in the path
 * (/preview/<token>/...) and remains the credential: expiry, port and generation are checked exactly as before, and in
 * per-workspace mode the token's workspace must also be the one the host label names.
 *
 * Routing by Host: on a preview host ONLY /preview/* exists; on any other host /preview/* does not.
 */
export type PreviewOriginMode = "per-workspace" | "shared";
export type PreviewOriginConfig = {
  mode: PreviewOriginMode;
  template: string;
  /** Host (with port, lower-case) -> `{label}` for a per-workspace match, `{}` for the shared host, null when it is not a preview host. */
  classify(host: string | null | undefined): { label?: string } | null;
  /** The origin a workspace's preview is served from. */
  originFor(sessionId: string): string;
};

const LABEL = "{label}";
const HOST_OK = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$|^localhost$/;

export function workspaceLabel(sessionId: string): string {
  const secret = process.env.PREVIEW_SECRET ?? "dev-only-insecure-preview-secret";
  return createHmac("sha256", secret).update(`preview-host:${sessionId}`).digest("hex").slice(0, 32);
}

const cache = new Map<string, PreviewOriginConfig>();

/** null = off. Throws on a template that cannot be trusted (the API refuses to start, rather than serve previews wrongly). */
export function previewOriginConfig(env: Record<string, string | undefined> = process.env): PreviewOriginConfig | null {
  const raw = env.PREVIEW_ORIGIN_TEMPLATE?.trim();
  if (!raw) return null;
  const hit = cache.get(raw);
  if (hit) return hit;
  const bad = (why: string): never => { throw new Error(`PREVIEW_ORIGIN_TEMPLATE "${raw}" is invalid: ${why}`); };
  const m = /^(https?):\/\/([^/?#@]+)$/.exec(raw);
  if (!m) return bad("must be a bare http(s) origin such as https://p-{label}.example.com");
  const [, scheme, hostPort] = m as unknown as [string, string, string];
  const parts = raw.split(LABEL).length - 1;
  if (parts > 1) bad("{label} may appear only once");
  const pm = /^([^:]+)(:\d{1,5})?$/.exec(hostPort);
  if (!pm) return bad("bad host or port");
  const [, hostTpl, port = ""] = pm as unknown as [string, string, string | undefined];
  const hostCheck = hostTpl.replace(LABEL, "x").toLowerCase();
  if (hostCheck !== hostTpl.replace(LABEL, "x") || !HOST_OK.test(hostCheck)) bad("host must be a lower-case DNS name (no wildcards)");
  if (parts === 1 && !hostTpl.split(".")[0]!.includes(LABEL)) bad("{label} must be inside the first host label");
  if (parts === 1 && hostTpl.split(".").length < 2) bad("{label} needs a domain");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("^" + esc(hostTpl).replace(esc(LABEL), "([a-f0-9]{32})") + esc(port) + "$");
  const cfg: PreviewOriginConfig = {
    mode: parts === 1 ? "per-workspace" : "shared",
    template: raw,
    classify(host) {
      const m = re.exec((host ?? "").toLowerCase());
      return m ? (m[1] ? { label: m[1] } : {}) : null;
    },
    originFor: (id) => raw.replace(LABEL, workspaceLabel(id)),
  };
  cache.set(raw, cfg);
  return cfg;
}

/** The absolute preview URL for a signed token, or the same-origin path when the mode is off. */
export function previewUrlFor(sessionId: string, token: string, cfg = previewOriginConfig()): string {
  return `${cfg ? cfg.originFor(sessionId) : ""}/preview/${token}/`;
}

export type PreviewIsolation = "off" | "shared" | "origin";
export const previewIsolationOf = (cfg = previewOriginConfig()): PreviewIsolation => (cfg ? (cfg.mode === "per-workspace" ? "origin" : "shared") : "off");

const NOT_FOUND = () => new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json", "x-content-type-options": "nosniff" } });
const REFUSED = () => new Response(JSON.stringify({ error: "cross-site request refused", code: "bad_origin" }), { status: 403, headers: { "content-type": "application/json" } });
const IS_PREVIEW_PATH = /^\/preview(\/|$)/;

/**
 * Host-based routing for every request (HTTP and websocket upgrade). Returns the refusal, or null to carry on.
 *  - preview host, not /preview/...  -> 404 (the preview host serves nothing of the lab)
 *  - other host, /preview/...        -> 404 (the lab host serves no previews in this mode)
 *  - lab host, request made BY a preview page (its Origin is a preview origin; or a same-site / cross-site sub-resource
 *    request, i.e. not a navigation, that is not the lab's own) -> 403. Matters when the preview origin shares a registrable domain with the lab: SameSite=Lax
 *    cookies would otherwise ride along on a no-cors / GET fetch from the student's page.
 */
export function routeByHost(req: Request, cfg: PreviewOriginConfig | null = previewOriginConfig()): Response | null {
  if (!cfg) return null;
  const url = new URL(req.url);
  const host = (req.headers.get("host") ?? url.host).toLowerCase();
  const onPreview = cfg.classify(host) !== null;
  const previewPath = IS_PREVIEW_PATH.test(url.pathname);
  if (onPreview !== previewPath) return NOT_FOUND();
  if (onPreview) return null;
  const origin = req.headers.get("origin");
  if (origin) {
    try { if (cfg.classify(new URL(origin).host) !== null) return REFUSED(); } catch { /* unparseable origins are handled by the strict check */ }
  }
  const site = req.headers.get("sec-fetch-site")?.toLowerCase();
  if ((site === "same-site" || site === "cross-site") && req.headers.get("sec-fetch-mode")?.toLowerCase() !== "navigate") {
    if (!(origin && originAllowed({ origin, host, secFetchSite: "same-origin" }))) return REFUSED();
  }
  return null;
}

/** Origin rule on the preview host: nothing, or the page's own origin. (Shared mode also takes the opaque "null" of the sandbox.) */
export function originOkOnPreviewHost(origin: string | null | undefined, host: string, cfg: PreviewOriginConfig): boolean {
  if (origin === undefined || origin === null || origin === "") return true;
  if (origin === "null") return cfg.mode === "shared";
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase() && new URL(origin).origin === origin.trim().toLowerCase(); } catch { return false; }
}

/** `frame-ancestors` source list: the lab's own origins. With none configured, nothing may frame a preview (fail closed). */
export function labFrameAncestors(env: string | undefined = process.env.PUBLIC_ORIGINS): string {
  const o = publicOrigins(env);
  return o.length ? o.join(" ") : "'none'";
}

/** A reason the API must not start with this environment, or null. Previews can only be framed by PUBLIC_ORIGINS, so a template without them would serve blank panes. */
export function previewOriginBootProblem(env: Record<string, string | undefined> = process.env): string | null {
  if (!previewOriginConfig(env)) return null;
  return publicOrigins(env.PUBLIC_ORIGINS ?? "").length ? null : "PREVIEW_ORIGIN_TEMPLATE is set but PUBLIC_ORIGINS is empty or invalid: set PUBLIC_ORIGINS to the lab's origin (e.g. https://ailabs.example.com), otherwise no page may frame the preview";
}
