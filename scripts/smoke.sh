#!/usr/bin/env bash
# The bundled CLI, on Node, against the fake cluster in another process: every command a demo uses, end to end.
# The fake binds ADDRESS:7400, 127.0.0.2 unless given, so a status demo on 127.0.0.1 can run meanwhile.
set -euo pipefail
cd "$(dirname "$0")/.."
address=${ADDRESS:-127.0.0.2}
node=${BP_NODE:-node}
export BP_HOME; BP_HOME="$(mktemp -d)"
export VIRTAX_API=$address
trap 'rm -rf "$BP_HOME"' EXIT
if (exec 3<>"/dev/tcp/$address/7400") 2>/dev/null; then
  echo "smoke: $address:7400 is taken: stop what runs there, or set ADDRESS to another loopback address" >&2
  exit 1
fi
bun run build >/dev/null && bun run build:fake >/dev/null
ADDRESS=$address "$node" dist/fake-cluster.js 2>/dev/null &
fake=$!
trap 'kill $fake 2>/dev/null; rm -rf "$BP_HOME"' EXIT
for _ in $(seq 50); do (exec 3<>"/dev/tcp/$address/7400") 2>/dev/null && break; sleep 0.1; done
# The fake knows one guest service, "metrics": the agent goes by that name here.
mkdir -p "$BP_HOME" && echo '{"agentService":"metrics"}' > "$BP_HOME/config.json"
bp() { echo "\$ bp $*"; ./bin/bp "$@"; echo; }
bp init --domain db.test
bp create main --idle 30s --every 60s
bp branch main fix-migration
bp list
bp point main --pin
bp points main
bp info fix-migration
bp restore main --at "1s ago"
# Every fault once: `bp branch` and `bp restore` as processes of their own, SIGKILLed at each step, then `bp gc`.
bp torture main --faults 23 --scale 1 --clients 2 --amcheck-every 5 --out "$BP_HOME/results"
bp gc
bp bench main --only density --density-branches 6 --density-at-once 3 --out "$BP_HOME/results"
bp hibernate fix-migration
# A new domain: every database moves, the sleeping one woken for its certificate and put back to sleep.
bp init --domain db2.test
bp wake fix-migration
bp rm fix-migration --yes
bp rm main --yes
bp list
echo "smoke: ok"
