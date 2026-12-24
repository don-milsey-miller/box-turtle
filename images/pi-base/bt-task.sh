#!/bin/sh
# bt-task: report on the task Box Turtle assigned to this turtle.
#   bt-task done "one-line summary" [HAND-OFF]    the task is finished
#   bt-task blocked "what you need"               you need the person (access, a password, an approval, a decision)
#   bt-task failed "why"                          you can't do it
#   bt-task rework "what must change" [HAND-OFF]  (workflow steps) send the work back to the earlier step
# HAND-OFF (workflow steps; checked by Box Turtle and passed to the next turtle):
#   --repo OWNER/NAME --branch BRANCH --commit SHA   code: the full commit SHA you pushed (git rev-parse HEAD)
#   (a GitLab project: --repo gitlab:GROUP/PROJECT, groups may be nested)
#   --file NAME[@VERSION]                            a shared file you published (bt-artifact); repeatable
# The report goes to Box Turtle central command, which shows it to the person.
set -e
state=${1:-}; msg=${2:-}
case "$state" in done|blocked|failed|rework) ;; *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;; esac
[ -s /agent/task.json ] || { echo "bt-task: this turtle has no assigned task" >&2; exit 1; }
shift 2 2>/dev/null || shift $#
line=$(node -e '
  const [state, msg, ...rest] = process.argv.slice(1);
  const h = {}, files = [];
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i], v = rest[i + 1];
    if (!["--repo", "--branch", "--commit", "--file"].includes(k) || v === undefined) { console.error("bt-task: unknown or incomplete option " + k); process.exit(2); }
    i++;
    if (k === "--file") { const [name, ver] = v.split("@"); files.push({ name, version: ver ? Number(ver) : 0 }); }
    else h[k.slice(2)] = v;
  }
  if (files.length) h.files = files;
  process.stdout.write(JSON.stringify({ state, message: String(msg || "").slice(0, 4000), ...(Object.keys(h).length ? { handoff: h } : {}) }));
' "$state" "$msg" "$@")
resp=$(printf '%s\n' "$line" | socat -t 60 -T 90 - VSOCK-CONNECT:2:1028 2>/dev/null) || { echo "bt-task: Box Turtle didn't answer" >&2; exit 1; }
echo "$resp"
printf '%s' "$resp" | grep -q '"ok": true'
