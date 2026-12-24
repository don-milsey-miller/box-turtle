#!/bin/sh
# PID 1 inside a Box Turtle turtle microVM.
# Kernel arguments (set by the host supervisor):
#   bt_mode=interactive|job|probe|measure  bt_cred=inject|login  bt_tokens=1  bt_dns=<ip>  bt_rows/bt_cols
#   bt_netcheck=<ip:port,...>  (self-test only) report whether each target accepts a TCP connection
#   bt_model=1  the turtle's model uses an OpenAI-compatible connection: 127.0.0.1:11400 is bridged to vsock 1031
#   bt_gitlab=1  the turtle has GitLab projects: 127.0.0.1:11433 is bridged to vsock 1033 (the host's GitLab proxy)
# Disks (found by ext4 label): bt-work (/work: an instance's durable workspace, or a job's scratch disk),
# bt-secrets (read-only seed: access token, prompts, GitHub token, inputs/). /agent and /tmp are RAM.
# Host channels over vsock (CID 2): 1025 model token, 1026 GitHub token, 1027 shared files (bt-artifact),
# 1028 task reports (bt-task), 1029 sign-in hand-back (sign-in VMs only), 1030 workflow messages (bt-message),
# 1031 the model connection (the host's proxy; ADR 0033), 1033 GitLab (the host's proxy; ADR 0045). The host answers only the ports it opened for this VM.
# Clean stop: the host sends Ctrl+Alt+Del; this script stops Pi, unmounts /work and powers off.
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mkdir -p /dev/pts; mount -t devpts devpts /dev/pts; mount -t tmpfs tmpfs /tmp
arg() { tr ' ' '\n' < /proc/cmdline | sed -n "s/^$1=//p"; }
CHILD=
poweroff_now() { sync; umount /work 2>/dev/null; echo b > /proc/sysrq-trigger; }
stop_now() {
  echo "BT: stopping"
  if [ -n "$CHILD" ]; then
    kill -TERM -"$CHILD" 2>/dev/null || kill -TERM "$CHILD" 2>/dev/null
    n=0; while kill -0 "$CHILD" 2>/dev/null && [ $n -lt 25 ]; do sleep 0.2; n=$((n+1)); done
  fi
  poweroff_now
}
echo 0 > /proc/sys/kernel/ctrl-alt-del   # Ctrl+Alt+Del from the host becomes SIGINT for PID 1
trap stop_now INT TERM
# Find a disk by its ext4 label (superblock offset 1024 + 120, 16 bytes); disk order can change between launches
disk() { for d in /dev/vd[b-z]; do [ -b "$d" ] || continue
  [ "$(dd if="$d" bs=1 skip=1144 count=16 2>/dev/null | tr -d '\000')" = "$1" ] && { echo "$d"; return; }; done; }
WORK_DEV=$(disk bt-work); SECRETS_DEV=$(disk bt-secrets)

# Pi's agent directory: RAM only (credentials never touch a disk)
mount -t tmpfs -o mode=0700 tmpfs /agent

[ -n "$WORK_DEV" ] && mount -o noatime "$WORK_DEV" /work

# Seed disk (read-only, built by the host in RAM for this run): copy into /agent; inputs/ go to /work/inputs
if [ -n "$SECRETS_DEV" ]; then
  mkdir -p /tmp/secrets
  mount -o ro,nodev,nosuid,noexec "$SECRETS_DEV" /tmp/secrets
  for f in /tmp/secrets/*; do
    case "$(basename "$f")" in lost+found|inputs) ;; *) cp -r "$f" /agent/ ;; esac
  done
  if [ -d /tmp/secrets/inputs ] && [ -n "$WORK_DEV" ]; then
    rm -rf /work/inputs; mkdir -p /work/inputs; cp -r /tmp/secrets/inputs/. /work/inputs/
  fi
  umount /tmp/secrets
  # Capabilities (#80): granted guest bundles came in with the seed; Box Turtle's adapter gives Pi a tool for each
  # granted action of a connected service. Pi loads both from /agent/extensions.
  [ -f /agent/extensions/grants.json ] && cp /opt/turtle/extensions/box-turtle-capabilities.ts /agent/extensions/
  chmod 600 /agent/auth.json /agent/github-token 2>/dev/null
  echo "BT: seed: $( [ -s /agent/auth.json ] && echo 'access token' || echo 'no token')$( [ -f /agent/APPEND_SYSTEM.md ] && echo ', profile prompt')$( [ -f /agent/AGENTS.md ] && echo ', AGENTS.md')$( [ -f /agent/models.json ] && echo ', model connection')$( [ -s /agent/github-token ] && echo ', GitHub token')$( [ -s /agent/gitlab-repos ] && echo ', GitLab projects')$( [ -d /work/inputs ] && echo ', inputs')$( [ -f /agent/extensions/grants.json ] && echo ', capabilities')"
fi
[ "$(arg bt_cred)" = login ] && echo "BT: sign-in mode (the new sign-in is handed back to the host when Pi exits)"

# Token helper: ask the host for a fresh access token over vsock port 1025 and write it to /agent/auth.json under
# Pi's own lock directory. Pi re-reads auth.json before it would renew, so a long-running Pi keeps working without
# ever holding a refresh token. Same for the GitHub token (port 1026).
if [ "$(arg bt_tokens)" = 1 ]; then
  (
    while true; do
      sleep 300
      if socat -u -T 20 VSOCK-CONNECT:2:1025 OPEN:/agent/.auth.new,creat,trunc,perm=0600 2>/dev/null &&
         grep -q '"access"' /agent/.auth.new; then
        n=0; while ! mkdir /agent/auth.json.lock 2>/dev/null && [ $n -lt 50 ]; do sleep 0.2; n=$((n+1)); done
        mv -f /agent/.auth.new /agent/auth.json
        rmdir /agent/auth.json.lock 2>/dev/null
      else
        rm -f /agent/.auth.new
      fi
      if [ -s /agent/github-token ] &&
         socat -u -T 20 VSOCK-CONNECT:2:1026 OPEN:/agent/.gh.new,creat,trunc,perm=0600 2>/dev/null && [ -s /agent/.gh.new ]; then
        mv -f /agent/.gh.new /agent/github-token
      else
        rm -f /agent/.gh.new
      fi
    done
  ) &
fi

# The model connection (ADR 0033): Pi's models.json points at 127.0.0.1:11400; the host forwards to the one server
# this turtle may use and adds its API key there. Loopback is up: the kernel's ip= configuration raises it.
if [ "$(arg bt_model)" = 1 ]; then
  socat TCP-LISTEN:11400,bind=127.0.0.1,reuseaddr,fork VSOCK-CONNECT:2:1031 2>/dev/null &
fi
# GitLab (ADR 0045): git and glab talk to 127.0.0.1:11433; the host adds this turtle's token and allows only its own
# projects and access. The turtle holds a placeholder, never a GitLab token.
if [ "$(arg bt_gitlab)" = 1 ]; then
  socat TCP-LISTEN:11433,bind=127.0.0.1,reuseaddr,fork VSOCK-CONNECT:2:1033 2>/dev/null &
  export GITLAB_HOST=http://127.0.0.1:11433 GITLAB_TOKEN=bt-placeholder GLAB_SEND_TELEMETRY=0 GLAB_NO_PROMPT=1 \
    GLAB_CHECK_UPDATE=false GLAB_CONFIG_DIR=/agent/glab
  mkdir -p /agent/glab && chmod 700 /agent/glab
  /opt/glab/bin/glab config set -g telemetry false >/dev/null 2>&1
  /opt/glab/bin/glab config set -g check_update false >/dev/null 2>&1
  for k in api_protocol git_protocol; do /opt/glab/bin/glab config set -g --host 127.0.0.1:11433 "$k" http >/dev/null 2>&1; done
fi

# Home and Pi sessions live on /work, so tool caches (npm, git) are writable and an interrupted task can be resumed
# (Pi's /resume). Sign-in VMs keep everything in RAM.
if [ -n "$WORK_DEV" ] && [ "$(arg bt_cred)" != login ]; then
  mkdir -p /work/.turtle/home /work/.turtle/sessions /work/.turtle/tmp
  export HOME=/work/.turtle/home PI_CODING_AGENT_SESSION_DIR=/work/.turtle/sessions
  # /tmp is RAM (half the turtle's memory at most): big installs and builds go to the workspace disk instead (#108)
  export TMPDIR=/work/.turtle/tmp
else
  mkdir -p /tmp/home; export HOME=/tmp/home
fi
export NODE_OPTIONS=--no-network-family-autoselection   # IPv4-only VM; Node's IPv6/IPv4 racing fails on slow links
export PATH=/opt/turtle/node_modules/.bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-256color
export PI_CODING_AGENT_DIR=/agent PI_SKIP_VERSION_CHECK=1
export GIT_CONFIG_GLOBAL=/agent/gitconfig GH_CONFIG_DIR=/agent/gh   # the root disk is read-only
dns=$(arg bt_dns)
if [ -n "$dns" ]; then echo "nameserver $dns" > /tmp/resolv.conf; mount --bind /tmp/resolv.conf /etc/resolv.conf; fi
# The image has no /etc/hosts entries (container runtimes add them at run time); without them `localhost` doesn't resolve
printf '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost\n127.0.1.1\tturtle\n' > /tmp/hosts; mount --bind /tmp/hosts /etc/hosts
hostname turtle 2>/dev/null
echo "BT: boot-done uptime=$(cut -d' ' -f1 /proc/uptime)s ip=$(awk '/32 host/{print f} {f=$2}' /proc/net/fib_trie | sort -u | grep -v '^127' | tr '\n' ' ')"

# Clone the profile's GitHub repositories into /work (skipped if already there: the workspace is durable)
if [ -s /agent/github-repos ] && [ -n "$WORK_DEV" ]; then
  while read -r repo; do
    [ -n "$repo" ] || continue
    name=${repo#*/}
    if [ -e "/work/$name" ]; then echo "BT: github: /work/$name exists, not cloning"; continue; fi
    if git clone -q "https://github.com/$repo.git" "/work/$name" 2>/tmp/clone.err; then echo "BT: github: cloned $repo"
    else echo "BT: github: could not clone $repo: $(tail -1 /tmp/clone.err)"; fi
  done < /agent/github-repos
fi

# Clone the profile's GitLab projects the same way, through the proxy (/work/<last part of the path>)
if [ -s /agent/gitlab-repos ] && [ -n "$WORK_DEV" ]; then
  while read -r path; do
    [ -n "$path" ] || continue
    name=${path##*/}
    if [ -e "/work/$name" ]; then echo "BT: gitlab: /work/$name exists, not cloning"; continue; fi
    if git clone -q "http://127.0.0.1:11433/$path.git" "/work/$name" 2>/tmp/clone.err; then echo "BT: gitlab: cloned $path"
    else echo "BT: gitlab: could not clone $path: $(tail -1 /tmp/clone.err)"; fi
  done < /agent/gitlab-repos
fi

if [ -n "$(arg bt_netcheck)" ]; then
  for u in https://api.openai.com/v1/models https://auth.openai.com/ https://chatgpt.com/; do
    node -e "const u=process.argv[1],t=Date.now();fetch(u).then(r=>console.log('BT: fetch '+u+' status='+r.status+' in '+(Date.now()-t)+'ms')).catch(e=>console.log('BT: fetch '+u+' failed: '+e.cause))" "$u"
  done
  for target in $(arg bt_netcheck | tr ',' ' '); do
    node -e "const [h,p]=process.argv[1].split(':');const s=require('net').connect({host:h,port:+p,timeout:3000});s.on('connect',()=>{console.log('BT: connect '+process.argv[1]+' = OPEN');s.destroy()});s.on('timeout',()=>{console.log('BT: connect '+process.argv[1]+' = timeout');s.destroy()});s.on('error',e=>console.log('BT: connect '+process.argv[1]+' = '+e.code))" "$target"
  done
fi

cd /work 2>/dev/null || cd /tmp
case "$(arg bt_mode)" in
  interactive)
    stty -F /dev/ttyS0 rows "$(arg bt_rows)" cols "$(arg bt_cols)" 2>/dev/null
    # An assigned task runs in its own Pi session (fresh context per task; the same session again resumes it). The
    # task arrives as Pi's first message; a resumed task gets a short note instead. Arguments go through a file, not
    # the shell, so the task text is never interpreted.
    : > /tmp/pi-args
    if [ -s /agent/task.json ]; then
      # Workflow runs: central command composes the first message (null: start idle in the session; messages follow)
      node -e '
        const t = JSON.parse(require("fs").readFileSync("/agent/task.json", "utf8"));
        const first = "first" in t ? t.first : t.resume
          ? "Box Turtle: your turtle was restarted while you were working on this task. Look at your workspace and continue where you left off. Report with bt-task when you are done."
          : `Your task: ${t.title}\n\n${t.message}\n\nWhen it is done, run: bt-task done "<one-line summary>". If you need the person, run: bt-task blocked "<exactly what you need>". If you cannot do it, run: bt-task failed "<why>".`;
        const args = ["--session-id", t.id, "--name", t.title.slice(0, 80)];
        if (first) args.push("--", first);
        process.stdout.write(args.join("\0") + "\0");
      ' > /tmp/pi-args 2>/dev/null || : > /tmp/pi-args
      # Box Turtle extensions for a turtle with a task: messages (within a workflow run, and Continue from the
      # dashboard) and noticing when the model service fails (ADR 0022, 0028)
      mkdir -p /agent/extensions &&
        cp /opt/turtle/extensions/box-turtle-messages.ts /opt/turtle/extensions/box-turtle-model-watch.ts /agent/extensions/
      echo "BT: task $(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("/agent/task.json","utf8")).id)' 2>/dev/null)"
    fi
    echo "BT: starting pi (/quit stops the VM)"
    setsid sh -c 'exec xargs -0 -a /tmp/pi-args sh -c '"'"'exec pi "$@" </dev/ttyS0 >/dev/ttyS0 2>&1'"'"' pi' &
    CHILD=$!
    wait "$CHILD"
    if [ "$(arg bt_cred)" = login ]; then
      if [ -s /agent/auth.json ]; then socat -u -T 20 OPEN:/agent/auth.json VSOCK-CONNECT:2:1029 2>/dev/null
      else echo '{}' | socat -u -T 20 - VSOCK-CONNECT:2:1029 2>/dev/null; fi
    fi
    echo "BT: pi exited, powering off"; poweroff_now ;;
  job)
    # One task from /work/task.txt; the answer goes to the console; /work is published as result.tar
    echo "BT: job start"
    pi -p "$(cat /work/task.txt)" </dev/null >/tmp/job.out 2>&1 &
    CHILD=$!
    wait "$CHILD"; rc=$?
    sed 's/^/BT-OUT: /' /tmp/job.out
    tar -C /work --exclude=./.turtle --exclude=./lost+found -cf /tmp/result.tar . 2>/dev/null &&
      bt-artifact publish /tmp/result.tar result.tar >/dev/null 2>&1 || echo "BT: could not publish result.tar"
    echo "BT: job exit=$rc uptime=$(cut -d' ' -f1 /proc/uptime)s"
    poweroff_now ;;
  probe)
    # Check model (ADR 0033): one Pi run with only the read tool, asked to read a random token and repeat it. Pi's
    # JSON events are boiled down to one line (BT-PROBE) for the host, which decides what worked; never the prompt.
    echo "BT: probe start"
    mkdir -p /tmp/probe && cp /agent/probe-token /tmp/probe/token.txt 2>/dev/null
    PI_OFFLINE=1 timeout 180 pi --mode json -p --no-session --no-extensions --tools read \
      "Use the read tool to read the file /tmp/probe/token.txt, then reply with exactly the text it contains." </dev/null 2>/dev/null |
      node -e '
        const rl = require("readline").createInterface({ input: process.stdin });
        const s = { deltas: { text: 0, toolcall: 0, thinking: 0 }, assistant: [], tools: [], retries: 0, settled: false };
        const cut = (x, n) => String(x == null ? "" : x).slice(0, n);
        rl.on("line", (l) => {
          let e; try { e = JSON.parse(l); } catch { return; }
          if (e.type === "message_update") {
            const k = ((e.assistantMessageEvent || {}).type || "").replace(/_delta$/, "");
            if (k in s.deltas && /_delta$/.test(e.assistantMessageEvent.type)) s.deltas[k]++;
          } else if (e.type === "message_end" && e.message && e.message.role === "assistant" && s.assistant.length < 12) {
            const c = Array.isArray(e.message.content) ? e.message.content : [];
            s.assistant.push({ stop: e.message.stopReason, error: e.message.errorMessage ? cut(e.message.errorMessage, 600) : null,
              text: cut(c.filter((x) => x.type === "text").map((x) => x.text).join(""), 600),
              calls: c.filter((x) => x.type === "toolCall").slice(0, 4).map((x) => ({ name: cut(x.name, 60), argsError: x.argumentsError ? cut(x.argumentsError, 300) : null })) });
          } else if (e.type === "tool_execution_end" && s.tools.length < 6) {
            const r = e.result || {};
            s.tools.push({ name: cut(e.toolName, 60), isError: !!e.isError,
              text: cut((Array.isArray(r.content) ? r.content : []).map((x) => x.text || "").join(""), 300) });
          } else if (e.type === "auto_retry_start") s.retries++;
          else if (e.type === "agent_settled") s.settled = true;
        });
        rl.on("close", () => console.log("BT-PROBE: " + JSON.stringify(s)));
      '
    echo "BT: probe exit uptime=$(cut -d' ' -f1 /proc/uptime)s"
    poweroff_now ;;
  *)
    # measure: idle Pi plus memory reports every 5 s
    script -qfc pi /dev/null >/dev/null 2>&1 </dev/null &
    i=0
    while true; do
      sleep 5; i=$((i+5))
      echo "BT: t=${i}s guest $(awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}/^Cached/{c=$2}END{printf "used=%dMB cache=%dMB of %dMB", (t-a)/1024, c/1024, t/1024}' /proc/meminfo)"
    done ;;
esac
