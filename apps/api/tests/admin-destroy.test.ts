import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { readAdminAudit, resetAdminAuditClock } from "../src/admin-audit";
import { clearAdminWorkspaceCaches, setOwnerEmailResolver } from "../src/admin-workspaces";
import { clearEnded, listEnded } from "../src/ended-workspaces";
import { clearPlaygrounds, createPlayground, getPlayground } from "../src/playgrounds";
import { addSeats, resetSeatsCache } from "../src/seats";
import { clearTeach } from "../src/teach";
import { ADMIN_AUTH } from "./setup";

const adminH = { "x-test-user": "adm1", "x-test-email": "Boss@x.co", "x-test-role": "admin" };
const memberH = { "x-test-user": "stu", "x-test-email": "stu@x.co", "x-test-verified": "1" };
const destroy = (id: string, headers: Record<string, string> = adminH) => app.request(`/api/dash/workspaces/${id}/destroy`, { method: "POST", headers });
const ID = "11111111-2222-3333-4444-555555555555";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-destroy-"));
  process.env.AUDIT_FILE = join(dir, "admin-audit.jsonl");
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SNAPSHOT_DIR = join(dir, "snaps");
  resetAdminAuditClock();
  resetSeatsCache();
  clearPlaygrounds();
  clearEnded();
  clearTeach();
  clearAdminWorkspaceCaches();
  setOwnerEmailResolver(async () => new Map());
});
afterEach(() => {
  setOwnerEmailResolver(null);
  for (const k of ["AUDIT_FILE", "SEATS_FILE", "SNAPSHOT_DIR"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/dash/workspaces/:id/destroy: guard matrix", () => {
  test("401 anonymous, 403 member, legacy token alone refused, token + member still refused; nothing destroyed, nothing audited", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    expect((await destroy(rec.id, {})).status).toBe(401);
    expect((await destroy(rec.id, memberH)).status).toBe(403);
    expect((await destroy(rec.id, ADMIN_AUTH)).status).toBe(401);
    expect((await destroy(rec.id, { ...ADMIN_AUTH, ...memberH })).status).toBe(403);
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("GET is not a destroy", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const r = await app.request(`/api/dash/workspaces/${rec.id}/destroy`, { headers: adminH });
    expect(r.status).not.toBe(200);
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
  });
  test("cross-origin refused even for an admin session, and even with the token attached", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    for (const extra of [{ origin: "https://evil.example", host: "labs.example" }, { "sec-fetch-site": "cross-site" }, { origin: "null" }, { origin: "https://evil.example", ...ADMIN_AUTH }]) {
      const r = await destroy(rec.id, { ...adminH, ...extra });
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe("bad_origin");
    }
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("same-origin works", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const r = await destroy(rec.id, { ...adminH, origin: "https://labs.example", host: "labs.example", "sec-fetch-site": "same-origin" });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
  });
  test("refused calls spend the dash failure budget: probing is throttled", async () => {
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await destroy(ID, {})).status;
    expect(last).toBe(429);
  });
});

describe("destroy semantics", () => {
  test("destroys, ends the workspace, leaves the active list, appears in ended once, audits once with identity", async () => {
    const rec = createPlayground({ ownerKey: "a::b", labId: "lab-a" });
    const r = await destroy(rec.id);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, already: false, audited: true });
    expect(getPlayground(rec.id)!.status).toBe("destroyed");
    expect(listEnded().filter((e) => e.rec.id === rec.id)).toHaveLength(1);
    const active = await (await app.request("/api/dash/workspaces", { headers: adminH })).json();
    expect(active.workspaces.find((w: any) => w.id === rec.id)).toBeUndefined();
    const ended = await (await app.request("/api/dash/workspaces?include=ended", { headers: adminH })).json();
    expect(ended.workspaces.find((w: any) => w.id === rec.id)?.status).toBe("destroyed");
    const { entries } = readAdminAudit();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: "user:adm1", actorEmail: "boss@x.co", action: "destroy", workspaceId: rec.id, detail: { result: "destroyed" } });
  });

  test("no snapshot is taken (admin destroy is a trust action)", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    await destroy(rec.id);
    expect(await Bun.file(join(dir, "snaps", `${rec.id}.tar.gz`)).exists()).toBe(false);
  });

  test("idempotent: repeating returns success with already:true, one ended entry, and an 'already' audit line", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    await destroy(rec.id);
    for (let i = 0; i < 2; i++) {
      const r = await destroy(rec.id);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, already: true });
    }
    expect(listEnded().filter((e) => e.rec.id === rec.id)).toHaveLength(1);
    expect(readAdminAudit().entries.map((e) => e.detail.result)).toEqual(["already", "already", "destroyed"]);
  });

  test("two simultaneous destroys: one 'destroyed', one 'already', one ended entry", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const rs = await Promise.all([destroy(rec.id), destroy(rec.id)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(listEnded().filter((e) => e.rec.id === rec.id)).toHaveLength(1);
    expect(readAdminAudit().entries.map((e) => e.detail.result).sort()).toEqual(["already", "destroyed"]);
  });

  test("a workspace already ended by someone else (owner stop, expiry) answers already:true", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const owner = await app.request(`/api/playgrounds/${rec.id}`, { method: "DELETE" });
    expect(owner.status).toBe(200);
    const r = await destroy(rec.id);
    expect(await r.json()).toMatchObject({ ok: true, already: true });
    expect(listEnded().filter((e) => e.rec.id === rec.id)).toHaveLength(1);
  });

  test("never-existing id: 404, nothing audited (same for hostile-looking ids)", async () => {
    for (const id of [ID, "..%2F..%2Fetc", "x".repeat(300)]) {
      const r = await destroy(id);
      expect(r.status).toBe(404);
      expect((await r.json()).code).toBe("not_found");
    }
    expect(readAdminAudit().entries).toHaveLength(0);
  });

  test("a seat workspace records the seat id (not the code or key) in the audit", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id });
    await destroy(rec.id);
    const raw = readFileSync(join(dir, "admin-audit.jsonl"), "utf8");
    expect(readAdminAudit().entries[0]!.seatId).toBe(seat!.id);
    expect(raw).not.toContain("CANARYKEY");
    expect(raw).not.toContain(seat!.code);
  });
});

describe("attack surface", () => {
  test("simple cross-site requests (form / text/plain, hostile Origin, null, Sec-Fetch-Site) never destroy", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    for (const ct of ["application/x-www-form-urlencoded", "text/plain", "multipart/form-data; boundary=x"]) {
      for (const extra of [{ origin: "https://evil.example", host: "labs.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { origin: "https://labs.example.evil.example", host: "labs.example" }]) {
        const r = await app.request(`/api/dash/workspaces/${rec.id}/destroy`, { method: "POST", headers: { ...adminH, ...extra, "content-type": ct }, body: "x=1" });
        expect(r.status).toBe(403);
      }
    }
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("other methods and verbs on the destroy and audit paths have no side effect; the audit file is never edited", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const r = await app.request(`/api/dash/workspaces/${rec.id}/destroy`, { method, headers: adminH });
      expect(r.status).not.toBe(200);
    }
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
    await destroy(rec.id);
    const before = readFileSync(process.env.AUDIT_FILE!, "utf8");
    for (const path of ["/api/dash/audit", "/api/dash/audit/x", "/api/dash/audit.jsonl"]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const r = await app.request(path, { method, headers: adminH, body: method === "DELETE" ? undefined : "{}" });
        expect(r.status).not.toBe(200);
      }
    }
    expect(readFileSync(process.env.AUDIT_FILE!, "utf8")).toBe(before);
  });
  test("odd ids: uppercase, traversal, encoded, injection, huge, trailing slash never destroy another workspace and are never audited", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const ids = [rec.id.toUpperCase(), "..", "%2e%2e", `${rec.id}%2f..`, "../" + rec.id, "' OR 1=1 --", '{"$ne":null}', "a\nb", "%0d%0a[audit] forged", "x".repeat(5000), encodeURIComponent("\u2028\u001b[31m"), `${rec.id}%00`, ""];
    for (const id of ids) {
      const r = await app.request(`/api/dash/workspaces/${id}/destroy`, { method: "POST", headers: adminH });
      expect([404, 400]).toContain(r.status);
    }
    const slash = await app.request(`/api/dash/workspaces/${rec.id}/destroy/`, { method: "POST", headers: adminH });
    const dbl = await app.request(`/api/dash//workspaces/${rec.id}/destroy`, { method: "POST", headers: adminH });
    // whichever way these resolve, they are admin-guarded; at most they destroy the one named workspace
    expect([200, 404]).toContain(slash.status);
    expect([200, 401, 403, 404]).toContain(dbl.status);
    const entries = readAdminAudit().entries;
    for (const e of entries) expect(e.workspaceId).toBe(rec.id);
    expect(entries.length).toBeLessThanOrEqual(2);
  });
  test("a body on destroy is ignored: no field can set the actor", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const r = await app.request(`/api/dash/workspaces/${rec.id}/destroy`, { method: "POST", headers: { ...adminH, "content-type": "application/json" }, body: JSON.stringify({ actor: "token", actorEmail: "ceo@x.co", detail: { reason: "x" }, result: "forged" }) });
    expect(r.status).toBe(200);
    const e = readAdminAudit().entries[0]!;
    expect(e.actor).toBe("user:adm1");
    expect(e.actorEmail).toBe("boss@x.co");
    expect(e.detail).toEqual({ result: "destroyed" });
  });
  test("ENDED-workspace store and audit tail teach a non-admin nothing: audit is session-admin only", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    await destroy(rec.id);
    for (const h of [{}, memberH, ADMIN_AUTH]) {
      const r = await app.request("/api/dash/audit", { headers: h });
      expect([401, 403]).toContain(r.status);
      expect(await r.text()).not.toContain(rec.id);
    }
  });
});

describe("destroy against a seat's live session and a half-built workspace", () => {
  const claim = (code: string) => app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seatCode: code }) });
  test("destroying an ACTIVE seat's workspace frees the seat: the next claim gets a fresh workspace, not a ghost", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const first = await (await claim(seat!.code)).json();
    expect((await destroy(first.id)).status).toBe(200);
    const again = await claim(seat!.code);
    expect(again.status).toBe(201);
    const second = await again.json();
    expect(second.id).not.toBe(first.id);
    expect(second.resumed).toBeUndefined();
    expect(getPlayground(first.id)!.status).toBe("destroyed");
    await driver.destroy(second.id);
  });
  test("destroyed while still being provisioned: the claim is refused, the late container is removed, nothing is left running", async () => {
    const real = driver.injectCredentials.bind(driver);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const began = new Promise<void>((r) => (started = r));
    (driver as any).injectCredentials = async (...a: Parameters<typeof real>) => { started(); await gate; return real(...a); };
    try {
      const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
      const pending = claim(seat!.code);
      await began;
      const rec = [...(await import("../src/playgrounds")).getAllPlaygroundIds()].map((i) => getPlayground(i)!).find((p) => p.seatId === seat!.id)!;
      expect((await destroy(rec.id)).status).toBe(200);
      release();
      const r = await pending;
      expect(r.status).toBe(409);
      expect((await r.json()).code).toBe("workspace_removed");
      await expect(driver.listFiles(rec.id)).rejects.toThrow();
    } finally {
      (driver as any).injectCredentials = real;
    }
  });
});

describe("audit failure vs the action", () => {
  test("session-admin destroy is audit-first: if the audit cannot be written, 500 and NOTHING is destroyed", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const r = await destroy(rec.id);
    expect(r.status).toBe(500);
    expect((await r.json()).code).toBe("audit_unavailable");
    expect(getPlayground(rec.id)!.status).not.toBe("destroyed");
    expect(listEnded().length).toBe(0);
  });
  test("the operator token's kill switch is never blocked by a full or unwritable audit volume", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const r = await app.request("/api/playgrounds", { method: "DELETE", headers: ADMIN_AUTH });
    expect(r.status).toBe(200);
    expect(getPlayground(rec.id)!.status).toBe("destroyed");
  });
});

describe("token-driven actions are audited as actor 'token'", () => {
  test("kill switch and pause/resume land in the durable log", async () => {
    createPlayground({ ownerKey: "a::b" });
    expect((await app.request("/api/playgrounds?pause=1", { method: "DELETE", headers: ADMIN_AUTH })).status).toBe(200);
    expect((await app.request("/api/admin/creation", { method: "POST", headers: { ...ADMIN_AUTH, "content-type": "application/json" }, body: JSON.stringify({ paused: false }) })).status).toBe(200);
    const e = readAdminAudit().entries;
    expect(e.map((x) => `${x.actor}:${x.action}`)).toEqual(["token:resume-creation", "token:kill-switch"]);
    expect(e[0]!.actorEmail).toBeNull();
    expect(e[1]!.detail).toMatchObject({ count: 1 });
  });
  test("seat revoke records the seat and the workspace it ended", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id });
    const r = await app.request(`/api/admin/seats/${seat!.id}`, { method: "DELETE", headers: ADMIN_AUTH });
    expect(r.status).toBe(200);
    const e = readAdminAudit().entries[0]!;
    expect(e).toMatchObject({ actor: "token", action: "seat-revoke", workspaceId: rec.id, seatId: seat!.id });
    expect(readFileSync(join(dir, "admin-audit.jsonl"), "utf8")).not.toContain("CANARYKEY");
  });
});

describe("GET /api/dash/audit", () => {
  const get = (qs = "", headers: Record<string, string> = adminH) => app.request(`/api/dash/audit${qs}`, { headers });
  test("401 / 403 / token refused; admin 200 and never cached", async () => {
    expect((await get("", {})).status).toBe(401);
    expect((await get("", memberH)).status).toBe(403);
    expect((await get("", ADMIN_AUTH)).status).toBe(401);
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
  });
  test("newest first, bounded pages, cursor, allowlisted fields only", async () => {
    for (let i = 0; i < 5; i++) { const rec = createPlayground({ ownerKey: `a${i}::b` }); await destroy(rec.id); }
    const p1 = await (await get("?limit=2")).json();
    expect(p1.entries).toHaveLength(2);
    expect(p1.next).toBeTruthy();
    expect(Object.keys(p1.entries[0]).sort()).toEqual(["action", "actor", "actorEmail", "at", "detail", "id", "seatId", "workspaceId"]);
    const p2 = await (await get(`?limit=2&before=${p1.next}`)).json();
    const p3 = await (await get(`?limit=2&before=${p2.next}`)).json();
    expect(p3.next).toBeNull();
    const all = [...p1.entries, ...p2.entries, ...p3.entries];
    expect(all).toHaveLength(5);
    expect(all.map((e: any) => e.id)).toEqual([...all.map((e: any) => e.id)].sort().reverse());
  });
  test("bad params are 400; a huge limit is clamped", async () => {
    expect((await get("?limit=abc")).status).toBe(400);
    expect((await get("?limit=0")).status).toBe(400);
    expect((await get("?before=zzz")).status).toBe(400);
    expect((await (await get("?limit=100000")).json()).limit).toBe(200);
  });
  test("an audit entry shows the admin identity the dashboard shows", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    await destroy(rec.id);
    const b = await (await get()).json();
    expect(b.entries[0]).toMatchObject({ actor: "user:adm1", actorEmail: "boss@x.co", action: "destroy", workspaceId: rec.id });
  });
});
