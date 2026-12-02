import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { DockerDriver, seatVolumeName } from "../src/drivers/docker";
import { driver } from "../src/drivers";
import { adminDestroyWorkspace, enforceSeatLifecycle, retireWorkspace } from "../src/lifecycle";
import { clearPlaygrounds, destroyPlayground, getPlayground } from "../src/playgrounds";
import { addSeats, resetSeatsCache, setSeatExpiry } from "../src/seats";
import { ADMIN_AUTH } from "./setup";

let dir: string;
let origRoot: string | undefined;
let origSeatsFile: string | undefined;
let origSessionsFile: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-vol-"));
  origRoot = process.env.PLAYGROUND_ROOT;
  origSeatsFile = process.env.SEATS_FILE;
  origSessionsFile = process.env.SESSIONS_FILE;
  process.env.PLAYGROUND_ROOT = join(dir, "playgrounds");
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SESSIONS_FILE = join(dir, "sessions.json");
  clearPlaygrounds();
  resetSeatsCache();
});

afterEach(() => {
  if (origRoot === undefined) delete process.env.PLAYGROUND_ROOT;
  else process.env.PLAYGROUND_ROOT = origRoot;
  if (origSeatsFile === undefined) delete process.env.SEATS_FILE;
  else process.env.SEATS_FILE = origSeatsFile;
  if (origSessionsFile === undefined) delete process.env.SESSIONS_FILE;
  else process.env.SESSIONS_FILE = origSessionsFile;
  clearPlaygrounds();
  resetSeatsCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("seatVolumeName", () => {
  test("produces deterministic rfy-seat-<seatId>-home name and validates seatId", () => {
    expect(seatVolumeName("seat-abc-123")).toBe("rfy-seat-seat-abc-123-home");
    expect(() => seatVolumeName("")).toThrow(/invalid seatId/);
    expect(() => seatVolumeName("../escape")).toThrow(/invalid seatId/);
    expect(() => seatVolumeName("bad space")).toThrow(/invalid seatId/);
  });
});

describe("DockerDriver deterministic seat volumes (mock CLI)", () => {
  function makeMockDocker(workDir: string) {
    const logFile = join(workDir, "docker.log");
    const mockBin = join(workDir, "docker-mock");
    const script = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> ${JSON.stringify(logFile)}
cmd="$1"
shift || true
case "$cmd" in
  container)
    sub="$1"
    if [ "$sub" = "inspect" ]; then
      exit 1
    fi
    ;;
  network)
    exit 0
    ;;
  volume)
    sub="$1"
    if [ "$sub" = "ls" ]; then
      printf 'rfy-seat-s1-home\\tseat-s1\\n'
      printf 'rfy-ws99-home\\tws99\\n'
      exit 0
    fi
    exit 0
    ;;
  ps)
    exit 0
    ;;
  run|exec|rm)
    exit 0
    ;;
esac
exit 0
`;
    writeFileSync(mockBin, script, "utf8");
    chmodSync(mockBin, 0o755);
    return { mockBin, logFile };
  }

  test("keys volume by seatId, preserves it on non-destructive destroy, ignores in list(), and deletes on explicit destroy", async () => {
    const mockDir = join(dir, "mock-docker");
    mkdirSync(mockDir, { recursive: true });
    const { mockBin, logFile } = makeMockDocker(mockDir);
    const d = new DockerDriver({ backend: "docker", bin: mockBin });

    await d.create("ws-one", { seatId: "s1" });
    await d.destroy("ws-one");
    await d.create("ws-two", { seatId: "s1" });

    const lines1 = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines1.some((l) => l.includes("volume create --label rfy.workspace=seat-s1 rfy-seat-s1-home"))).toBe(true);
    expect(lines1.some((l) => l.includes("run -d --name rfy-ws-one") && l.includes("-v rfy-seat-s1-home:/home/student"))).toBe(true);
    expect(lines1.some((l) => l.includes("run -d --name rfy-ws-two") && l.includes("-v rfy-seat-s1-home:/home/student"))).toBe(true);
    expect(lines1.some((l) => l.includes("volume rm -f rfy-seat-s1-home"))).toBe(false);

    // list() must ignore rfy-seat-* volumes so reconcile() never treats them as orphans
    const listed = await d.list();
    expect(listed).toContain("ws99");
    expect(listed).not.toContain("seat-s1");
    expect(listed).not.toContain("s1");

    // Explicit destroy with deleteVolume: true removes the seat volume
    await d.destroy("ws-two", { deleteVolume: true, seatId: "s1" });
    const lines2 = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines2.some((l) => l.includes("volume rm -f rfy-seat-s1-home"))).toBe(true);

    // Direct destroySeatVolume removes the seat volume
    await d.destroySeatVolume("s2");
    const lines3 = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines3.some((l) => l.includes("volume rm -f rfy-seat-s2-home"))).toBe(true);
  });
});

describe("seat volume persistence & deletion lifecycle (app + LocalDriver)", () => {
  async function claimSeat(code: string) {
    const res = await app.request("/api/playgrounds", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-client-ip": "192.0.2.10" },
      body: JSON.stringify({ seatCode: code }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string };
  }

  test("re-creating a seat workspace after non-destructive retire preserves workspace files and OpenCode session history", async () => {
    const [seat] = await addSeats([{ label: "Learner", key: "sk-seat-1" }]);
    const first = await claimSeat(seat!.code);

    await driver.writeFile(first.id, "notes.txt", "day 1 work");
    await driver.injectCredentials(first.id, [{ path: ".local/share/opencode/storage/session/ses-1.json", content: '{"id":"ses-1"}' }]);

    // Non-destructive teardown (e.g. TTL sweep / container replacement without deleteVolume)
    expect(destroyPlayground(first.id)).toBe(true);
    await retireWorkspace(first.id);
    expect(getPlayground(first.id)?.status).toBe("destroyed");

    // Seat volume directory still exists on disk
    const seatRoot = join(process.env.PLAYGROUND_ROOT!, "_seats", seat!.id);
    expect(existsSync(join(seatRoot, "workspace", "notes.txt"))).toBe(true);
    expect(existsSync(join(seatRoot, "home", ".local/share/opencode/storage/session/ses-1.json"))).toBe(true);

    // Re-claim with the same seat code -> new workspace ID, same files + OpenCode history
    const second = await claimSeat(seat!.code);
    expect(second.id).not.toBe(first.id);
    const file = await driver.readFile(second.id, "notes.txt");
    expect(file.content).toBe("day 1 work");
    const hist = await driver.run(second.id, 'cat "$HOME/.local/share/opencode/storage/session/ses-1.json"');
    expect(hist.stdout.trim()).toBe('{"id":"ses-1"}');
  });

  test("adminDestroyWorkspace deletes the seat volume", async () => {
    const [seat] = await addSeats([{ label: "AdminDel", key: "sk-seat-2" }]);
    const ws = await claimSeat(seat!.code);
    await driver.writeFile(ws.id, "secret.txt", "must go");

    const seatRoot = join(process.env.PLAYGROUND_ROOT!, "_seats", seat!.id);
    expect(existsSync(seatRoot)).toBe(true);

    const outcome = await adminDestroyWorkspace(ws.id);
    expect(outcome).toBe("destroyed");
    expect(existsSync(seatRoot)).toBe(false);
  });

  test("seat revocation deletes the seat volume both when live and when stopped", async () => {
    // Case 1: live workspace
    const [sLive] = await addSeats([{ label: "LiveRev", key: "sk-seat-3" }]);
    const ws = await claimSeat(sLive!.code);
    await driver.writeFile(ws.id, "work.txt", "live");
    const liveRoot = join(process.env.PLAYGROUND_ROOT!, "_seats", sLive!.id);
    expect(existsSync(liveRoot)).toBe(true);

    const r1 = await app.request(`/api/admin/seats/${sLive!.id}`, { method: "DELETE", headers: ADMIN_AUTH });
    expect(r1.status).toBe(200);
    expect(existsSync(liveRoot)).toBe(false);

    // Case 2: stopped/retired workspace (no live container, but seat volume still exists)
    const [sStopped] = await addSeats([{ label: "StoppedRev", key: "sk-seat-4" }]);
    const ws2 = await claimSeat(sStopped!.code);
    await driver.writeFile(ws2.id, "work.txt", "stopped");
    expect(destroyPlayground(ws2.id)).toBe(true);
    await retireWorkspace(ws2.id);
    const stoppedRoot = join(process.env.PLAYGROUND_ROOT!, "_seats", sStopped!.id);
    expect(existsSync(stoppedRoot)).toBe(true);

    const r2 = await app.request(`/api/admin/seats/${sStopped!.id}`, { method: "DELETE", headers: ADMIN_AUTH });
    expect(r2.status).toBe(200);
    expect(existsSync(stoppedRoot)).toBe(false);
  });

  test("seat expiry deletes the seat volume", async () => {
    const [seat] = await addSeats([{ label: "Exp", key: "sk-seat-5" }]);
    const ws = await claimSeat(seat!.code);
    await driver.writeFile(ws.id, "work.txt", "expiring");
    const seatRoot = join(process.env.PLAYGROUND_ROOT!, "_seats", seat!.id);
    expect(existsSync(seatRoot)).toBe(true);

    await setSeatExpiry(seat!.id, Date.now() - 1000);
    const ended = await enforceSeatLifecycle();
    expect(ended).toBe(1);
    expect(existsSync(seatRoot)).toBe(false);
  });
});
