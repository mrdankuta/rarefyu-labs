import { describe, expect, test } from "bun:test";
import { formOriginAllowed, originCheckApplies, signInMessage, stripCredentialParams } from "./sign-in";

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
  test("loopback dev and no-Origin are fine", () => {
    expect(formOriginAllowed({ origin: "http://localhost:5611", host: "127.0.0.1:5611" })).toBe(true);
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
