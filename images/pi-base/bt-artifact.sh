#!/bin/sh
# bt-artifact: share files with the other turtles in this turtle's group (its workflow), through the host.
# Files are stored outside every VM as numbered versions. Nothing is ever overwritten or deleted from here.
#
#   bt-artifact publish FILE [NAME]        publish FILE (as NAME; default: its file name) as a new version
#   bt-artifact list                       list the group's files and versions (JSON)
#   bt-artifact fetch NAME [VERSION] [OUT] save a version (default: the latest) to OUT (default: NAME)
#
# Names: letters, digits, _ . - (up to 100 characters, not starting with . or -).
set -e
die() { echo "bt-artifact: $*" >&2; exit 1; }
check_name() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$' || die "bad name: $1"; }
req() { socat -t 120 -T 300 - VSOCK-CONNECT:2:1027 2>/dev/null || die "the shared file store is not available to this turtle"; }
ok() { printf '%s' "$1" | grep -q '"ok": true'; }

case "${1:-}" in
  publish)
    f=${2:?usage: bt-artifact publish FILE [NAME]}; [ -f "$f" ] || die "no such file: $f"
    n=${3:-$(basename "$f")}; check_name "$n"
    size=$(stat -c %s "$f")
    resp=$({ printf '{"op":"publish","name":"%s","size":%s}\n' "$n" "$size"; cat "$f"; } | req)
    echo "$resp"; ok "$resp" ;;
  list)
    printf '{"op":"list"}\n' | req; echo ;;
  fetch)
    n=${2:?usage: bt-artifact fetch NAME [VERSION] [OUT]}; check_name "$n"
    v=${3:-0}; case "$v" in *[!0-9]*) die "version must be a number" ;; esac
    out=${4:-$n}
    tmp=$(mktemp)
    printf '{"op":"fetch","name":"%s","version":%s}\n' "$n" "$v" | req > "$tmp"
    head -n 1 "$tmp" >&2
    if ok "$(head -n 1 "$tmp")"; then tail -n +2 "$tmp" > "$out"; rm -f "$tmp"; echo "saved $out" >&2
    else rm -f "$tmp"; exit 1; fi ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
