#!/usr/bin/env bash
# Prepares an Ubuntu server for virtax and Branchpoint. Run it on the server, as a user with sudo.
# It checks what virtax needs (KVM, kernel 6.17+) and installs the tools: git, jq, openssl, docker, Node 22 (bp and
# its agent run on it), Bun (it builds them), psql 18 (17+ is needed for sslnegotiation=direct) and vx.
set -euo pipefail

ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; failed=1; }
failed=0

echo "What virtax needs of this host"
kernel=$(uname -r)
major=${kernel%%.*}; rest=${kernel#*.}; minor=${rest%%.*}
if [ "$major" -gt 6 ] || { [ "$major" -eq 6 ] && [ "$minor" -ge 17 ]; }; then ok "kernel $kernel"; else bad "kernel $kernel: virtax needs 6.17 or later (Ubuntu 26.04 has it; 24.04's 6.8 is too old)"; fi
if [ -e /dev/kvm ]; then ok "/dev/kvm"; else bad "/dev/kvm is missing: use bare metal, or a cloud instance with nested virtualization on"; fi
mem=$(awk '/MemTotal/ {print int($2/1024/1024)}' /proc/meminfo)
if [ "$mem" -ge 4 ]; then ok "${mem} GiB of memory"; else bad "${mem} GiB of memory: 4 or more is recommended (8-16 for benchmarks)"; fi
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
if [ "$free_gb" -ge 90 ]; then ok "${free_gb} GiB free on /"; else bad "${free_gb} GiB free on /: the pool takes 64 GiB and the worker keeps 20 GiB free"; fi
if sudo -n true 2>/dev/null; then ok "passwordless sudo (virtax-install needs it)"; else bad "passwordless sudo: virtax-install reaches the host over ssh and runs sudo -n"; fi
[ "$failed" -eq 0 ] || echo "  (going on with the tools anyway)"

echo "Tools"
sudo apt-get update -qq
sudo apt-get install -y -qq git jq openssl curl ca-certificates gnupg docker.io >/dev/null
sudo usermod -aG docker "$USER" || true
ok "git, jq, openssl, curl, docker"

if ! psql --version 2>/dev/null | grep -Eq ' (1[7-9]|[2-9][0-9])\.'; then
  sudo install -d /usr/share/postgresql-common/pgdg
  sudo curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq postgresql-client-18 >/dev/null
fi
ok "$(psql --version)"

if ! node -v 2>/dev/null | grep -Eq '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -qq nodejs >/dev/null
fi
ok "node $(node -v)"

if ! command -v bun >/dev/null; then curl -fsSL https://bun.sh/install | bash -s "bun-v1.2.22" >/dev/null; fi
export PATH="$HOME/.bun/bin:$PATH"
ok "bun $(bun -v)"

if ! command -v vx >/dev/null; then curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh; fi
ok "vx $(vx --version 2>/dev/null || echo installed)"

echo
echo "Next:"
echo "  1. virtax-install: see https://docs.virtax.dev/setup/install, then"
echo "     virtax-install up deploy/single-node.toml    (after putting your address and agent image in it)"
echo "  2. bun install && bun run build && bun run build:agent"
echo "  3. bin/bp agent-image ghcr.io/<you>/bp-agent:0.1.0 && docker push ghcr.io/<you>/bp-agent:0.1.0"
echo "  4. bin/bp init --api <control address> --domain db.<your domain>"
echo "  5. scripts/day1.sh"
