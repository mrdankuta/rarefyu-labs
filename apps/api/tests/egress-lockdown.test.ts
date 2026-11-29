import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SCRIPT = new URL("../../../infra/egress-lockdown.sh", import.meta.url).pathname;

function check(env: Record<string, string> = {}) {
  const p = Bun.spawnSync(["bash", SCRIPT, "--check"], { env: { PATH: process.env.PATH!, ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe("infra/egress-lockdown.sh --check (never applies anything)", () => {
  const { code, out } = check();
  const egress = out.split("\n").filter((l) => l.includes("-A RFY-EGRESS "));
  const input = out.split("\n").filter((l) => l.includes("-A RFY-INPUT "));

  test("runs without root and exits 0", () => expect(code).toBe(0));

  test("drops metadata/link-local, RFC1918, CGNAT, loopback from workspace bridges", () => {
    for (const d of ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8"]) {
      expect(egress).toContain(`iptables -A RFY-EGRESS -i rfyws+ -d ${d} -j DROP`);
    }
    expect(egress).toContain("iptables -A RFY-EGRESS -i rfyws+ -o rfyws+ -j DROP");
  });

  test("EVERY rule is scoped to workspace bridges: nothing can match compose networks, docker0 or ssh", () => {
    const rules = out.split("\n").filter((l) => /-A RFY-/.test(l));
    expect(rules.length).toBeGreaterThan(10);
    for (const l of rules) expect(l).toMatch(/-A RFY-\w+ (-i|-o) rfyws\+/);
    expect(out).not.toMatch(/-s |docker0|br-\+|--dport 22\b/);
  });

  test("allows DNS to the configured public resolvers", () => {
    expect(out).toContain("-d 1.1.1.1 -p udp --dport 53 -j RETURN");
    expect(out).toContain("-d 9.9.9.9 -p tcp --dport 53 -j RETURN");
  });

  test("never accepts public traffic outright (falls through to Docker)", () => {
    expect(egress.some((l) => l.endsWith("-j ACCEPT"))).toBe(false);
  });

  test("host INPUT: only replies from workspace bridges, everything else dropped", () => {
    expect(input).toContain("iptables -A RFY-INPUT -i rfyws+ -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN");
    expect(input).toContain("iptables -A RFY-INPUT -i rfyws+ -j DROP");
    expect(out).toContain("iptables -I INPUT 1 -j RFY-INPUT");
    expect(out).toContain("iptables -I DOCKER-USER 1 -j RFY-EGRESS");
  });

  test("IPv6 from workspace bridges is dropped", () => {
    expect(out).toContain("ip6tables -A RFY-EGRESS6 -i rfyws+ -j DROP");
    expect(out).toContain("ip6tables -A RFY-INPUT6 -i rfyws+ -j DROP");
  });

  test("bridge prefix and DNS are configurable", () => {
    const r = check({ RFY_BRIDGE_PREFIX: "wsx", RFY_DNS_SERVERS: "8.8.8.8" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("-i wsx+ -d 169.254.0.0/16 -j DROP");
    expect(r.out).toContain("-d 8.8.8.8 -p udp --dport 53 -j RETURN");
    expect(r.out).not.toContain("rfyws");
  });

  test("rejects malformed CIDRs and unknown flags", () => {
    expect(check({ RFY_BRIDGE_PREFIX: "x; reboot" }).code).toBe(2);
    expect(check({ RFY_DNS_SERVERS: "1.1.1.1; reboot" }).code).toBe(2);
    expect(Bun.spawnSync(["bash", SCRIPT, "--bogus"]).exitCode).toBe(2);
  });

  test("script is syntactically valid and the unit re-applies it", () => {
    expect(Bun.spawnSync(["bash", "-n", SCRIPT]).exitCode).toBe(0);
    const unit = readFileSync(SCRIPT.replace(/\.sh$/, ".service"), "utf8");
    expect(unit).toContain("PartOf=docker.service");
    expect(unit).toContain("egress-lockdown.sh --remove");
  });
});
