#!/usr/bin/env bash
# The proofs behind the README's numbers, on the real cluster, one after another: the fault run, density, and (when
# asked for) a long torture run. Each writes its report to bench/results/; a step that fails is said and the next
# still runs. Run it in tmux: the fault run alone takes half an hour or so.
#
#   scripts/proofs.sh [fault rounds] [density branches] [torture forks]      (defaults: 100, 50, 0 = none)
#
# It works on a database of its own, DB (faults unless given), made if it is not there, with no rolling points. pgbench
# is held to RATE transactions a second (500 unless given) so the storage pool is not filled by the layers the captures
# freeze. It does not start when `bp doctor` says the worker has no room above the pool's reserve.
set -uo pipefail
cd "$(dirname "$0")/.."
rounds=${1:-100}
density=${2:-50}
forks=${3:-0}
db=${DB:-faults}
rate=${RATE:-500}
bp() { ./bin/bp "$@"; }
step() { printf '\n== %s ==\n' "$*"; }
failed=()

step "the cluster"
bp doctor | tail -3
if bp doctor | grep -q '^FAIL  worker'; then
  echo "the worker has no room above the pool's reserve: \`bp gc\`, or remove databases you do not need, first" >&2
  exit 1
fi
if ! bp list | awk 'NR > 1 { print $1 }' | grep -qx "$db"; then
  step "making $db"
  bp create "$db" --every off | grep -v '^connect:'
fi

if [ "$rounds" -gt 0 ]; then
  step "$rounds faults under load: bp torture $db --faults $rounds --rate $rate"
  bp torture "$db" --faults "$rounds" --rate "$rate" || failed+=("faults")
fi

if [ "$density" -gt 0 ]; then
  step "density: $density branches from one point"
  bp bench "$db" --only density --density-branches "$density" || failed+=("density")
fi

if [ "$forks" -gt 0 ]; then
  step "$forks forks under load: bp torture $db --forks $forks --rate $rate"
  bp torture "$db" --forks "$forks" --rate "$rate" || failed+=("torture")
fi

step "after"
bp gc
bp doctor | tail -3
echo
echo "reports, newest first:"
ls -t bench/results/*.md 2>/dev/null | head -5
if [ ${#failed[@]} -gt 0 ]; then
  echo "not clean: ${failed[*]} (see above)" >&2
  exit 1
fi
