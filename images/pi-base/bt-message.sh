#!/bin/sh
# bt-message: talk to the other turtles in this workflow run, through Box Turtle.
#   bt-message send NAME "message"     send a message to another turtle in your run (by its name)
#   bt-message peers                   who you can message
# A message arrives in the other turtle's conversation (it is started if it was stopped). Its reply arrives in
# yours. Only turtles in the same workflow run can message each other; everything is recorded for the person.
set -e
die() { echo "bt-message: $*" >&2; exit 1; }
[ -s /agent/task.json ] && grep -Eq '"run": *true' /agent/task.json || die "this turtle is not in a workflow run, so it has nobody to message"
case "${1:-}" in
  send)
    to=${2:-}; text=${3:-}
    [ -n "$to" ] && [ -n "$text" ] || die 'usage: bt-message send NAME "message"'
    line=$(node -e 'process.stdout.write(JSON.stringify({op: "send", to: process.argv[1], text: process.argv[2]}))' "$to" "$text")
    resp=$(printf '%s\n' "$line" | socat -t 30 -T 60 - VSOCK-CONNECT:2:1030 2>/dev/null) || die "Box Turtle didn't answer"
    echo "$resp"
    printf '%s' "$resp" | grep -q '"ok": true' ;;
  peers)
    node -e 'const t = JSON.parse(require("fs").readFileSync("/agent/task.json", "utf8"));
      if (!t.run) { console.log("This turtle is not in a workflow run."); process.exit(1); }
      console.log((t.peers || []).join("\n") || "nobody")' ;;
  *)
    sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
