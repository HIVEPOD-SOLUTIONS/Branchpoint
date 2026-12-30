#!/usr/bin/env bash
# The four risks to retire first, on a real cluster, each PASS or FAIL:
#   1. Postgres 18 runs as an oci machine, its data on the boot disk, which grows to its size
#   2. a fork under pgbench write load is sound: invariant and pg_amcheck clean
#   3. a --wakes host in pass mode routes direct-TLS Postgres by SNI, and wakes a hibernated database
#   4. the agent's hooks fire: the fork is made safe and reported
# Needs `bp init` done, and the bp-agent guest service in the cluster's configuration.
set -uo pipefail
cd "$(dirname "$0")/.."
bp() { ./bin/bp "$@"; }
pass() { printf '\033[32mPASS\033[0m  %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m  %s\n' "$*"; failures=$((failures + 1)); }
failures=0
db=${DB:-spike}
domain=$(jq -r '.domain // empty' "${BP_HOME:-$HOME/.branchpoint}/config.json" 2>/dev/null)

bp doctor || true
bp rm "$db-b" --yes >/dev/null 2>&1; bp rm "$db" --yes >/dev/null 2>&1

echo "== 1. Postgres 18 in a machine"
if bp create "$db" --idle off --every off && bp sql "$db" "SELECT version(), current_setting('data_checksums') AS checksums, current_setting('ssl') AS ssl, pg_size_pretty(pg_database_size('postgres')) AS size"; then
  machine=$(bp list --json | jq -r --arg db "$db" '.[] | select(.name == $db) | .machine')
  vx machine exec "$machine" -- df -h /var/lib/postgresql 2>/dev/null || true
  pass "postgres runs in $machine"
else
  fail "postgres did not come up: vx machine logs <machine>"
fi

echo "== 4. hooks: a branch is made safe"
if out=$(bp branch "$db" "$db-b" --no-host); then
  echo "$out"
  echo "$out" | grep -q "fork made safe" && pass "after-start-from-point ran in the branch" || fail "no fork report"
  bp points "$db"
  bp points "$db" | grep -Eq '[0-9A-F]+/[0-9A-F]+' && pass "before-capture marked the point's LSN" || fail "the point has no LSN: is before-capture among the hooks?"
  bp rm "$db-b" --yes >/dev/null
else
  fail "branching failed"
fi

echo "== 2. forks under write load"
if bp torture "$db" --forks "${FORKS:-3}" --scale 5 --clients 4; then pass "every fork clean"; else fail "a fork was not clean: see bench/results/torture-*.md"; fi

echo "== 3. wake on connect through the --wakes host"
if [ -z "$domain" ]; then
  fail "no domain: bp init --domain db.example.com, and point *.db.example.com at the hosts range"
elif ! psql --version | grep -Eq ' (1[7-9]|[2-9][0-9])\.'; then
  fail "psql 17 or later is needed for sslnegotiation=direct"
else
  url=$(bp connect "$db")
  bp hibernate "$db"
  start=$(date +%s%N)
  if psql "$url" -Atc "SELECT 'woke', current_setting('bp.db')"; then
    pass "connected through $db.$domain:443 and woke it in $(( ($(date +%s%N) - start) / 1000000 )) ms"
  else
    fail "no answer through $db.$domain:443 (DNS? the hosts range? TLS on in postgres? fall back to: bp proxy $db)"
  fi
fi

echo
[ "$failures" -eq 0 ] && echo "all four risks retired" || echo "$failures check(s) failed"
exit "$failures"
