#!/usr/bin/env bash
# Phase 1 server setup for the DSU ERP VPS (Ubuntu 24.04). Safe to re-run.
# Usage (as root):  bash bootstrap.sh            # everything except the SSH lock-down
#                   LOCK_SSH=1 bash bootstrap.sh # also disable root + password login
# Only run LOCK_SSH=1 after confirming `ssh deploy@host sudo whoami` works.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

DEPLOY_USER=deploy
SWAP_SIZE=4G
TZ_NAME=Asia/Kolkata
HOST_NAME=${HOST_NAME:-erp-prod-01}

log() { printf '\n==> %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

log "1. Packages: update, base tools, automatic security updates"
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold full-upgrade
apt-get -y -q install ca-certificates curl gnupg ufw fail2ban unattended-upgrades \
  apt-listchanges htop iotop sysstat ncdu jq rsync sysbench
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
# Security fixes only; reboot (if a kernel update needs it) at 04:30 IST, the quietest hour.
cat > /etc/apt/apt.conf.d/52dsu-unattended <<'EOF'
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF

log "2. Time zone, clock sync, hostname"
timedatectl set-timezone "$TZ_NAME"
timedatectl set-ntp true
hostnamectl set-hostname "$HOST_NAME"
grep -q "$HOST_NAME" /etc/hosts || echo "127.0.1.1 $HOST_NAME" >> /etc/hosts

log "3. Remove services a cloud VPS never uses (frees RAM and CPU)"
for svc in ModemManager multipathd multipathd.socket udisks2; do
  systemctl disable --now "$svc" 2>/dev/null || true
done
if command -v snap >/dev/null && [ -z "$(snap list 2>/dev/null | tail -n +2)" ]; then
  apt-get -y -q purge snapd && rm -rf /root/snap
fi

log "4. Swapfile ($SWAP_SIZE) used only as a last resort"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l "$SWAP_SIZE" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
fi
grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab

log "5. Kernel tuning for a web + database server"
cat > /etc/sysctl.d/99-dsu.conf <<'EOF'
# Memory: keep the database in RAM; swap only in emergencies.
vm.swappiness = 10
vm.vfs_cache_pressure = 50
vm.dirty_background_ratio = 5
vm.dirty_ratio = 15
# Valkey background saves need this to fork safely.
vm.overcommit_memory = 1
# Network: BBR congestion control is faster on mobile (Jio/Airtel) links.
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
# Handle bursts (e.g. a drive opening) without dropping connections.
net.core.somaxconn = 4096
net.core.netdev_max_backlog = 16384
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_tw_reuse = 1
# Larger buffers for HTTP/3 (QUIC) in Caddy.
net.core.rmem_max = 7500000
net.core.wmem_max = 7500000
# Basic network hardening.
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
kernel.kptr_restrict = 2
fs.file-max = 1048576
fs.inotify.max_user_watches = 524288
EOF
sysctl --system >/dev/null
cat > /etc/security/limits.d/99-dsu.conf <<'EOF'
* soft nofile 65535
* hard nofile 65535
EOF

# PostgreSQL and Valkey both recommend transparent huge pages off.
cat > /etc/systemd/system/disable-thp.service <<'EOF'
[Unit]
Description=Disable transparent huge pages
Before=postgresql.service docker.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo never > /sys/kernel/mm/transparent_hugepage/enabled; echo never > /sys/kernel/mm/transparent_hugepage/defrag'
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now disable-thp.service

log "6. Cap system logs so they can never fill the disk"
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/99-dsu.conf <<'EOF'
[Journal]
SystemMaxUse=500M
MaxRetentionSec=1month
EOF
systemctl restart systemd-journald

log "7. Non-root '$DEPLOY_USER' user with the same SSH key"
id "$DEPLOY_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$DEPLOY_USER"
usermod -aG sudo "$DEPLOY_USER"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /root/.ssh/authorized_keys "/home/$DEPLOY_USER/.ssh/authorized_keys"
echo "$DEPLOY_USER ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/$DEPLOY_USER"
chmod 440 "/etc/sudoers.d/$DEPLOY_USER"
visudo -cq

log "8. Firewall: only SSH, HTTP, HTTPS (+UDP 443 for HTTP/3)"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw limit 22/tcp comment 'ssh (rate-limited)' >/dev/null
ufw allow 80/tcp comment 'http' >/dev/null
ufw allow 443/tcp comment 'https' >/dev/null
ufw allow 443/udp comment 'http3' >/dev/null
ufw --force enable >/dev/null

log "9. fail2ban: ban an IP for 1h after 5 failed SSH logins in 10 min"
cat > /etc/fail2ban/jail.d/dsu.local <<'EOF'
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
backend = systemd
[sshd]
enabled = true
EOF
systemctl enable fail2ban >/dev/null
systemctl restart fail2ban

log "10. Docker Engine + Compose (official repo)"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get -y -q install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "live-restore": true,
  "userland-proxy": false,
  "default-ulimits": { "nofile": { "Name": "nofile", "Soft": 65535, "Hard": 65535 } }
}
EOF
systemctl enable docker >/dev/null
systemctl restart docker
usermod -aG docker "$DEPLOY_USER"

log "11. App folders"
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /srv/dsu /srv/dsu/app /srv/dsu/backups
install -d -m 750 /srv/dsu/files

if [ "${LOCK_SSH:-0}" = "1" ]; then
  log "12. SSH lock-down: keys only, no root login"
  # Ubuntu reads sshd_config.d in name order and the FIRST value wins,
  # so this must sort before 50-cloud-init.conf.
  cat > /etc/ssh/sshd_config.d/00-dsu.conf <<EOF
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
MaxAuthTries 3
LoginGraceTime 20
X11Forwarding no
AllowUsers $DEPLOY_USER
EOF
  sshd -t
  systemctl reload ssh
fi

log "Done."
