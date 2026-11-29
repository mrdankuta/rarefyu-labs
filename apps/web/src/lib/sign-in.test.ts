import { describe, expect, test } from "bun:test";
import { formOriginAllowed, signInMessage, stripCredentialParams } from "./sign-in";

describe("formOriginAllowed", () => {
  test("production topology: https Origin host equals Host", () => {
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com", host: "ailabs.rarefytech.com" })).toBe(true);
  });
  test("refuses foreign, null, cross-site", () => {
    expect(formOriginAllowed({ origin: "https://evil.example", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "null", host: "ailabs.rarefytech.com" })).toBe(false);
    expect(formOriginAllowed({ origin: "https://ailabs.rarefytech.com", host: "ailabs.rarefytech.com", secFetchSite: "cross-site" })).toBe(false);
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
