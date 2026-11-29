#!/usr/bin/env bash
# Creates N throwaway networks named rfy-pooltest-* (default 120) and removes them again. Only removes what it created.
# usage: infra/check-address-pools.sh [count]
set -uo pipefail
N=${1:-120}; made=(); fail=0
cleanup() { for n in "${made[@]}"; do docker network rm "$n" >/dev/null 2>&1; done; }
trap cleanup EXIT
for i in $(seq "$N"); do
  name=rfy-pooltest-$$-$i
  if out=$(docker network create "$name" 2>&1); then made+=("$name"); else echo "FAIL at network $i: $out"; fail=1; break; fi
done
echo "created ${#made[@]} / $N"
[[ $fail == 0 ]] && echo OK; exit $fail
