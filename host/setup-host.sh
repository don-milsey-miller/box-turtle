#!/usr/bin/env bash
# setup-host.sh: Box Turtle's ONLY root step. onboard.sh runs it with sudo when something below is missing.
#
#   sudo bash host/setup-host.sh <user> [slots]    # set up (default 4 slots); safe to re-run
#   sudo bash host/setup-host.sh --remove          # undo the network changes (packages are left installed)
#
# What it changes (all persistent and system-native):
#   - dnf: installs podman, e2fsprogs, iproute, openssl if missing
#   - NetworkManager connections bt-tap0..N-1: tap devices owned by <user>; host side 10.200.N.1/30
#   - firewalld zone "boxturtle" (the tap devices): turtles cannot reach services on this computer
#   - firewalld policy "boxturtle-out": boxturtle -> public with NAT; private and link-local networks rejected
#   - /etc/sysctl.d/90-boxturtle.conf: net.ipv4.ip_forward = 1 (firewalld still blocks unapproved forwarding)
# SELinux stays enforcing; no SELinux booleans are changed. Guest side of slot N: 10.200.N.2/30, gateway 10.200.N.1.
set -euo pipefail

ZONE=boxturtle POLICY=boxturtle-out UPLINK_ZONE=${UPLINK_ZONE:-public} SYSCTL=/etc/sysctl.d/90-boxturtle.conf

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }

if [ "${1:-}" = "--remove" ]; then
  for c in $(nmcli -t -f NAME con show | grep '^bt-tap[0-9]*$' || true); do nmcli con delete "$c" >/dev/null; done
  firewall-cmd -q --permanent --delete-policy "$POLICY" 2>/dev/null || true
  firewall-cmd -q --permanent --delete-zone "$ZONE" 2>/dev/null || true
  firewall-cmd -q --reload
  rm -f "$SYSCTL"; sysctl -q --system
  echo "Removed Box Turtle network setup. Packages (podman, e2fsprogs) were left installed."
  exit 0
fi

USER_NAME=${1:?usage: sudo bash setup-host.sh <user> [slots]}
COUNT=${2:-4}
[[ $COUNT =~ ^[0-9]+$ ]] && [ "$COUNT" -ge 1 ] && [ "$COUNT" -le 16 ] || { echo "slots must be 1..16" >&2; exit 1; }
UID_NUM=$(id -u "$USER_NAME")

# 1. Packages
need=()
for p in podman e2fsprogs iproute openssl; do rpm -q "$p" >/dev/null 2>&1 || need+=("$p"); done
if [ ${#need[@]} -gt 0 ]; then echo "Installing: ${need[*]}"; dnf install -y -q "${need[@]}"; fi

# 2. Firewall zone and policy (permanent config, then reload)
firewall-cmd --permanent --get-zones | tr ' ' '\n' | grep -qx "$ZONE" || firewall-cmd -q --permanent --new-zone "$ZONE"
firewall-cmd --permanent --get-policies | tr ' ' '\n' | grep -qx "$POLICY" || firewall-cmd -q --permanent --new-policy "$POLICY"
firewall-cmd -q --permanent --policy "$POLICY" --add-ingress-zone "$ZONE"
firewall-cmd -q --permanent --policy "$POLICY" --add-egress-zone "$UPLINK_ZONE"
firewall-cmd -q --permanent --policy "$POLICY" --set-target ACCEPT
firewall-cmd -q --permanent --policy "$POLICY" --add-masquerade
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
  firewall-cmd -q --permanent --policy "$POLICY" --add-rich-rule="rule family=ipv4 destination address=$net reject"
done
firewall-cmd -q --reload

# 3. IPv4 forwarding
echo "net.ipv4.ip_forward = 1" > "$SYSCTL"; sysctl -q -p "$SYSCTL"

# 4. Tap devices owned by the user. Existing correct ones are left alone, so running turtles are not disturbed.
for i in $(seq 0 $((COUNT - 1))); do
  c=bt-tap$i
  if nmcli -t -f NAME con show | grep -qx "$c"; then
    [ "$(nmcli -g tun.owner con show "$c")" = "$UID_NUM" ] && [ "$(nmcli -g connection.zone con show "$c")" = "$ZONE" ] && continue
    nmcli con delete "$c" >/dev/null
  fi
  nmcli con add type tun con-name "$c" ifname "$c" mode tap owner "$UID_NUM" tun.pi no \
    ipv4.method manual ipv4.addresses "10.200.$i.1/30" ipv6.method disabled \
    connection.zone "$ZONE" connection.autoconnect yes >/dev/null
  nmcli con up "$c" >/dev/null
done

echo "Done. Network slots for $USER_NAME:"
ip -br addr | grep '^bt-tap' || true
