import { describe, expect, test } from "bun:test";
import {
  formOriginAllowed,
  forwardedClientIp,
  isLoopbackAddress,
  originCheckApplies,
  readBoundedFormData,
  signInMessage,
  splitSetCookie,
  stripCredentialParams,
} from "./sign-in";

describe("formOriginAllowed", () => {
  test("production topology: https Origin host equals Host", () => {
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com", host: "ailabs.rarefytech.com" })).toBe(true);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com:8443", host: "ailabs.rarefytech.com:8443" })).toBe(true);
  });
  test("refuses foreign, null, cross-site, subdomain, port, userinfo, trailing dot, multi-origin, uppercase", () => {
    expect(formOriginAllowed({ origin: "https://evil.example", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "HTTPS://EVIL.EXAMPLE", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "null", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com", host: "ailabs.rarefytech.com", secFetchSite: "cross-site" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com", host: "ailabs.rarefytech.com", secFetchSite: " cross-site " })).toBe(false);
    expect(formOriginAllowed({ origin: "https://evil.ailabs.rarefytech.com", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com:8443", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com:443", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://user:pass@ailabs.rarefytech.com", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com.", host: "ailabs.rarefytech.com." })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com/path", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com, https://evil.example", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "ftp://ailabs.rarefytech.com", host: "ailabs.rarefytech.com" })).toBe(false);
  });
  test("loopback dev and no-Origin are fine, cross-port loopback is refused", () => {
    expect(formOriginAllowed({ origin: "http://localhost:5611", host: "127.0.0.1:5611" })).toBe(true);
    expect(formOriginAllowed({ origin: "http://[::1]:5611", host: "127.0.0.1:5611" })).toBe(true);
    expect(formOriginAllowed({ origin: "http://127.0.0.1:9999", host: "127.0.0.1:3683" })).toBe(false);
    expect(formOriginAllowed({ origin: "http://localhost:9999", host: "127.0.0.1:3683" })).toBe(false);
    expect(formOriginAllowed({ host: "x.example" })).toBe(true);
  });
});

describe("stripCredentialParams", () => {
  test("removes credentials, keeps next", () => {
    expect(stripCredentialParams(new URL("http://h/sign-in?email=a@b.c&password=hunter2&next=%2Fadmin"))).toBe("/sign-in?next=%2Fadmin");
    expect(stripCredentialParams(new URL("http://h/sign-in?password=x"))).toBe("/sign-in");
    expect(stripCredentialParams(new URL("http://h/sign-in?newPassword=x&currentPassword=y"))).toBe("/sign-in");
  });
  test("strips next if next itself carries a credential query param", () => {
    expect(stripCredentialParams(new URL("http://h/sign-in?next=%2Fadmin%3Fpassword%3Dhunter2"))).toBe("/sign-in");
    expect(stripCredentialParams(new URL("http://h/sign-in?next=%2Fadmin%3FPWD%3Dhunter2"))).toBe("/sign-in");
  });
  test("null when clean", () => expect(stripCredentialParams(new URL("http://h/sign-in?next=%2Fadmin"))).toBeNull());
});

describe("signInMessage", () => {
  test("generic, no enumeration", () => {
    expect(signInMessage(401)).toBe(signInMessage(400));
    expect(signInMessage(429)).toContain("Too many");
    expect(signInMessage(403, "EMAIL_PASSWORD_SIGN_UP_DISABLED")).toContain("closed");
  });
});

describe("originCheckApplies", () => {
  test("every state-changing method, any path outside /api/, not safe methods", () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE", "post", "Delete"]) expect(originCheckApplies(m, "/sign-in")).toBe(true);
    for (const m of ["GET", "HEAD", "OPTIONS"]) expect(originCheckApplies(m, "/sign-in")).toBe(false);
    expect(originCheckApplies("PUT", "/anything/at/all")).toBe(true);
  });
  test("the API guards itself (apps/api origin rule)", () => {
    expect(originCheckApplies("POST", "/api/auth/sign-in/email")).toBe(false);
    expect(originCheckApplies("POST", "/apix")).toBe(true);
  });
});

describe("forwardedClientIp & isLoopbackAddress", () => {
  test("recognises loopback IPv4, IPv6, and v4-mapped IPv6", () => {
    for (const a of ["127.0.0.1", "127.0.1.1", "::1", "::ffff:127.0.0.1", "fe80::1%lo0", "::1%lo"]) {
      if (a.startsWith("fe80")) expect(isLoopbackAddress(a)).toBe(false);
      else expect(isLoopbackAddress(a), a).toBe(true);
    }
    for (const a of ["", "192.0.2.1", "203.0.113.5", "::ffff:203.0.113.5", "not-an-ip"]) {
      expect(isLoopbackAddress(a), a).toBe(false);
    }
  });
  test("trusts X-Real-Client-IP only from loopback peers, fails closed when peer unknown", () => {
    expect(forwardedClientIp("127.0.0.1", "203.0.113.9")).toBe("203.0.113.9");
    expect(forwardedClientIp("::1", " 203.0.113.9 ")).toBe("203.0.113.9");
    expect(forwardedClientIp("::ffff:127.0.0.1", null)).toBeNull();
    expect(forwardedClientIp("198.51.100.4", "203.0.113.9")).toBe("198.51.100.4");
    expect(forwardedClientIp(undefined, "203.0.113.9")).toBeNull();
    expect(forwardedClientIp("", "203.0.113.9")).toBeNull();
  });
});

describe("readBoundedFormData", () => {
  test("parses normal urlencoded and multipart bodies", async () => {
    const r1 = new Request("http://h/sign-in", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "email=a%40b.c&password=hunter2-hunter2",
    });
    const out1 = await readBoundedFormData(r1, 1024);
    expect(out1.ok).toBe(true);
    if (out1.ok) expect(out1.form.get("email")).toBe("a@b.c");

    const fd = new FormData();
    fd.set("email", "m@b.c");
    fd.set("password", "hunter2-hunter2");
    const r2 = new Request("http://h/sign-in", { method: "POST", body: fd });
    const out2 = await readBoundedFormData(r2, 1024);
    expect(out2.ok).toBe(true);
    if (out2.ok) expect(out2.form.get("email")).toBe("m@b.c");
  });

  test("rejects oversized Content-Length and oversized streamed bodies with too_large", async () => {
    const rHeader = new Request("http://h/sign-in", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "99999" },
      body: "email=a",
    });
    expect(await readBoundedFormData(rHeader, 1024)).toEqual({ ok: false, reason: "too_large" });

    const bigStream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("email=a&password=" + "x".repeat(2000)));
        c.close();
      },
    });
    const rStream = new Request("http://h/sign-in", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: bigStream,
    });
    expect(await readBoundedFormData(rStream, 1024)).toEqual({ ok: false, reason: "too_large" });
  });
});

describe("splitSetCookie", () => {
  test("preserves multiple Set-Cookie headers including Expires with commas", () => {
    const res = new Response("ok");
    res.headers.append("set-cookie", "better-auth.session_token=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; SameSite=Lax");
    res.headers.append("set-cookie", "other=xyz; Path=/; Secure; HttpOnly");
    expect(splitSetCookie(res)).toEqual([
      "better-auth.session_token=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; SameSite=Lax",
      "other=xyz; Path=/; Secure; HttpOnly",
    ]);
  });
});
