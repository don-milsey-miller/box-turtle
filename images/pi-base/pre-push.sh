#!/bin/sh
# Box Turtle guard (D6): turtles never push to a repository's main branch. Work goes on a branch and a person merges
# the pull request (merge request on GitLab). This is a guard, not a lock: protect the branch on GitHub or GitLab for
# a hard limit. It runs for every remote, GitHub and GitLab alike.
# git runs this before every push, with the refs to push on stdin: <local ref> <local sha> <remote ref> <remote sha>
remote="$1"
default=$(git symbolic-ref --quiet --short "refs/remotes/$remote/HEAD" 2>/dev/null | sed "s#^$remote/##")
while read -r _ _ remote_ref _; do
  case "$remote_ref" in
    refs/heads/main|refs/heads/master|"refs/heads/${default:-main}")
      echo "Box Turtle: pushing to ${remote_ref#refs/heads/} is not allowed. Push a new branch and open a pull request" >&2
      echo "(a merge request on GitLab);" >&2
      echo "a person reviews and merges it." >&2
      exit 1 ;;
  esac
done
exit 0
