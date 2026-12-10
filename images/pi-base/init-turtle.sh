#!/bin/sh
# PID 1 inside a Box Turtle turtle microVM. Nothing persists: /agent and /tmp are RAM.
# Kernel arguments (set by the host launcher):
#   bt_mode=interactive|job|measure  bt_cred=inject|login  bt_tokens=1  bt_dns=<ip>  bt_rows/bt_cols
#   bt_netcheck=<ip:port,...>  (self-test only) report whether each target accepts a TCP connection
# GitHub (ADR 0012): if the seed disk has github-token/github-repos/gitconfig, repos are cloned into /work at boot and
# the token is refreshed over vsock port 1026.
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mkdir -p /dev/pts; mount -t devpts devpts /dev/pts; mount -t tmpfs tmpfs /tmp
arg() { tr ' ' '\n' < /proc/cmdline | sed -n "s/^$1=//p"; }
poweroff_now() { sync; umount /tmp/secrets /work 2>/dev/null; echo b > /proc/sysrq-trigger; }
# Find a disk by its ext4 label (superblock offset 1024 + 120, 16 bytes); disk order can change between launches
disk() { for d in /dev/vd[b-z]; do [ -b "$d" ] || continue
  [ "$(dd if="$d" bs=1 skip=1144 count=16 2>/dev/null | tr -d '\000')" = "$1" ] && { echo "$d"; return; }; done; }
WORK_DEV=$(disk bt-work); SECRETS_DEV=$(disk bt-secrets); AGENT_DEV=$(disk pi-agent)

# Pi's agent directory: RAM only, unless the host attaches a persistent disk (label pi-agent)
if [ -n "$AGENT_DEV" ]; then mount "$AGENT_DEV" /agent; else mount -t tmpfs -o mode=0700 tmpfs /agent; fi

# Agent seed disk (label bt-secrets), built by the host in RAM for this run only.
#   inject: copy its files into /agent (auth.json with an access token only, and a profile's APPEND_SYSTEM.md and
#           AGENTS.md), then detach the disk.
#   login:  /agent/auth.json links to the writable disk, so the host can collect the new sign-in afterwards.
if [ -n "$SECRETS_DEV" ]; then
  mkdir -p /tmp/secrets
  if [ "$(arg bt_cred)" = login ]; then
    mount -o nodev,nosuid,noexec "$SECRETS_DEV" /tmp/secrets
    rm -f /agent/auth.json; ln -s /tmp/secrets/auth.json /agent/auth.json
    echo "BT: credentials: sign-in mode (new sign-in is handed back to the host)"
  else
    mount -o ro,nodev,nosuid,noexec "$SECRETS_DEV" /tmp/secrets
    cp -r /tmp/secrets/. /agent/ 2>/dev/null; rm -rf /agent/lost+found; chmod 600 /agent/auth.json 2>/dev/null
    umount /tmp/secrets
    chmod 600 /agent/github-token 2>/dev/null
    echo "BT: credentials: $( [ -s /agent/auth.json ] && echo 'access token injected' || echo none)$( [ -f /agent/APPEND_SYSTEM.md ] && echo ', profile prompt')$( [ -f /agent/AGENTS.md ] && echo ', AGENTS.md')$( [ -s /agent/github-token ] && echo ', GitHub token')"
  fi
fi

[ -n "$WORK_DEV" ] && mount "$WORK_DEV" /work

# Token helper: ask the host for a fresh access token over vsock (CID 2, port 1025; the host answers only this) and
# write it to /agent/auth.json under Pi's own lock directory. Pi re-reads auth.json before it would renew, so a
# long-running Pi keeps working without ever holding a refresh token.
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
export NODE_OPTIONS=--no-network-family-autoselection   # IPv4-only VM; Node's IPv6/IPv4 racing fails on slow links
export HOME=/root PATH=/opt/turtle/node_modules/.bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-256color
export PI_CODING_AGENT_DIR=/agent PI_SKIP_VERSION_CHECK=1
export GIT_CONFIG_GLOBAL=/agent/gitconfig GH_CONFIG_DIR=/agent/gh   # the root disk is read-only
dns=$(arg bt_dns)
if [ -n "$dns" ]; then echo "nameserver $dns" > /tmp/resolv.conf; mount --bind /tmp/resolv.conf /etc/resolv.conf; fi
echo "BT: boot-done uptime=$(cut -d' ' -f1 /proc/uptime)s ip=$(awk '/32 host/{print f} {f=$2}' /proc/net/fib_trie | sort -u | grep -v '^127' | tr '\n' ' ')"

# Clone the profile's GitHub repositories into /work (the token is used through the git credential helper)
if [ -s /agent/github-repos ] && [ -n "$WORK_DEV" ]; then
  while read -r repo; do
    [ -n "$repo" ] || continue
    name=${repo#*/}
    if [ -e "/work/$name" ]; then echo "BT: github: /work/$name exists, not cloning"; continue; fi
    if git clone -q "https://github.com/$repo.git" "/work/$name" 2>/tmp/clone.err; then echo "BT: github: cloned $repo"
    else echo "BT: github: could not clone $repo: $(tail -1 /tmp/clone.err)"; fi
  done < /agent/github-repos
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
    echo "BT: starting pi (/quit stops the VM)"
    setsid sh -c 'exec pi </dev/ttyS0 >/dev/ttyS0 2>&1'
    echo "BT: pi exited, powering off"; poweroff_now ;;
  job)
    # One task from /work/task.txt, answer printed to the console, then power off
    echo "BT: job start"
    pi -p "$(cat /work/task.txt)" </dev/null >/tmp/job.out 2>&1; rc=$?
    sed 's/^/BT-OUT: /' /tmp/job.out
    echo "BT: job exit=$rc uptime=$(cut -d' ' -f1 /proc/uptime)s"
    poweroff_now ;;
  *)
    # measure: idle Pi plus memory reports every 5 s
    script -qfc pi /dev/null >/dev/null 2>&1 </dev/null &
    i=0
    while true; do
      sleep 5; i=$((i+5))
      echo "BT: t=${i}s guest $(awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}/^Cached/{c=$2}END{printf "used=%dMB cache=%dMB of %dMB", (t-a)/1024, c/1024, t/1024}' /proc/meminfo)"
      for d in /proc/[0-9]*; do r=$(awk '/VmRSS/{print int($2/1024)}' $d/status 2>/dev/null); [ "${r:-0}" -ge 5 ] && echo "BT:    proc $(cat $d/comm) rss=${r}MB"; done
    done ;;
esac
