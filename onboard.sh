#!/usr/bin/env bash
# onboard.sh: set up Box Turtle on this computer. Run as your normal user, from the box-turtle folder.
# Safe to re-run: every step skips what is already done. See docs/onboarding.md.
#
#   ./onboard.sh                  set up or update; asks for sudo once if the system step is needed
#   ./onboard.sh --slots N        network slots: most turtles that can run at once (default: as many 512 MB turtles
#                                 as this computer's memory allows, 4 to 16; system step)
#   ./onboard.sh --rebuild        rebuild the central command and turtle images even if unchanged
#   ./onboard.sh --no-self-test   skip the final self-test
#   ./onboard.sh --remove         stop and remove the service and the system network setup (keeps your data)
#   ./onboard.sh --remove --purge also delete Box Turtle's data, stored sign-ins and its Podman images
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
BT_HOME=${BT_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/box-turtle}
CRED_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/box-turtle
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNIT=$UNIT_DIR/bt-supervisor.service
PORT=8770

# Pinned downloads. Update deliberately, with new checksums.
FC_VERSION=v1.18.0
FC_URL=https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VERSION/firecracker-$FC_VERSION-x86_64.tgz
FC_SHA256=1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd
KERNEL_VERSION=6.1.155
KERNEL_URL=https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.15/x86_64/vmlinux-$KERNEL_VERSION
KERNEL_SHA256=e20e46d0c36c55c0d1014eb20576171b3f3d922260d9f792017aeff53af3d4f2

SLOTS= REBUILD= SELFTEST=1 REMOVE= PURGE=
while [ $# -gt 0 ]; do
  case "$1" in
    --slots) SLOTS=${2:?--slots needs a number}; shift ;;
    --rebuild) REBUILD=--force ;;
    --no-self-test) SELFTEST= ;;
    --remove) REMOVE=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
# Default slots (#109): as many 512 MB turtles as the supervisor's memory budget holds (its budget_mb: total minus the
# default reserve, central command and the supervisor), at least 4 and at most 16. Memory admission still decides
# whether each turtle can start, so a slot never lets the computer run out of memory.
if [ -z "$SLOTS" ]; then
  total=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  reserve=$(( total * 25 / 100 )); [ "$reserve" -lt 1536 ] && reserve=1536
  fit=$(( (total - reserve - (384 + 64) - 64) / (512 + 64) ))
  SLOTS=$(( fit < 4 ? 4 : fit > 16 ? 16 : fit ))
fi
[[ $SLOTS =~ ^[0-9]+$ ]] && [ "$SLOTS" -ge 1 ] && [ "$SLOTS" -le 16 ] || { echo "--slots must be 1..16" >&2; exit 2; }

step() { printf '\n== %s\n' "$*"; }
ok()   { printf '  ok    %s\n' "$*"; }
warn() { printf '  warn  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; FAILED=1; }
die()  { printf '\nonboard: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -ne 0 ] || die "run as your normal user, not root. It asks for sudo when needed."

supervisor_call() { python3 -I "$BT_HOME/host/bt-supervisor.py" call "$1"; }

# ---------------------------------------------------------------- remove
if [ -n "$REMOVE" ]; then
  step "Removing Box Turtle"
  systemctl --user disable --now bt-supervisor 2>/dev/null && ok "service stopped" || true
  rm -f "$UNIT"; systemctl --user daemon-reload
  # Runtime folder (RAM): sockets, locks and central command's VM config, whose kernel command line holds the
  # dashboard's access token. Nothing in it is needed once the service has stopped.
  RT=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/box-turtle
  [ -d "$RT" ] && rm -rf "$RT" && ok "runtime files removed"
  if ip -br link | grep -q '^bt-tap'; then
    echo "  The network setup needs sudo to remove:"
    sudo bash "$ROOT/host/setup-host.sh" --remove
  fi
  if [ -n "$PURGE" ]; then
    printf '  Delete %s (profiles, history, images) and %s (sign-ins)? Type yes: ' "$BT_HOME" "$CRED_DIR"
    read -r answer
    if [ "$answer" = yes ]; then
      rm -rf "$BT_HOME" "$CRED_DIR" && ok "data and sign-ins deleted"
      # Box Turtle's own Podman images (central command, turtle images, the old bt-mgmt name); nothing else
      imgs=$(podman images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E '^localhost/bt-(central|turtle-[a-z0-9-]+|mgmt):' || true)
      if [ -n "$imgs" ]; then
        # shellcheck disable=SC2086
        podman rmi $imgs >/dev/null 2>&1 && ok "Box Turtle's Podman images deleted" || warn "some Podman images could not be deleted: $imgs"
      fi
    else
      echo "  kept."
    fi
  else
    echo "  Kept $BT_HOME and $CRED_DIR. Use --remove --purge to delete them."
  fi
  exit 0
fi

# ---------------------------------------------------------------- 1. preflight
step "1/7 Checking this computer"
FAILED=
. /etc/os-release
if [[ " $ID $ID_LIKE " == *" rhel "* ]] && [[ ${VERSION_ID%%.*} == 10 ]]; then ok "$PRETTY_NAME"
else warn "$PRETTY_NAME: not the reference platform (Rocky Linux 10 / RHEL 10). Continuing, untested."; fi
[ "$(uname -m)" = x86_64 ] && /lib64/ld-linux-x86-64.so.2 --help 2>/dev/null | grep -q 'x86-64-v3 (supported' \
  && ok "x86-64-v3 CPU" || fail "needs a 64-bit x86-64-v3 CPU"
virt=$(systemd-detect-virt 2>/dev/null || true)
[ "$virt" = none ] || [ -z "$virt" ] && ok "running directly on the hardware" \
  || warn "running inside a virtual machine ($virt): nested virtualization is not supported"
if [ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ]; then ok "KVM usable by $USER"
else fail "/dev/kvm missing or not usable: enable virtualization in the firmware settings (see docs/troubleshooting.md)"; fi
mem=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)
[ "$mem" -ge 6800 ] && ok "memory ${mem} MB" || fail "memory ${mem} MB: 8 GB is the minimum"
mkdir -p "$BT_HOME"; chmod 700 "$BT_HOME"
free_gb=$(df -BG --output=avail "$BT_HOME" | tail -1 | tr -dc 0-9)
if [ "$free_gb" -ge 60 ]; then ok "${free_gb} GB free disk"
elif [ -f "$BT_HOME/mgmt/rootfs.ext4" ]; then warn "${free_gb} GB free disk (60 GB recommended: each turtle workspace reserves 10 GB)"
else fail "${free_gb} GB free disk: 60 GB needed (each turtle workspace reserves 10 GB)"; fi
se=$(getenforce 2>/dev/null || echo unknown)
[ "$se" = Enforcing ] && ok "SELinux enforcing" || warn "SELinux is $se (Box Turtle is designed for enforcing)"
[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] && ok "cgroups v2" || fail "cgroups v2 required"
systemctl --user show-environment >/dev/null 2>&1 && ok "systemd user session" || fail "no systemd user session"
for s in firewalld NetworkManager; do
  systemctl is-active -q "$s" && ok "$s running" || fail "$s is not running"
done
for c in python3 curl tar sha256sum nmcli firewall-cmd; do
  command -v "$c" >/dev/null || fail "missing command: $c"
done
grep -q "^$USER:" /etc/subuid && ok "subordinate user IDs for Podman" || fail "no /etc/subuid entry for $USER (needed by Podman)"
[ -z "$FAILED" ] || die "fix the FAIL items above and run ./onboard.sh again."

# ---------------------------------------------------------------- 2. system step (sudo)
step "2/7 System setup (the only step that needs sudo)"
uid=$(id -u)
missing=()
for p in podman e2fsprogs iproute openssl; do rpm -q "$p" >/dev/null 2>&1 || missing+=("package $p"); done
firewall-cmd --get-zones 2>/dev/null | tr ' ' '\n' | grep -qx boxturtle || missing+=("firewall zone")
firewall-cmd --get-policies 2>/dev/null | tr ' ' '\n' | grep -qx boxturtle-out || missing+=("firewall policy")
[ -f /etc/sysctl.d/90-boxturtle.conf ] || missing+=("IPv4 forwarding")
have=0
for i in $(seq 0 $((SLOTS - 1))); do
  [ "$(cat /sys/class/net/bt-tap$i/owner 2>/dev/null)" = "$uid" ] && have=$((have + 1))
done
[ "$have" -ge "$SLOTS" ] || missing+=("network slots ($have of $SLOTS)")
if [ ${#missing[@]} -eq 0 ]; then
  ok "already done ($SLOTS slots)"
else
  echo "  Needed: ${missing[*]}"
  echo "  Running host/setup-host.sh with sudo. Read it first if you like: it says exactly what it changes."
  sudo bash "$ROOT/host/setup-host.sh" "$USER" "$SLOTS" || die "the system step failed."
fi

# ---------------------------------------------------------------- 3. downloads
step "3/7 Downloads (Firecracker $FC_VERSION, guest kernel $KERNEL_VERSION)"
fetch() { # url sha256 dest
  local tmp; tmp=$(mktemp "$BT_HOME/runtime/.dl.XXXXXX")
  curl -fsSL --retry 3 -o "$tmp" "$1" || { rm -f "$tmp"; die "download failed: $1"; }
  echo "$2  $tmp" | sha256sum -c --quiet - || { rm -f "$tmp"; die "checksum mismatch for $1"; }
  mv -f "$tmp" "$3"
}
mkdir -p "$BT_HOME/runtime/firecracker" "$BT_HOME/runtime/kernel"
FC_BIN=$BT_HOME/runtime/firecracker/firecracker
if [ -x "$FC_BIN" ] && "$FC_BIN" --version 2>/dev/null | head -1 | grep -qx "Firecracker $FC_VERSION"; then
  ok "Firecracker $FC_VERSION"
else
  fetch "$FC_URL" "$FC_SHA256" "$BT_HOME/runtime/firecracker/release.tgz"
  tar -xzf "$BT_HOME/runtime/firecracker/release.tgz" -C "$BT_HOME/runtime/firecracker" --strip-components=1 \
    "release-$FC_VERSION-x86_64/firecracker-$FC_VERSION-x86_64"
  mv -f "$BT_HOME/runtime/firecracker/firecracker-$FC_VERSION-x86_64" "$FC_BIN"
  rm -f "$BT_HOME/runtime/firecracker/release.tgz"
  ok "Firecracker $FC_VERSION downloaded and verified"
fi
K=$BT_HOME/runtime/kernel/vmlinux-$KERNEL_VERSION
if [ -f "$K" ] && echo "$KERNEL_SHA256  $K" | sha256sum -c --quiet - 2>/dev/null; then ok "kernel $KERNEL_VERSION"
else fetch "$KERNEL_URL" "$KERNEL_SHA256" "$K"; ok "kernel $KERNEL_VERSION downloaded and verified"; fi
ln -sfn "vmlinux-$KERNEL_VERSION" "$BT_HOME/runtime/kernel/vmlinux"

# ---------------------------------------------------------------- 4. images
step "4/7 Images"
bash "$ROOT/scripts/build-image.sh" pi-base $REBUILD
# The model ids Pi knows for OpenAI, for the profile editor's suggestions (read from the image, so they always match).
# Not Pi's own models.json: that is written per turtle for an OpenAI-compatible connection (ADR 0033).
MODELS=$BT_HOME/turtles/pi-base/openai-models.json
rm -f "$BT_HOME/turtles/pi-base/models.json"   # its name before #44
if [ ! -s "$MODELS" ] || [ "$BT_HOME/turtles/pi-base/rootfs.ext4" -nt "$MODELS" ]; then
  podman run --rm --network none localhost/bt-turtle-pi-base:latest node -e '
    const m = require("/opt/turtle/node_modules/@earendil-works/pi-ai/dist/models.generated.js");
    const o = (m.MODELS || m.default || {}).openai || {};
    const ids = Object.keys(o).filter((k) => /^[A-Za-z0-9._-]{1,80}$/.test(k) && !/luna|image|tts|whisper|embed|audio|realtime|search|healthcare/i.test(k));
    const pi = require("/opt/turtle/node_modules/@earendil-works/pi-coding-agent/package.json").version;
    process.stdout.write(JSON.stringify({ provider: "openai", models: ids.sort(), pi }));' > "$MODELS.tmp" \
    && mv -f "$MODELS.tmp" "$MODELS" && echo "  pi-base: $(python3 -c "import json;print(len(json.load(open(\"$MODELS\"))[\"models\"]))") model ids listed" \
    || { rm -f "$MODELS.tmp"; warn "could not list Pi's models (the profile editor won't suggest model ids)"; }
fi
bash "$ROOT/scripts/build-image.sh" central $REBUILD

# ---------------------------------------------------------------- 5. service
step "5/7 Host supervisor service"
mkdir -p "$BT_HOME/host" "$UNIT_DIR"
changed=
for f in bt-supervisor.py bt-cred.py bt-github.py bt-inference.py bt-ext.py bt-gitlab.py; do
  cmp -s "$ROOT/host/$f" "$BT_HOME/host/$f" || { install -m 600 "$ROOT/host/$f" "$BT_HOME/host/$f"; changed=1; }
done
install -m 644 "$ROOT/images/central/app/public/favicon-64.png" "$BT_HOME/host/icon.png"   # desktop notifications
unit_text="# Box Turtle host supervisor: runs central command and starts turtles. Installed by onboard.sh.
# Logs: journalctl --user-unit bt-supervisor
[Unit]
Description=Box Turtle host supervisor
After=default.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
ExecStart=/usr/bin/python3 -I $BT_HOME/host/bt-supervisor.py run
Environment=BT_HOME=$BT_HOME
# Per-VM memory, CPU and process limits in child cgroups (no root); turtles yield CPU to the desktop
Delegate=yes
CPUWeight=50
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
KillMode=mixed
TimeoutStopSec=30
UMask=0077

[Install]
WantedBy=default.target"
if [ "$(cat "$UNIT" 2>/dev/null)" != "$unit_text" ]; then
  printf '%s\n' "$unit_text" > "$UNIT"; changed=1
fi
# A new central command image also needs a restart
[ "$BT_HOME/mgmt/rootfs.ext4" -nt "$BT_HOME/host/.started" ] 2>/dev/null && changed=1
systemctl --user daemon-reload
systemctl --user enable -q bt-supervisor
if systemctl --user is-active -q bt-supervisor; then
  if [ -n "$changed" ]; then
    running=$(supervisor_call '{"op":"list"}' 2>/dev/null | python3 -c 'import json,sys;print(len(json.load(sys.stdin).get("vms",[])))' 2>/dev/null || echo 0)
    [ "$running" = 0 ] || warn "$running turtle(s) running; restarting stops them"
    systemctl --user restart bt-supervisor; ok "service updated and restarted"
  else ok "service running"; fi
else
  systemctl --user reset-failed bt-supervisor 2>/dev/null || true
  systemctl --user start bt-supervisor; ok "service started"
fi
touch "$BT_HOME/host/.started"
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)
  [ "$code" != 000 ] && [ "$code" != 503 ] && break
  sleep 1
done
if [ "$code" = 000 ] || [ "$code" = 503 ]; then
  die "central command did not come up. See: journalctl --user-unit bt-supervisor -n 50"
fi
ok "central command is answering on http://127.0.0.1:$PORT"
# First-party extensions (ADR 0034): installed or updated, never enabled here. Installing grants nothing; enabling
# and granting are the owner's steps. An update that would widen access isn't applied without --approve.
for d in "$ROOT"/extensions/*/; do
  [ -f "$d/manifest.json" ] || continue
  if out=$(python3 -I "$BT_HOME/host/bt-supervisor.py" ext install "$d" 2>&1); then
    case "$out" in *"already installed"*) ;; *) ok "extension $out" ;; esac
  else warn "extension $(basename "$d") not installed: $out"; fi
done

# ---------------------------------------------------------------- 6. sign-in
step "6/7 Model sign-in"
APP_URL=$(cat "$BT_HOME/mgmt/app-url")
SIGNED_IN=
if python3 -I "$BT_HOME/host/bt-cred.py" status >/dev/null 2>&1; then ok "signed in"; SIGNED_IN=1
else
  warn "not signed in yet"
  echo "  Open this address once in your browser (it signs your browser in to the dashboard):"
  echo "    $APP_URL"
  echo "  Then use the sign-in page to connect your ChatGPT subscription, and run ./onboard.sh again for the self-test."
fi

# ---------------------------------------------------------------- 7. self-test
step "7/7 Self-test"
if [ -z "$SELFTEST" ]; then echo "  skipped (--no-self-test)"
elif [ -z "$SIGNED_IN" ]; then echo "  skipped until you have signed in"
else
  python3 -I "$BT_HOME/host/bt-supervisor.py" selftest || die "self-test failed. See docs/troubleshooting.md."
fi

printf '\nBox Turtle is ready. Dashboard: http://127.0.0.1:%s\n' "$PORT"
printf 'First time in this browser? Open the sign-in address in %s once.\n' "$BT_HOME/mgmt/app-url"
