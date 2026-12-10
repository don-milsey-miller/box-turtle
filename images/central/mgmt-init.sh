#!/bin/sh
# PID 1 of the Box Turtle central command VM (the management VM).
# No network device. Talks to the host only over vsock:
#   host -> VM : vsock port 8080 -> socat -> web app on 127.0.0.1:8080   (browser, via the supervisor relay)
#   VM -> host : web app -> 127.0.0.1:9000 -> socat -> vsock CID 2 port 1024 (supervisor control API)
# Persistent data: ext4 disk labelled bt-mgmt-data, mounted at /data.
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mount -t tmpfs -o mode=1777 tmpfs /tmp
arg() { tr ' ' '\n' < /proc/cmdline | sed -n "s/^$1=//p"; }
disk() { for d in /dev/vd[a-z]; do [ -b "$d" ] || continue
  [ "$(dd if="$d" bs=1 skip=1144 count=16 2>/dev/null | tr -d '\000')" = "$1" ] && { echo "$d"; return; }; done; }

DATA=$(disk bt-mgmt-data)
if [ -z "$DATA" ] || ! mount -o noatime,commit=5 "$DATA" /data; then
  echo "BT-MGMT: data disk not found or not mountable; using RAM (nothing will be kept)"; mount -t tmpfs tmpfs /data
fi
ip link set lo up 2>/dev/null || true

# Host sends Ctrl+Alt+Del for a clean stop: the kernel turns it into SIGINT for PID 1.
echo 0 > /proc/sys/kernel/ctrl-alt-del
NODE_PID=
shutdown_now() {
  echo "BT-MGMT: stopping"
  [ -n "$NODE_PID" ] && kill "$NODE_PID" 2>/dev/null && sleep 1
  sync; umount /data 2>/dev/null; echo b > /proc/sysrq-trigger
}
trap shutdown_now INT TERM

socat VSOCK-LISTEN:8080,reuseaddr,fork TCP:127.0.0.1:8080 &
socat TCP-LISTEN:9000,bind=127.0.0.1,reuseaddr,fork VSOCK-CONNECT:2:1024 &

export HOME=/tmp BT_DATA=/data BT_APP_TOKEN="$(arg bt_app_token)" NODE_ENV=production
echo "BT-MGMT: boot-done uptime=$(cut -d' ' -f1 /proc/uptime)s"
while true; do
  node --disable-warning=ExperimentalWarning /opt/mgmt/server.js &
  NODE_PID=$!
  wait "$NODE_PID"
  echo "BT-MGMT: web app exited ($?), restarting"; sleep 1
done
