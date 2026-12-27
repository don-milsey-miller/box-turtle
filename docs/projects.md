# Running a backlog: one issue, or a project

A workflow can be started by GitHub in two ways. Pick one per piece of work; Box Turtle's workflows don't change
either way.

| You have | Use | What happens |
|---|---|---|
| One issue, or a few that don't depend on each other | A **label** trigger (or **new issue**) | Adding the label starts one run for that issue. You add it again to run it again |
| Several issues where some must be done before others | A **project** trigger | Box Turtle reads a milestone's (or label's) issues and runs them one at a time, each only once every issue it is "blocked by" is closed as completed |

Both use the same automatic line: one automatic run at a time, your own runs first, **Pause** holds it, and every
merge waits for your **Approve and merge**. Nothing in Box Turtle plans the work: you, or an outside coding agent
working for you, write the issues on GitHub.

## Preparing a project

GitHub is the record. Box Turtle reads it and never edits the plan.

1. **Write the specification outside the project.** A design document, a pull request or a discussion. If it is an
   issue, keep it out of the milestone, or make it a tracking issue (step 3).
2. **Make a milestone for the next bounded step only**, for example "Download queue v3", not the whole roadmap. Refine
   the next milestone when this one is done: later issues are better written once earlier ones have merged.
3. **Make a tracking issue** for the milestone and add the work as its **sub-issues**. An issue with sub-issues never
   runs, so a tracking issue (an epic, a roadmap) can sit in the milestone safely.
4. **Write each executable issue** so a turtle can finish it alone: what to change, acceptance criteria a test can
   check, and what not to touch. One pull request's worth of work per issue. Check the code first, so an issue asks
   for what is missing and not for something the app already does.
5. **Link the order with GitHub's "blocked by"** (the issue's **Relationships**, *Mark as blocked by*). Never write
   "depends on #12" in the text: Box Turtle ignores text. Issues with no blockers can run in any order; Box Turtle takes
   the lowest number first.
6. **Open the issues as the owner, a member or a collaborator.** Issues opened by an app (a bot, a GitHub App token)
   never run, so an outside agent creates them with the owner's own `gh` login.
7. **Check it in Box Turtle before turning it on.** Add the project trigger (below), turn it on, and open **Issues**:
   each issue is listed as ready, blocked (with what it waits for), a tracking issue, or doesn't run (and why). If
   something is wrong, turn it off, fix the issues on GitHub, and turn it on again.

## A worked example

A small feature for a web app, in milestone 3 "Download queue v3". The issues were written in this order, which is
not the order they can run in:

| Issue | Title | Blocked by |
|---|---|---|
| #60 | Download queue v3 (tracking; sub-issues #61–#64) | |
| #61 | Show the queue's total size in the page header | #63, #64 |
| #62 | Let a person clear finished downloads from the queue | |
| #63 | Store each queued item's size | |
| #64 | Report the total queued size from the API | #63 |

Box Turtle runs #62 and #63 first (no blockers; #62 is the lower number, so it goes first), then #64 once #63 is
closed as completed, then #61 once both #63 and #64 are. #60 never runs. A chain (#63 → #64), independent work
(#62) and a join (#61) cover every shape a backlog has.

The same backlog with `gh` (replace `OWNER/REPO`; issue numbers are examples):

```sh
R=OWNER/REPO
gh api repos/$R/milestones -f title='Download queue v3' -f description='The next step of the queue: sizes and cleanup.'
# Create the issues (owner's login) in the milestone, each with its acceptance criteria
gh issue create -R $R --milestone 'Download queue v3' --title 'Store each queued item'"'"'s size' --body-file issue-63.md
# … the others the same way …
# Sub-issues of the tracking issue, and "blocked by" links: both take the issue's id, not its number
id() { gh api repos/$R/issues/$1 --jq .id; }
gh api repos/$R/issues/60/sub_issues -F sub_issue_id=$(id 61)
gh api repos/$R/issues/64/dependencies/blocked_by -F issue_id=$(id 63)
gh api repos/$R/issues/61/dependencies/blocked_by -F issue_id=$(id 63)
gh api repos/$R/issues/61/dependencies/blocked_by -F issue_id=$(id 64)
```

## Turning it on

On the workflow's **Triggers** tab, **+ Trigger**, then **A project**: choose the repository, the milestone (its title, such as
`v1.1`, or its number from its address, …/milestone/3) or a label, and the goal every run gets ("Implement this issue as its acceptance
criteria say."). Turn it on. Turning it on is your approval for the whole milestone: every issue in it that is
ready, now or later, runs. A repository has one project at a time.

The workflow should end with your approval and a merge, such as the shipped **Plan, build, test** template: a merge
is what closes an issue as completed, and that is what lets the issues waiting for it start.

**Every issue of a project runs the same workflow**, so choose one whose steps fit every issue. A workflow with
separate "build the backend" and "build the web page" steps suits issues that change both; for an issue that changes
only one of them, the other step has nothing to do and stops to ask you. Prefer one general build step (as in **Plan,
build, test**), or say in each issue which parts it doesn't touch so you can answer such a question quickly.

## While it runs

- **Issues** on the trigger shows what needs you, what is going now, what is ready and what is blocked.
- Each run comments on its issue as it goes; a merged run closes the issue as completed.
- A run that ends without a merge (it failed, you cancelled it, you rejected it) **holds** its issue: it doesn't
  run again on its own, and nothing waiting for it starts. Fix what went wrong (often the issue's text), then press
  **Retry** beside it under **Needs you**.
- A merge whose issue couldn't be closed leaves the issue held, saying so: close it on GitHub as completed.
- Closing an issue as **not planned** never releases what waits for it: remove the link, or close the waiting issues
  too.
- Restarting Box Turtle loses nothing: it picks up where the issues and runs are.

See [troubleshooting](troubleshooting.md) for "nothing starts" and the other states.

## On GitLab

Triggers and projects work the same way on a GitLab project (`gitlab:group/project`) once GitLab is connected
(**Connections** → **GitLab**) and a profile that uses the project is approved. What differs:

- **The order comes from a line in each issue's description**, because GitLab Free has no "blocked by" links:

  ```
  Blocked by: #12, #15
  ```

  Each reference is `#12` (this project) or `group/sub/project#12` (another project's issue, which Box Turtle doesn't
  read, so it keeps the issue waiting). Case doesn't matter, and several such lines add up. Anything else on the line,
  such as "Blocked by: #12 and the API work", holds the issue as **Can't tell**, with the reason: Box Turtle never
  guesses. A number that doesn't exist blocks the issue ("#77 doesn't exist"). At most 50 references.
- **A closed issue counts as done.** GitLab's Community Edition doesn't record why an issue was closed, so any close
  releases what waits for it, except an issue GitLab moved to another project or marked a duplicate: those keep
  waiting, with the reason. To stop a dependent from starting, leave its blocker open or edit its `Blocked by:` line.
- **Who counts:** issues opened by a member with at least the **Developer** role (inherited group memberships count);
  for a label trigger, the person who added the label must be a Developer or above. Bots never start a run,
  Box Turtle's own tokens included. Reporters and Guests can open issues and add labels, but they don't start runs.
- **Sub-tasks:** an issue whose children are all GitLab tasks runs. The turtle gets the list of its tasks and is
  told to do every one; when the merge request is merged and Box Turtle closes the issue, it closes those tasks too.
  Turtles themselves can't close issues or tasks.
- **Tracking issues and tasks never run:** an issue with a child that isn't a task (another issue) is a tracking
  issue, and a task never runs on its own.
- **The milestone**: its title (`v1.1`, or GitLab's `%v1.1`) or its number from its address (…/-/milestones/3). Only a
  project milestone can be used, not a group milestone; a label works across both.
- The notes on the issue are written by the project's turtle token (a bot in GitLab), and a merge request whose
  description says `Closes #12` closes the issue on merge, as Box Turtle would.
