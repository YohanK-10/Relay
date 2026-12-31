#!/bin/bash
# Prepares a fresh Ubuntu 24.04 server from any provider: Docker, swap, small
# logs and automatic security updates. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y docker.io docker-compose-v2 git curl openssl cron unattended-upgrades

# Without a limit, container logs fill the disk.
if [ ! -f /etc/docker/daemon.json ]; then
  cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
JSON
  systemctl restart docker
fi
systemctl enable docker

# Swap turns a short memory peak into a slow moment instead of a crash.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/90-swap.conf
  sysctl -p /etc/sysctl.d/90-swap.conf
fi
swapon -a
