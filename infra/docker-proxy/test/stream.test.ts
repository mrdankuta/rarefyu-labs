import { afterAll, beforeAll, expect, test } from "bun:test";
import { startProxy } from "../src/server";
import { CFG, fakeUpstream, request, tmpDir } from "./helpers";
import { join } from "node:path";

const t = tmpDir();
const up = fakeUpstream(t.dir, () => ({ "rfy.workspace": "x" }));
const sock = join(t.dir, "proxy.sock");
let proxy: { stop(): void };
beforeAll(() => { proxy = startProxy({ listen: sock, upstream: up.path, ...CFG, quiet: true }); });
afterAll(() => { proxy.stop(); up.stop(); t.rm(); });
const enc = new TextEncoder();
const dec = new TextDecoder();

test("hijacked exec start: 101, then bytes flow both ways, half-close propagates", async () => {
  const id = "a".repeat(64);
  let got = "";
  let pending: Uint8Array | null = null;
  let closed!: () => void;
  const gone = new Promise<void>((r) => (closed = r));
  const s = await Bun.connect({ unix: sock, allowHalfOpen: true, socket: {
    data(_s, d) { got += dec.decode(d); },
    drain(sk) { if (pending) { const n = sk.write(pending); pending = n < pending.length ? pending.subarray(n) : null; } },
    end() { closed(); }, close() { closed(); },
  } });
  const body = '{"Detach":false,"Tty":false}';
  s.write(enc.encode(`POST /v1.56/exec/${id}/start HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${body}`));
  await Bun.sleep(150);
  expect(got).toContain("101");
  s.write(enc.encode("hello-stdin"));
  await Bun.sleep(150);
  expect(got).toContain("hello-stdin"); // echoed by fake upstream through the tunnel
  const big = enc.encode("x".repeat(500_000));
  const n = s.write(big);
  pending = n < big.length ? big.subarray(n) : null;
  await Bun.sleep(600);
  expect(got.length).toBeGreaterThan(400_000);
  s.shutdown(); // client EOF (half-close): the engine must see it AND we must still be able to read its answer
  await Promise.race([gone, Bun.sleep(2000)]);
  expect(got).toContain("<eof-seen>");
  s.end();
});

test("streaming response (logs -f) arrives chunk by chunk", async () => {
  const r = await request(sock, "GET", "/containers/rfy-abc123/logs?follow=1&stdout=1");
  expect(r.status).toBe(200);
  expect(r.raw).toContain("line1");
  expect(r.raw).toContain("line3");
});

test("keep-alive: a denied request after an allowed one on the same connection is still denied", async () => {
  let got = "";
  const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { got += dec.decode(d); } } });
  s.write(enc.encode("GET /info HTTP/1.1\r\nHost: x\r\n\r\n"));
  await Bun.sleep(100);
  const before = up.seen.length;
  s.write(enc.encode("POST /images/create?fromImage=x HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n"));
  await Bun.sleep(100);
  expect(got).toContain("403");
  expect(up.seen.length).toBe(before);
  s.end();
});

test("request smuggling shapes are rejected", async () => {
  const send = async (raw: string) => {
    let got = "";
    const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { got += dec.decode(d); } } });
    s.write(enc.encode(raw));
    await Bun.sleep(100);
    s.end();
    return got;
  };
  const before = up.seen.length;
  const a = await send("POST /containers/rfy-abc123/start HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nContent-Length: 40\r\n\r\n");
  const b = await send("POST /containers/rfy-abc123/start HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
  const c = await send("GET /info HTTP/1.1\r\nHost: x\r\n X-Fold: y\r\n\r\n");
  const d = await send("GET /info HTTP/1.1\r\nHost: x\nX: y\r\n\r\n");
  for (const r of [a, b, c, d]) expect(r).toMatch(/HTTP\/1\.1 (400|403)/);
  expect(up.seen.length).toBe(before);
});

test("pipelined second request in the same packet is also policed", async () => {
  let got = "";
  const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { got += dec.decode(d); } } });
  const before = up.seen.length;
  s.write(enc.encode("GET /info HTTP/1.1\r\nHost: x\r\n\r\nGET /images/json HTTP/1.1\r\nHost: x\r\n\r\n"));
  await Bun.sleep(150);
  expect(up.seen.length - before).toBe(1);
  expect(got).toContain("403");
  s.end();
});
