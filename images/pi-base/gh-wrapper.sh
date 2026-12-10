#!/bin/sh
# gh with the turtle's current GitHub token (refreshed by the host every few minutes; see init-turtle.sh)
[ -s /agent/github-token ] || { echo "gh: this turtle has no GitHub access (no repositories in its profile)" >&2; exit 1; }
GH_TOKEN=$(cat /agent/github-token) GH_CONFIG_DIR=/agent/gh GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 exec /opt/gh/bin/gh "$@"
