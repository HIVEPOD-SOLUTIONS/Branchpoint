#!/usr/bin/env bash
# The status page without a server: a lively fake cluster (dist/fake-cluster.js with LIVELY=1), a family of
# databases on it, and `bp daemon` serving the page at http://127.0.0.1:9187/. Ctrl-C stops all of it.
# Nothing runs inside the machines: sessions, WAL and idle time are simulated, and staging goes idle and sleeps.
# ADDRESS (127.0.0.1) is where the fake cluster listens, on port 7400; METRICS (127.0.0.1:9187) is the page's address.
set -euo pipefail
cd "$(dirname "$0")/.."
address=${ADDRESS:-127.0.0.1}
metrics=${METRICS:-127.0.0.1:9187}
node=${BP_NODE:-node}
if (exec 3<>"/dev/tcp/$address/7400") 2>/dev/null; then echo "$address:7400 is taken: stop what runs there first, or set ADDRESS" >&2; exit 1; fi
export BP_HOME; BP_HOME="$(mktemp -d)"
export VIRTAX_API=$address
trap 'rm -rf "$BP_HOME"' EXIT
bun run build >/dev/null && bun run build:fake >/dev/null
ADDRESS=$address LIVELY=1 "$node" dist/fake-cluster.js 2>/dev/null &
fake=$!
trap 'kill $fake 2>/dev/null; rm -rf "$BP_HOME"' EXIT
for _ in $(seq 50); do (exec 3<>"/dev/tcp/$address/7400") 2>/dev/null && break; sleep 0.1; done
echo '{"agentService":"metrics"}' > "$BP_HOME/config.json"
bp() { ./bin/bp "$@" >/dev/null; }
bp init --domain db.example.com
bp create main --idle 5m --every 15s
bp create staging --idle 45s --every off
bp point main --pin
bp branch main fix-migration --idle 10m
bp branch fix-migration audit --no-host --idle 2m
echo "status page: http://$metrics/  (staging sleeps after 45 s idle; wake it with: BP_HOME=$BP_HOME VIRTAX_API=$address bin/bp wake staging)"
./bin/bp daemon --tick 2s --min-awake 10s --metrics "$metrics"
