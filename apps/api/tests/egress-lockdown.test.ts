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

  test("drops metadata/link-local, RFC1918, CGNAT, loopback for every pool", () => {
    for (const d of ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8"]) {
      for (const pool of ["172.16.0.0/12", "192.168.0.0/16"]) {
        expect(egress).toContain(`iptables -A RFY-EGRESS -s ${pool} -d ${d} -j DROP`);
      }
    }
  });

  test("allows DNS to the configured public resolvers, after the drops", () => {
    expect(out).toContain("-d 1.1.1.1 -p udp --dport 53 -j RETURN");
    expect(out).toContain("-d 9.9.9.9 -p tcp --dport 53 -j RETURN");
    const firstDns = egress.findIndex((l) => l.includes("--dport 53"));
    expect(firstDns).toBeGreaterThan(-1);
    const pool0 = egress.filter((l) => l.includes("-s 172.16.0.0/12"));
    expect(pool0.findIndex((l) => l.includes("--dport 53"))).toBeGreaterThan(pool0.findLastIndex((l) => l.endsWith("DROP")));
  });

  test("never accepts public traffic outright (falls through to Docker)", () => {
    expect(egress.some((l) => l.endsWith("-j ACCEPT"))).toBe(false);
  });

  test("host INPUT: only replies from workspace subnets, everything else dropped", () => {
    expect(input).toContain("iptables -A RFY-INPUT -s 172.16.0.0/12 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN");
    expect(input).toContain("iptables -A RFY-INPUT -s 172.16.0.0/12 -j DROP");
    expect(out).toContain("iptables -I INPUT 1 -j RFY-INPUT");
    expect(out).toContain("iptables -I DOCKER-USER 1 -j RFY-EGRESS");
  });

  test("IPv6 from Docker bridges is dropped", () => {
    expect(out).toContain("ip6tables -A RFY-EGRESS6 -i br-+ -j DROP");
    expect(out).toContain("ip6tables -A RFY-INPUT6 -i br-+ -j DROP");
  });

  test("pools are configurable and workspaces in different pools cannot reach each other", () => {
    const r = check({ RFY_POOLS: "10.200.0.0/16,10.201.0.0/16", RFY_DNS_SERVERS: "8.8.8.8" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("-s 10.200.0.0/16 -d 10.201.0.0/16 -j DROP");
    expect(r.out).toContain("-s 10.201.0.0/16 -d 10.200.0.0/16 -j DROP");
    expect(r.out).toContain("-s 10.200.0.0/16 -d 169.254.0.0/16 -j DROP");
    expect(r.out).toContain("-d 8.8.8.8 -p udp --dport 53 -j RETURN");
    expect(r.out).not.toContain("-s 172.16.0.0/12");
  });

  test("exempt sources are returned before any drop", () => {
    const r = check({ RFY_EXEMPT_SRC: "172.20.0.0/24" });
    const lines = r.out.split("\n").filter((l) => l.includes("-A RFY-EGRESS "));
    expect(lines[0]).toBe("iptables -A RFY-EGRESS -s 172.20.0.0/24 -j RETURN");
  });

  test("rejects malformed CIDRs and unknown flags", () => {
    expect(check({ RFY_POOLS: "10.0.0.0/8; reboot" }).code).toBe(2);
    expect(Bun.spawnSync(["bash", SCRIPT, "--bogus"]).exitCode).toBe(2);
  });

  test("script is syntactically valid and the unit re-applies it", () => {
    expect(Bun.spawnSync(["bash", "-n", SCRIPT]).exitCode).toBe(0);
    const unit = readFileSync(SCRIPT.replace(/\.sh$/, ".service"), "utf8");
    expect(unit).toContain("PartOf=docker.service");
    expect(unit).toContain("egress-lockdown.sh --remove");
  });
});
