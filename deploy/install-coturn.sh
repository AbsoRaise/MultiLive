#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 运行：sudo bash $0" >&2
  exit 1
fi
if [[ ! -r /etc/os-release ]]; then
  echo "无法识别 Linux 发行版。" >&2
  exit 1
fi
. /etc/os-release
if [[ "${ID:-}" != debian && "${ID:-}" != ubuntu ]]; then
  echo "此脚本只支持 Debian / Ubuntu。" >&2
  exit 1
fi

CONFIG=/etc/turnserver.conf
SECRET_FILE=/etc/turnserver.secret
BACKUP=""
if [[ -e "$CONFIG" ]]; then
  BACKUP="${CONFIG}.multilive-backup-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -a -- "$CONFIG" "$BACKUP"
  echo "现有配置已备份：$BACKUP"
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y coturn ca-certificates curl openssl

if [[ -f "$SECRET_FILE" ]]; then
  SECRET=$(tr -d '\r\n' < "$SECRET_FILE")
  if [[ ! "$SECRET" =~ ^[A-Fa-f0-9]{64}$ ]]; then
    echo "$SECRET_FILE 已存在但格式不正确，请先检查，不会覆盖。" >&2
    exit 1
  fi
else
  SECRET=$(openssl rand -hex 32)
  install -m 600 /dev/null "$SECRET_FILE"
  printf '%s\n' "$SECRET" > "$SECRET_FILE"
  chown root:root "$SECRET_FILE"
fi

PUBLIC_IP=${TURN_PUBLIC_IP:-}
if [[ -z "$PUBLIC_IP" ]]; then
  PUBLIC_IP=$(curl -4fsS --max-time 5 https://api.ipify.org || true)
fi
if [[ -z "$PUBLIC_IP" ]]; then
  read -r -p "请输入该服务器的公网 IPv4（云主机有独立映射时请填映射地址）: " PUBLIC_IP
fi
if [[ ! "$PUBLIC_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "公网 IPv4 格式无效：$PUBLIC_IP" >&2
  exit 1
fi
IFS=. read -r -a octets <<< "$PUBLIC_IP"
for octet in "${octets[@]}"; do
  if (( 10#$octet > 255 )); then echo "公网 IPv4 格式无效：$PUBLIC_IP" >&2; exit 1; fi
done

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
cat > "$TMP" <<EOF
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=$SECRET
realm=$PUBLIC_IP
external-ip=$PUBLIC_IP
min-port=49160
max-port=49200
no-cli
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=192.0.2.0-192.0.2.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=198.51.100.0-198.51.100.255
denied-peer-ip=203.0.113.0-203.0.113.255
EOF
install -o root -g root -m 600 "$TMP" "$CONFIG"
if [[ -e /etc/default/coturn ]]; then
  if grep -qE '^\s*TURNSERVER_ENABLED=' /etc/default/coturn; then
    sed -i 's/^\s*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
  else
    printf '\nTURNSERVER_ENABLED=1\n' >> /etc/default/coturn
  fi
else
  printf 'TURNSERVER_ENABLED=1\n' > /etc/default/coturn
fi
systemctl enable --now coturn
systemctl restart coturn
systemctl --no-pager --full status coturn

cat <<EOF

coturn 配置完成。
网页填写：
  TURN 地址：turn:$PUBLIC_IP:3478?transport=udp
  备用 TCP：turn:$PUBLIC_IP:3478?transport=tcp
  TURN 共享密钥：通过服务器本机命令读取，切勿粘贴到公开终端日志

在服务器本机执行以下命令查看共享密钥：
  sudo cat $SECRET_FILE

请在云服务商安全组及主机防火墙放行 UDP/TCP 3478，以及 UDP 49160-49200。
本脚本不修改防火墙规则；无需开放任何网页或信令端口。
EOF
