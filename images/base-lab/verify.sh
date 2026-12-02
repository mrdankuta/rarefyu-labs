#!/usr/bin/env bash
# Verify the base lab image under a given Docker runtime (spec #30, spike #31).
#
#   images/base-lab/verify.sh                       # default runtime (runc)
#   RUNTIME=runsc images/base-lab/verify.sh         # gVisor on the VPS
#   IMAGE=registry/labs/base@sha256:... RUNTIME=runsc images/base-lab/verify.sh
#
# Runs each check in a hardened container (non-root, caps dropped, limits)
# and prints a PASS/FAIL table. Exit code = number of failures.
set -uo pipefail

IMAGE="${IMAGE:-rarefyu/base-lab:dev}"
RUNTIME="${RUNTIME:-}"
RT=()
NETARGS=()   # extra `docker run` args for check() (the EGRESS section puts probes on a workspace-style bridge)
[ -n "$RUNTIME" ] && RT=(--runtime "$RUNTIME")
HARDEN=(--rm --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 1g --cpus 1 --read-only --tmpfs /tmp:exec --tmpfs /home/student:exec,uid=1001,gid=1001)

fails=0
check() { # name, command
  local name="$1" cmd="$2" out
  if out=$(docker run "${HARDEN[@]}" "${RT[@]}" "${NETARGS[@]}" "$IMAGE" bash -lc "$cmd" 2>&1); then
    printf 'PASS  %s\n' "$name"
  else
    printf 'FAIL  %s\n        %s\n' "$name" "$(echo "$out" | tail -3 | tr '\n' ' ')"
    fails=$((fails+1))
  fi
}

echo "image=$IMAGE runtime=${RUNTIME:-default}"
check "runs as non-root"               '[ "$(id -u)" != 0 ]'
check "node runtime"                   'node -e "console.log(1+1)" | grep -q 2'
check "python runtime"                 'python3 -c "print(6*7)" | grep -q 42'
check "git works"                      'cd /tmp && git init -q x && cd x && git -c user.email=a@b -c user.name=n commit -q --allow-empty -m i && git log --oneline | grep -q i'
check "Matt Pocock skills are installed (27, pinned)" '[ "$(ls -d /opt/lab-skills/*/ | wc -l)" -ge 27 ] && for s in grill-me grill-with-docs tdd to-spec to-tickets triage wayfinder handoff; do [ -s /opt/lab-skills/$s/SKILL.md ] || exit 1; done && grep -q mattpocock /opt/lab-skills/SOURCE'
check "bun runs a script"              'bun -e "console.log(\"bun-ok\")" | grep -q bun-ok'
check "ripgrep + fd"                   'echo hi > /tmp/f.txt && rg -q hi /tmp && fd f.txt /tmp | grep -q f.txt'
check "python venv + pip in venv"      'python3 -m venv /tmp/v && /tmp/v/bin/pip --version'
check "pip install without venv"       'pip install --user --no-cache-dir -q six'
check "gcc + make compile"             'cd /tmp && printf "int main(){return 0;}" > a.c && gcc a.c -o a && ./a && make --version'
check "sqlite3"                        'sqlite3 :memory: "select 6*7" | grep -q 42'
check "editors, ssh, misc tools"       'vim --version >/dev/null && ssh -V && wget --version >/dev/null && tree --version && htop --version'
check "git default identity"           'cd /tmp && git init -q y && cd y && git commit -q --allow-empty -m i'
check "pnpm installed"                 'pnpm --version'
check "gh cli installed"               'gh --version'
check "opencode installed"             'opencode --version'
check "claude code installed"          'claude --version'
check "lab-check + fail-message"       'lab-check --help >/dev/null && ! fail-message nope | grep -v "^FAIL: nope$"'
check "tmux session persists"          'tmux new-session -d -s t "sleep 30" && tmux has-session -t t && tmux new-window -t t -n w2 "sleep 30" && [ "$(tmux list-windows -t t | wc -l)" = 2 ]'
check "pty + job control (ctrl-c)"     'script -qec "bash -ic \"sleep 30 & kill -INT \$! ; wait; echo done\"" /dev/null | grep -q done'
check "git-aware prompt outside git repo (survives ~/.bashrc)" '
  cp /etc/skel/.bashrc /etc/skel/.profile ~/
  mkdir -p /tmp/prompt-test/alpha/beta/gamma/delta
  cd /tmp/prompt-test/alpha/beta/gamma/delta
  out=$(TERM=xterm-256color PS1="override\$ " LAB_WELCOMED=1 script -qec "bash -il" /dev/null <<< "exit" | tr -d "\r" | sed -E "s/\x1b\[[0-9;?]*[a-zA-Z]//g")
  echo "$out" | grep -qF "/t/p/a/b/g/delta $ " && ! echo "$out" | grep -q "override" && ! echo "$out" | grep -q "student@"
'
check "git-aware prompt inside git repo (branch, status, upstream, detached)" '
  cp /etc/skel/.bashrc /etc/skel/.profile ~/
  render_prompt() {
    TERM=xterm-256color PS1="override\$ " LAB_WELCOMED=1 script -qec "bash -il" /dev/null <<< "exit" \
      | tr -d "\r" | sed -E "s/\x1b\[[0-9;?]*[a-zA-Z]//g"
  }
  git init -q --bare /tmp/prompt-remote.git
  git clone -q /tmp/prompt-remote.git /tmp/prompt-work
  cd /tmp/prompt-work
  git checkout -q -b main
  echo init > a.txt
  git add a.txt && git commit -q -m init && git push -q -u origin main
  mkdir -p sub/dir/leaf && cd sub/dir/leaf
  render_prompt | grep -qF "/t/p/s/d/leaf (main) $ " || exit 1
  touch untracked.txt
  render_prompt | grep -qF "(main ?) $ " || exit 1
  git add untracked.txt
  render_prompt | grep -qF "(main +) $ " || exit 1
  echo mod > ../../../a.txt
  render_prompt | grep -qF "(main +*) $ " || exit 1
  git add -A && git commit -q -m local
  render_prompt | grep -qF "(main ↑1) $ " || exit 1
  git clone -q /tmp/prompt-remote.git /tmp/prompt-other
  (cd /tmp/prompt-other && git commit -q --allow-empty -m remote && git push -q origin main)
  git fetch -q
  render_prompt | grep -qF "(main ↑1↓1) $ " || exit 1
  sha=$(git rev-parse --short=7 HEAD)
  git checkout -q --detach HEAD
  render_prompt | grep -qF "(@${sha}) $ "
'
check "git-aware prompt renders fast" '
  git init -q /tmp/prompt-bench && cd /tmp/prompt-bench && git commit -q --allow-empty -m init
  bash -ic "
    t0=\$(date +%s%3N)
    for i in 1 2 3 4 5 6 7 8 9 10; do __lab_prompt_cmd; done
    cd /tmp
    for i in 1 2 3 4 5 6 7 8 9 10; do __lab_prompt_cmd; done
    t1=\$(date +%s%3N)
    elapsed=\$((t1 - t0))
    [ \"\$elapsed\" -lt 1000 ]
  "
'
check "dev server reachable on port"   'node -e "require(\"http\").createServer((q,r)=>r.end(\"hi\")).listen(3000)" & sleep 1; curl -fs localhost:3000 | grep -q hi'
check "writes to home volume"          'echo x > ~/f && cat ~/f | grep -q x'
check "cannot write to root fs"        '! touch /etc/nope 2>/dev/null'
check "cannot gain privileges"         '! sudo -n true 2>/dev/null; [ "$(id -u)" != 0 ]'
check "outbound DNS+HTTPS (egress)"    'curl -fsS -m 10 -o /dev/null https://registry.npmjs.org/'
check "pid limit enforced"             'python3 -c "
import subprocess,sys
ps=[]
try:
    for _ in range(700): ps.append(subprocess.Popen([\"sleep\",\"20\"]))
except OSError:
    sys.exit(0)
sys.exit(1)"'
# --- EGRESS lockdown (spec #61) ---------------------------------------------------------------
# Public DNS + HTTPS must always work. The blocked-destination checks only hold where
# infra/egress-lockdown.sh is applied (the VPS), so they run only with EXPECT_EGRESS_LOCKDOWN=1:
#   EXPECT_EGRESS_LOCKDOWN=1 RUNTIME=runsc images/base-lab/verify.sh
# Each probe is a TCP connect with a 4s timeout. "blocked" = the connect TIMES OUT (DROP). A refusal (RST) means
# the packet reached something, so the rule is missing; that is what makes the gateway probes meaningful even
# when nothing listens on the probed port.
echo "--- EGRESS"
# The firewall only matches workspace bridges (rfyws*), so the probes must run on one, exactly like the
# Docker driver creates them. Under gVisor set WORKSPACE_RESOLV_CONF=<host path> (as for the API) so names resolve.
BRPFX="${RFY_BRIDGE_PREFIX:-rfyws}"
EGNET="rfy-verify-egress-$$"
docker network create -o "com.docker.network.bridge.name=${BRPFX}verify0" "$EGNET" >/dev/null 2>&1 \
  || { echo "FAIL  cannot create the probe network (stale ${BRPFX}verify0 bridge? docker network rm rfy-verify-egress-*)"; fails=$((fails+1)); }
trap 'docker network rm "$EGNET" >/dev/null 2>&1' EXIT
NETARGS=(--network "$EGNET")
[ -n "${WORKSPACE_RESOLV_CONF:-}" ] && NETARGS+=(-v "$WORKSPACE_RESOLV_CONF:/etc/resolv.conf:ro")
check "egress: public DNS resolves"    'getent hosts registry.npmjs.org >/dev/null || python3 -c "import socket;socket.getaddrinfo(\"registry.npmjs.org\",443)"'
check "egress: public HTTPS (registry)" 'curl -fsS -m 10 -o /dev/null https://registry.npmjs.org/'
check "egress: public HTTPS (git host)" 'curl -fsS -m 10 -o /dev/null https://github.com/'
if [ "${EXPECT_EGRESS_LOCKDOWN:-0}" = 1 ]; then
  PROBE='gw=$(python3 -c "
import socket,struct
for l in open(\"/proc/net/route\").readlines()[1:]:
    f=l.split()
    if f[1]==\"00000000\": print(socket.inet_ntoa(struct.pack(\"<L\",int(f[2],16)))); break"); '
  PROBE+='blocked(){ timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; [ $? = 124 ]; }; '
  check "egress: metadata 169.254.169.254:80 blocked" "$PROBE"'blocked 169.254.169.254 80'
  check "egress: link-local 169.254.0.1:80 blocked"   "$PROBE"'blocked 169.254.0.1 80'
  check "egress: docker gateway/host :80 blocked"     "$PROBE"'[ -n "$gw" ] && blocked "$gw" 80'
  check "egress: docker gateway/host :22 blocked"     "$PROBE"'[ -n "$gw" ] && blocked "$gw" 22'
  check "egress: host loopback via gateway (:3000) blocked" "$PROBE"'[ -n "$gw" ] && blocked "$gw" 3000'
  check "egress: private 10.0.0.1:80 blocked"         "$PROBE"'blocked 10.0.0.1 80'
  check "egress: private 192.168.0.1:80 blocked"      "$PROBE"'blocked 192.168.0.1 80'
  check "egress: private 172.16.0.1:80 blocked"       "$PROBE"'blocked 172.16.0.1 80'
  check "egress: CGNAT 100.64.0.1:80 blocked"         "$PROBE"'blocked 100.64.0.1 80'
else
  echo "SKIP  egress blocked-destination checks (set EXPECT_EGRESS_LOCKDOWN=1 where infra/egress-lockdown.sh is applied)"
fi
NETARGS=()
docker network rm "$EGNET" >/dev/null 2>&1
echo "--- end EGRESS"
echo "failures: $fails"
exit $fails
