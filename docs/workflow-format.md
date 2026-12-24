# Workflow file format (`box-turtle-workflow`, version 5)

A workflow file holds one workflow and, if needed, the profiles its steps use. It lets your own coding agent
(for example Claude Code or Codex) draft a whole workflow for you: Box Turtle runs no AI for this. You import the
file on the dashboard, review what it would add, and approve any GitHub access it asks for. Nothing is saved before
you press Import, and nothing starts by itself.

On the dashboard: **Workflows → Draft with a coding agent…** writes a request for your agent (your objective, this
format and your current profiles). **Import…** reads a file. **Export** on a workflow writes one.

Version 2 adds `after` (which steps a step waits for, so steps can work at the same time) and `x`, `y` (where a step
sits on the canvas). Version 1 files still import: they have no `after`, so their steps are a line.

Version 3 lets a profile's `model` name a model server, as in [profile format](profile-format.md#a-model-on-a-model-server-version-2)
version 2: `{"connection": "<model server name>", "id": "<model id>"}`. Export writes version 3 when a profile in the
file uses a model server, and version 2 otherwise. A profile whose model server isn't set up on this computer still
imports; the review says so, and its turtles don't start until you add that server or choose another model. A
turtle's own model choice is not part of a workflow file.

Version 4 adds capabilities (extensions' actions, ADR 0034): a profile's `capabilities`, as in
[profile format](profile-format.md#capabilities-version-3) version 3, and a step's `capabilities`, which only narrow
its profile's. Export writes version 4 only when a profile or step in the file has them.

Version 5 lets profiles name GitLab projects: its profiles follow [profile format](profile-format.md#repositories-on-github-and-gitlab-version-4)
version 4 (`repositories` instead of `github`), and a step's `repos` may name a GitLab project of its profile. Export
writes version 5 only when a profile in the file has a GitLab project. A step can't hand off a GitLab branch yet
(hand-offs of GitLab work come with merge request approval), so a GitLab step's work ends in a merge request the
person merges.

Triggers (a workflow starting on its own from a GitHub issue or label, or a connected service's event) are not part
of this format: they belong to this installation's repositories and services and are set up on the dashboard, in the
workflow's editor.

Example: [templates/workflow/plan-build-test.json](../templates/workflow/plan-build-test.json) (uses the example
profiles Planner, Developer and Tester).

## Shape
```json
{
  "format": "box-turtle-workflow",
  "version": 2,
  "workflow": {
    "name": "Review and fix",
    "description": "Two reviewers look at once, a developer fixes what they found, you approve the merge.",
    "steps": [
      { "key": "s1", "kind": "turtle", "profile": "Reviewer", "turtle": "Code reviewer", "after": [],
        "title": "Review the code", "instructions": "List problems in the code as code-review.md; publish it and hand it off with --file code-review.md." },
      { "key": "s2", "kind": "turtle", "profile": "Reviewer", "turtle": "Docs reviewer", "after": [],
        "title": "Review the docs", "instructions": "List problems in the documentation as docs-review.md; publish it and hand it off with --file docs-review.md." },
      { "key": "s3", "kind": "turtle", "profile": "Developer", "title": "Fix", "after": ["s1", "s2"],
        "instructions": "Fix what both reviews list on a new branch, open a pull request and hand off --repo/--branch/--commit.",
        "rework_to": "s1", "max_rounds": 2 },
      { "key": "s4", "kind": "approval", "title": "Your approval", "instructions": "Check the pull request.", "after": ["s3"] }
    ]
  },
  "profiles": [
    { "name": "Reviewer", "role": "Finds problems in code and writes them down clearly.",
      "responsibilities": "", "instructions": "", "info_sources": "", "agents_md": "",
      "model": "", "thinking": "high", "tools": ["read", "bash", "write", "grep", "find", "ls"],
      "mem_mb": 512, "workspace_gb": 10,
      "github": { "repos": ["my-org/my-app"], "access": "read" }, "files": [] }
  ]
}
```

## Fields
| Field | Rules |
|---|---|
| `format`, `version` | Exactly `"box-turtle-workflow"`, and `5` (or `4`: profiles use `github`, GitHub only; `3`: no `capabilities`; `2`: also profiles' `model` is text only; `1`: also without `after`, `x`, `y`). Other versions are refused |
| `workflow.name` | Up to 60 characters. If taken, the import adds " (2)" |
| `workflow.description` | Text, up to 2,000 characters |
| `workflow.steps` | 1 to 8 steps. Without `after`, in order (a line); with it, in any order |
| `profiles` | Up to 8 profiles, each exactly the `profile` object of the [profile format](profile-format.md) |

A **turtle step**:

| Field | Rules |
|---|---|
| `key` | `s` and up to 3 digits (`s1`, `s2`, …), unique. Default: `s` + the step's position |
| `kind` | `"turtle"` (the default) |
| `profile` | Name of a profile in `profiles`, or else of a profile you already have. Required |
| `turtle` | Optional turtle name. An existing turtle with this name and profile, not used by another workflow, is reused; otherwise a new turtle is created with this name, or the profile's name if there is none (" 2" is added if the name is taken) |
| `title` | Up to 80 characters (default: the turtle's name) |
| `instructions` | What this step does, up to 20,000 characters. Say what to hand off: code as `--repo/--branch/--commit`, files with `bt-artifact publish` and `--file` |
| `repos` | Optional list of repository identities (`owner/name`, or in version 5 `gitlab:group/project`). **Only narrows** the profile's repositories; a repository the profile doesn't have is refused |
| `read_only` | Optional `true`/`false`: read-only GitHub access for this step |
| `tools` | Optional list. **Only narrows** the profile's tools |
| `capabilities` | Version 4. Optional list of `{"extension", "permission", "params"}`. **Only narrows** the profile's: left out, the step has all of them; `[]`, none. Each must be one the profile grants, with params at least as narrow; anything wider is refused |
| `after` | Optional list of step keys this step waits for: it starts when all of them are done, with all their hand-offs. `[]`: it starts the run (a workflow can have several first steps). Left out: the step before it in the list (the first step: `[]`). No loops |
| `x`, `y` | Optional numbers, 0 to 4,000: where the step sits on the dashboard's canvas. Left out: laid out automatically |
| `rework_to` | Optional key of a turtle step this one comes after (directly or not) that it can send work back to. The turtle sends it back with `bt-task rework "<what must change>"`; that text arrives as the earlier step's next task, in the same conversation, and that turtle hands off again when it's fixed |
| `max_rounds` | 1 to 5 (default 3): how many times work can be sent back before the run pauses for you |
| `talk_to` | Optional list of step keys this turtle may message (empty: every turtle in the run) |

An **approval step**: `key`, `kind: "approval"`, `title`, `instructions`, and optionally `after`, `x`, `y`. It can't
be a first step. It holds only its own branch: other steps keep working. A run that handed off code ends at your
approval: you approve and merge each pull request at its tested commit, send it back, or reject.

## Steps at the same time
Steps that don't wait for each other (directly or not) work at the same time: at most 4 at once. Each is its own
turtle in its own microVM with its own memory, so on a small computer they may take turns (the dashboard says so).
Box Turtle never combines their code: each is told to push its own branch, and a step after several code hand-offs
combines them on a branch of its own. If more than one pull request is left at the end, one Approve merges them all,
each only at its tested commit. When work is sent back, the step it goes to and the steps between it and the sender
run again; other branches are left alone.

## What Box Turtle checks
The file goes through the same rules as making the workflow by hand:
- **Only known fields.** A field the format doesn't define is refused, with its name. Box Turtle's own rules,
  approvals and settings can't be set by a file. Text in instructions stays text: Box Turtle adds its fixed rules
  after it, and enforces access outside the model.
- **Profiles:** the [profile format](profile-format.md) rules. A profile in the file with the same name and the same
  contents as one you have is reused. If the name is the same but anything differs, it is added as a new profile
  (" (2)"); a file never changes a profile you have.
- **Access is a proposal.** GitHub repositories and capabilities in the file's new profiles need your approval: the review lists them
  and Import stays off until you tick "I approve this access". A step can only narrow its profile's access, never
  widen it. Your Box Turtle backup repository can never be given to a turtle.
- Workflow rules: 1 to 8 steps, one turtle per step, at least one turtle step, no loops, an approval never first, at
  most 4 steps that could work at the same time, send back only to a turtle step this one comes after.

The whole import is one transaction: it all happens or none of it does. The file can be up to about 10 MB.

## Writing a good workflow (for AI agents)
- Reuse the person's profiles where they fit. The dashboard's request lists them.
- One job per step. Use a few steps; each one costs a turtle's memory while it runs.
- Put steps side by side (each with `"after"` the same earlier step) only when the work really splits, for example two
  independent reviews. Have the steps that push code each use their own branch, and add a step after them that
  combines the results when the goal needs one pull request. Say so in their instructions ("push your branch and hand
  it off; don't open a pull request"): a code step opens a pull request only when its instructions say to, or say
  nothing about it. A step's hand-off instructions come before its profile's general ones, so a profile that says
  "open a pull request" doesn't stop a side-by-side step that says not to.
- Least access: list only the repositories each profile needs, and prefer read access. Narrow further per step with
  `repos`, `read_only` and `tools`. A step that plans, reviews or tests work on a repository needs read access to it
  (or it stops to ask): give its profile read access; steps that change code need write access.
- End with an approval step when the workflow changes code.
- What a turtle can use: its repositories are cloned into `/work` (with read or write access as approved); a step
  that receives code gets the repository, branch and exact commit. Tell a reviewer to check that commit with git;
  don't rely on other GitHub features.
- Leave room for the goal: the person types a goal for every run. Instructions set the step's job and limits; let
  the goal supply what this run is about (which file, which feature) rather than fixing it in the instructions. If
  a goal conflicts with a step's instructions, the turtle asks the person before doing that part.
- Don't restate Box Turtle's rules (fresh context, never push to main, ask only for access or decisions).
- Never put passwords, tokens or keys in the file.
