#!/bin/sh
# bt-task: report on the task Box Turtle assigned to this turtle.
#   bt-task done "one-line summary"        the task is finished
#   bt-task blocked "what you need"        you need the person (access, a password, an approval, a decision)
#   bt-task failed "why"                   you can't do it
# The report goes to Box Turtle central command, which shows it to the person.
set -e
state=${1:-}; msg=${2:-}
case "$state" in done|blocked|failed) ;; *) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;; esac
[ -s /agent/task.json ] || { echo "bt-task: this turtle has no assigned task" >&2; exit 1; }
line=$(node -e 'process.stdout.write(JSON.stringify({state: process.argv[1], message: process.argv[2].slice(0, 4000)}))' "$state" "$msg")
resp=$(printf '%s\n' "$line" | socat -t 30 -T 60 - VSOCK-CONNECT:2:1028 2>/dev/null) || { echo "bt-task: Box Turtle didn't answer" >&2; exit 1; }
echo "$resp"
printf '%s' "$resp" | grep -q '"ok": true'
