#!/bin/sh
# gh with the turtle's current GitHub token (refreshed by the host every few minutes; see init-turtle.sh)
[ -s /agent/github-token ] || { echo "gh: this turtle has no GitHub access (no repositories in its profile)" >&2; exit 1; }
# Box Turtle guard (D6): turtles don't merge or approve pull requests; the person approves and merges (#13). This is
# a guard, not a lock: the token itself could still merge through GitHub's API unless main is protected on GitHub.
if [ "$1" = pr ]; then
  case "$2" in
    merge) echo "Box Turtle: turtles don't merge pull requests. Hand off your branch and commit; the person approves and merges it." >&2; exit 1 ;;
    review) for a in "$@"; do case "$a" in -a|--approve) echo "Box Turtle: turtles don't approve pull requests; the person does." >&2; exit 1 ;; esac; done ;;
  esac
fi
GH_TOKEN=$(cat /agent/github-token) GH_CONFIG_DIR=/agent/gh GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 exec /opt/gh/bin/gh "$@"
