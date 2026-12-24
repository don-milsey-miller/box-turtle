#!/bin/sh
# glab through Box Turtle's host proxy (ADR 0045): the turtle holds only a placeholder token; the host adds the real
# one for this turtle's GitLab projects and refuses everything else. See init-turtle.sh for the settings.
[ -n "$GITLAB_HOST" ] || { echo "glab: this turtle has no GitLab access (no GitLab projects in its profile)" >&2; exit 1; }
# Box Turtle guard (D6): turtles don't merge or approve merge requests; the person approves and merges. The host proxy
# refuses these too, so this only gives a clearer message sooner.
if [ "$1" = mr ]; then
  case "$2" in
    merge|accept) echo "Box Turtle: turtles don't merge merge requests. Hand off your branch and commit; the person approves and merges it." >&2; exit 1 ;;
    approve|revoke|unapprove) echo "Box Turtle: turtles don't approve merge requests; the person does, in Box Turtle." >&2; exit 1 ;;
  esac
fi
exec /opt/glab/bin/glab "$@"
