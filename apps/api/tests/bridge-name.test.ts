import { describe, expect, test } from "bun:test";
import { BRIDGE_PREFIX, bridgeName } from "../src/drivers/docker";

describe("workspace bridge interface name (spec #61: the egress rules match it)", () => {
  test("is a valid Linux ifname (<=15 chars), prefixed, deterministic", () => {
    const n = bridgeName("3f2a9c1e-7b1d-4c55-9a52-0d6f1b7e8a10");
    expect(n.length).toBeLessThanOrEqual(15);
    expect(n.startsWith(BRIDGE_PREFIX)).toBe(true);
    expect(n).toMatch(/^[a-z0-9]+$/);
    expect(bridgeName("3f2a9c1e-7b1d-4c55-9a52-0d6f1b7e8a10")).toBe(n);
  });
  test("different sessions get different bridges", () => {
    expect(bridgeName("a")).not.toBe(bridgeName("b"));
  });
  test("the prefix is the one infra/egress-lockdown.sh matches", async () => {
    const sh = await Bun.file(new URL("../../../infra/egress-lockdown.sh", import.meta.url)).text();
    expect(sh).toContain(`RFY_BRIDGE_PREFIX:-${BRIDGE_PREFIX}`);
  });
});
