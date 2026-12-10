#!/usr/bin/env bash
# build-image.sh NAME [--force]: build images/NAME/ with Podman and convert it to a read-only Firecracker root disk.
# No root needed. Skips the build when images/NAME/ has not changed since the last build (unless --force).
#   central  -> $BT_HOME/mgmt/rootfs.ext4             (central command VM)
#   other    -> $BT_HOME/turtles/NAME/rootfs.ext4     (turtle image)
# The disk is written as .new and then renamed, so running VMs keep their current disk until they restart.
set -euo pipefail
NAME=${1:?usage: build-image.sh NAME [--force]}
FORCE=${2:-}
[[ $NAME =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || { echo "bad image name: $NAME" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC=$ROOT/images/$NAME
[ -f "$SRC/Containerfile" ] || { echo "no $SRC/Containerfile" >&2; exit 1; }
BT_HOME=${BT_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/box-turtle}
if [ "$NAME" = central ]; then
  OUT_DIR=$BT_HOME/mgmt LABEL=bt-mgmt-root IMAGE=localhost/bt-central:latest
else
  OUT_DIR=$BT_HOME/turtles/$NAME LABEL=turtle-root IMAGE=localhost/bt-turtle-$NAME:latest
fi
OUT=$OUT_DIR/rootfs.ext4
mkdir -p "$OUT_DIR"; chmod 700 "$OUT_DIR"

# Source fingerprint: every file's path and content under images/NAME/, plus this script (it shapes the disk too)
STAMP=$( { cd "$SRC" && find . -type f -not -path '*/node_modules/*' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum; \
          sha256sum < "$ROOT/scripts/build-image.sh"; } | sha256sum | cut -d' ' -f1)
if [ "$FORCE" != --force ] && [ -f "$OUT" ] && [ "$(cat "$OUT.source" 2>/dev/null)" = "$STAMP" ]; then
  echo "  $NAME: up to date"; exit 0
fi

echo "  $NAME: building (this can take a few minutes the first time)"
podman build -q -t "$IMAGE" "$SRC" >/dev/null
podman unshare bash -c '
  set -euo pipefail
  m=$(podman image mount "$1")
  tmp=$(mktemp -d)
  trap "rm -rf \"$tmp\"; podman image unmount \"$1\" >/dev/null" EXIT
  cp -a "$m"/. "$tmp"/
  # Podman supplies /etc/hosts and /etc/resolv.conf at run time and leaves them out of images; the guest init
  # bind-mounts its own over them, so the files must exist
  for f in etc/hosts etc/resolv.conf; do [ -e "$tmp/$f" ] || : > "$tmp/$f"; done
  : > "$2.new"
  mkfs.ext4 -q -F -L "$3" -d "$tmp" "$2.new" 1G
' _ "$IMAGE" "$OUT" "$LABEL"
mv -f "$OUT.new" "$OUT"
echo "$STAMP" > "$OUT.source"
echo "  $NAME: wrote $OUT"
