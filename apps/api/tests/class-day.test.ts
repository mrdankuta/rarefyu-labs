import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { resetRateLimits } from "../src/rate-limit";
import { addSeats, resetSeatsCache } from "../src/seats";

/** Class day (docs/labs-platform/capacity.md): 60 students, ONE school NAT IP, the documented caps and DEFAULT rate limits. */
let dir: string;
const NAT = { "x-real-client-ip": "203.0.113.50" };
const post = (body: object, headers: Record<string, string> = {}) =>
  app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", ...NAT, ...headers }, body: JSON.stringify(body) }, { peer: "127.0.0.1" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "classday-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.MAX_WORKSPACES_GLOBAL = "60";
  process.env.MAX_WORKSPACES_PER_IP = "80";
  process.env.ENFORCE_OWNERSHIP = "1";
  resetSeatsCache(); clearPlaygrounds(); resetRateLimits();
});
afterEach(() => {
  for (const k of ["SEATS_FILE", "MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_IP"]) delete process.env[k];
  process.env.ENFORCE_OWNERSHIP = "0";
  rmSync(dir, { recursive: true, force: true });
});

describe("60 students behind one NAT", () => {
  test("every student claims a seat (one typo each, then the right code) and nobody is rate limited; a guesser is", async () => {
    const seats = await addSeats(Array.from({ length: 60 }, (_, i) => ({ label: `s${i}`, key: `sk-key-number-${i}-padding` })));
    const statuses: number[] = [];
    const why: string[] = [];
    const ids: string[] = [];
    // All 60 in the same minute, each with one wrong code first (typo) and one repeated click on the right one.
    await Promise.all(seats.map(async (s) => {
      const typo = await post({ seatCode: `2${s.code.slice(1, -1)}2` === s.code ? "2222-2222" : `2${s.code.slice(1, -1)}2` });
      statuses.push(typo.status);
      if (typo.status === 429) why.push(JSON.stringify(await typo.clone().json()));
      const ok = await post({ seatCode: s.code });
      statuses.push(ok.status);
      if (ok.status === 429) why.push(JSON.stringify(await ok.clone().json()));
      if (ok.status === 201) ids.push((await ok.json()).id);
      const again = await post({ seatCode: s.code }, { cookie: /rfy_sid=[\w-]+/.exec(ok.headers.get("set-cookie") ?? "")?.[0] ?? "" });
      statuses.push(again.status);
      if (again.status === 429) why.push("again " + JSON.stringify(await again.clone().json()));
    }));
    expect(why.slice(0, 2)).toEqual([]);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
    expect(ids).toHaveLength(60);
    // The guesser behind the same NAT burns through the miss budget (120 default) and is slowed to 429...
    let guessed429 = 0;
    for (let i = 0; i < 400; i++) if ((await post({ seatCode: `ZZ${i}-ZZZ${i}` })).status === 429) guessed429++;
    expect(guessed429).toBeGreaterThan(200);
    for (const id of ids) await driver.destroy(id);
  }, 120_000);
});
