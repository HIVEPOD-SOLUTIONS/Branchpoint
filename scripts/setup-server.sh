#!/usr/bin/env bash
# Prepares an Ubuntu server for virtax and Branchpoint. Run it on the server, as a user with sudo.
# It checks what virtax needs (KVM, kernel 6.17+) and installs the tools: git, jq, openssl, docker, Node 22 (bp and
# its agent run on it), Bun (it builds them), psql 18 (17+ is needed for sslnegotiation=direct), vx and virtax-install.
set -euo pipefail

ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; failed=1; }
failed=0

echo "The kernel"
# virtax needs a kernel of 6.17 or later with CONFIG_MAPPING_DIRTY_HELPERS, which DKMS builds its host module against.
# 24.04's own 6.8 is too old, and some cloud or minimal flavours lack the option (Debian's cloud kernel is refused); the
# GCP kernel of Ubuntu 26.04 has it. When this one does not do, Ubuntu's generic kernel is installed and booted.
kernel=$(uname -r)
major=${kernel%%.*}; rest=${kernel#*.}; minor=${rest%%.*}
recent() { [ "$major" -gt 6 ] || { [ "$major" -eq 6 ] && [ "$minor" -ge 17 ]; }; }
helpers() { grep -q '^CONFIG_MAPPING_DIRTY_HELPERS=y' "/boot/config-$kernel" 2>/dev/null; }
if recent && helpers; then
  ok "kernel $kernel, with CONFIG_MAPPING_DIRTY_HELPERS"
elif [ "${BP_KEEP_KERNEL:-}" = 1 ]; then
  bad "kernel $kernel: $(recent || echo "older than 6.17")$(helpers || echo " lacks CONFIG_MAPPING_DIRTY_HELPERS") (kept, as BP_KEEP_KERNEL=1 asks)"
else
  release=$(. /etc/os-release && echo "$VERSION_ID")
  package=$([ "$release" = "24.04" ] && echo linux-generic-hwe-24.04 || echo linux-generic)
  echo "  kernel $kernel is $(recent && echo "missing CONFIG_MAPPING_DIRTY_HELPERS" || echo "older than 6.17"): installing $package"
  sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$package" >/dev/null
  newest=$(ls /boot/vmlinuz-*-generic | sed 's|/boot/vmlinuz-||' | sort -V | tail -1)
  # Boot it even where a cloud kernel has a higher version number, which grub would pick otherwise.
  echo "GRUB_DEFAULT=\"Advanced options for Ubuntu>Ubuntu, with Linux $newest\"" | sudo tee /etc/default/grub.d/99-branchpoint.cfg >/dev/null
  sudo update-grub >/dev/null 2>&1
  echo
  echo "  Installed $newest and made it the default. Reboot, then run this script again:"
  echo "    sudo reboot"
  exit 0
fi

echo "What virtax needs of this host"
if [ -e /dev/kvm ]; then ok "/dev/kvm"; else bad "/dev/kvm is missing: use bare metal, or a cloud instance with nested virtualization on"; fi
mem=$(awk '/MemTotal/ {print int($2/1024/1024)}' /proc/meminfo)
if [ "$mem" -ge 4 ]; then ok "${mem} GiB of memory"; else bad "${mem} GiB of memory: 4 or more is recommended (8-16 for benchmarks)"; fi
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
if [ "$free_gb" -ge 90 ]; then ok "${free_gb} GiB free on /"; else bad "${free_gb} GiB free on /: the pool takes 64 GiB and the worker keeps 20 GiB free"; fi
if sudo -n true 2>/dev/null; then ok "passwordless sudo (virtax-install needs it)"; else bad "passwordless sudo: virtax-install reaches the host over ssh and runs sudo -n"; fi
[ "$failed" -eq 0 ] || echo "  (going on with the tools anyway)"

echo "Tools"
sudo apt-get update -qq
# unzip: bun's installer needs it, and cloud images leave it out.
sudo apt-get install -y -qq git jq openssl curl ca-certificates gnupg unzip docker.io >/dev/null
sudo usermod -aG docker "$USER" || true
ok "git, jq, openssl, curl, unzip, docker"

psql17() { psql --version 2>/dev/null | grep -Eq ' (1[7-9]|[2-9][0-9])\.'; }
# Ubuntu 26.04's own client is 18; older releases take it from the PostgreSQL project's repository.
psql17 || sudo apt-get install -y -qq postgresql-client >/dev/null 2>&1 || true
if ! psql17; then
  sudo install -d /usr/share/postgresql-common/pgdg
  sudo curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq postgresql-client-18 >/dev/null
fi
ok "$(psql --version)"

if ! node -v 2>/dev/null | grep -Eq '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - >/dev/null
  sudo apt-get install -y -qq nodejs >/dev/null
fi
ok "node $(node -v)"

if ! command -v bun >/dev/null; then curl -fsSL https://bun.sh/install | bash -s "bun-v1.2.22" >/dev/null; fi
export PATH="$HOME/.bun/bin:$PATH"
ok "bun $(bun -v)"

# vx and virtax-install go to ~/.local/bin, which Ubuntu puts on the PATH at the next login; this run sees it now.
mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v vx >/dev/null; then curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh; fi
if command -v vx >/dev/null; then ok "vx at $(command -v vx)"; else bad "vx did not install"; fi
# The installer, as docs.virtax.dev/setup/install gives it: it checks the release's SHA256SUMS. Unless told where,
# it installs into the directory it runs in.
if ! command -v virtax-install >/dev/null; then
  curl -fsSL https://storage.googleapis.com/virtax-releases/install-virtax-install.sh | VIRTAX_INSTALL_DIR="$HOME/.local/bin" sh
fi
if command -v virtax-install >/dev/null; then ok "virtax-install at $(command -v virtax-install)"; else bad "virtax-install did not install"; fi

# Docker sets the FORWARD policy to DROP, and then nothing virtax's machines send out is forwarded; virtax's installer
# names the two rules that let it through. A service puts them back after Docker starts, at every boot.
if command -v docker >/dev/null; then
  sudo tee /etc/systemd/system/virtax-forward.service >/dev/null <<'UNIT'
[Unit]
Description=Let virtax machines' traffic through Docker's DROP forward policy
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -C DOCKER-USER -s 10.64.0.0/10 -j ACCEPT 2>/dev/null || iptables -I DOCKER-USER -s 10.64.0.0/10 -j ACCEPT'
ExecStart=/bin/sh -c 'iptables -C DOCKER-USER -d 10.64.0.0/10 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -I DOCKER-USER -d 10.64.0.0/10 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT'

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload && sudo systemctl enable --now virtax-forward.service >/dev/null 2>&1
  if sudo iptables -C DOCKER-USER -s 10.64.0.0/10 -j ACCEPT 2>/dev/null; then ok "virtax machines' traffic let through Docker's forward policy"; else bad "the DOCKER-USER rules for 10.64.0.0/10 are not in place"; fi
fi

# Loose reverse-path filtering: machines' packets leave from addresses the host's card does not own. virtax's
# installer warns when it is strict (1), and its Google Cloud guide sets it to 2 on workers.
if [ "$(sysctl -n net.ipv4.conf.all.rp_filter)" = 1 ]; then
  printf 'net.ipv4.conf.all.rp_filter = 2\nnet.ipv4.conf.default.rp_filter = 2\n' | sudo tee /etc/sysctl.d/90-virtax.conf >/dev/null
  sudo sysctl -q --system
fi
ok "rp_filter = $(sysctl -n net.ipv4.conf.all.rp_filter)"

# virtax-install reaches every host over ssh, this one included: let this user ssh to itself with a key.
address=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
[ -f "$HOME/.ssh/id_ed25519" ] || ssh-keygen -q -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519"
grep -qF "$(cat "$HOME/.ssh/id_ed25519.pub")" "$HOME/.ssh/authorized_keys" 2>/dev/null || cat "$HOME/.ssh/id_ed25519.pub" >> "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
if ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$USER@$address" sudo -n true 2>/dev/null; then ok "ssh $USER@$address with passwordless sudo"; else bad "ssh $USER@$address with passwordless sudo"; fi

echo
echo "Next (in a new login, or after: export PATH=\"\$HOME/.local/bin:\$PATH\"):"
echo "  1. log out and in again, so docker works without sudo"
echo "  2. bun install && bun run build && bun run build:agent"
echo "  3. bin/bp agent-image ghcr.io/<you>/bp-agent:0.1.0 && docker push ghcr.io/<you>/bp-agent:0.1.0"
echo "  4. scripts/cluster-toml.sh ghcr.io/<you>/bp-agent:0.1.0 > deploy/cluster.toml && virtax-install up deploy/cluster.toml"
echo "  5. bin/bp init --api $address   (add --domain db.<your domain> once *.db.<your domain> points at this server)"
echo "  6. scripts/day1.sh"
