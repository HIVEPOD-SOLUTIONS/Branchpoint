#!/usr/bin/env bash
# Writes a one-host virtax cluster file for this server, with Branchpoint's guest service, to stdout:
#
#   scripts/cluster-toml.sh ghcr.io/<you>/bp-agent:0.1.0 > deploy/cluster.toml
#   virtax-install up deploy/cluster.toml --dry-run && virtax-install up deploy/cluster.toml
#
# Run it on the server. Every address in it is the address on the server's own card (`ip -4 addr`), as virtax wants
# on a cloud that translates addresses (GCP, AWS and others), where the address you reach the server at is not on
# its card; on bare metal the two are the same. virtax-install reaches the host over ssh at that same address.
set -euo pipefail
image=${1:?the bp-agent image, such as ghcr.io/you/bp-agent:0.1.0}
route=$(ip -4 route get 1.1.1.1)
field() { awk -v want="$1" '{for (i = 1; i < NF; i++) if ($i == want) print $(i + 1)}' <<<"$route"; }
address=$(field src)
card=$(field dev)
[ -n "$address" ] && [ -n "$card" ] || { echo "cannot tell this server's address and card from: $route" >&2; exit 1; }
pool_gib=${POOL_GIB:-64}

cat <<EOF
# One host as the whole cluster: control node, worker and ingress. Made by scripts/cluster-toml.sh for $(hostname).
[release]
url = "https://storage.googleapis.com/virtax-releases"
version = "latest"

[cluster]
ssh = "$USER@$address"
at = "$address"
name_servers = ["1.1.1.1", "8.8.8.8"]

[[cluster.ranges]]
name = "ports"
use = "ports"
blocks = ["$address/32"]
only = [{ from = 30000, to = 32767 }]

# Ports 80 and 443, for hosts: every database is <name>.<domain>:443, passed through to Postgres by SNI.
[[cluster.ranges]]
name = "hosts"
use = "hosts"
blocks = ["$address/32"]

[[cluster.guest_services]]
name = "bp-agent"
image = "$image"
# init runs it from the image's directory: /node is the image's node, and bp-agent.js is found beside it.
command = ["/node", "bp-agent.js"]
hooks = ["before-capture", "after-start-from-point", "after-wake"]

[cluster.worker]
outside = "$card"

[[control]]
name = "ctl-0"

[[worker]]
name = "worker-0"

[worker.storage.pools.local]
file = "/var/lib/virtax/pool.img"
size = "${pool_gib}GiB"

[[ingress]]
name = "ingress-0"
addresses = ["$address"]
EOF
