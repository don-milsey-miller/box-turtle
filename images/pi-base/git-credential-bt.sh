#!/bin/sh
# git credential helper: answers with the turtle's current GitHub installation token (read fresh on every use)
[ "$1" = get ] || exit 0
[ -s /agent/github-token ] || exit 0
echo username=x-access-token
echo "password=$(cat /agent/github-token)"
