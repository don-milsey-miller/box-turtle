# Profile file format (versions 1 to 4)

A **profile** describes one turtle role. The dashboard can **export** a profile to a file and **import** one, so an AI
coding agent (or a person) can draft a profile as a file. Examples: [`images/central/app/examples/`](../images/central/app/examples/)
(Planner, Developer, Tester). Blank template: [`templates/turtle/profile.json`](../templates/turtle/profile.json).

```json
{
  "format": "box-turtle-profile",
  "version": 1,
  "profile": {
    "name": "Reviewer",
    "role": "Reviews pull requests for clarity, risk and missing tests.",
    "responsibilities": "- Review one pull request at a time.\n- Never approve or merge it yourself.",
    "instructions": "How to work, and when to ask for help.",
    "info_sources": "- Where the turtle finds what it needs (each task starts fresh).",
    "agents_md": "# Project rules\n- …",
    "model": "",
    "thinking": "medium",
    "tools": ["read", "bash", "grep", "find", "ls"],
    "mem_mb": 512,
    "workspace_gb": 10,
    "github": { "repos": ["owner/repository"], "access": "read" },
    "files": [{ "name": "style-guide.md", "b64": "<base64 of the file>" }]
  }
}
```

| Field | Rules | Becomes |
|---|---|---|
| `format`, `version` | Exactly `"box-turtle-profile"` and `1` to `4`. Other versions are refused. Version 2 only adds a `model` that names a model server; version 3 adds `capabilities`; version 4 replaces `github` with `repositories`, which may name GitLab projects | |
| `name` | 1–60 characters, unique (an import gets " (2)" added if taken) | Profile name |
| `role` | One line, up to 200 characters | First lines of the turtle's instructions |
| `responsibilities`, `instructions`, `info_sources` | Text, up to 100,000 characters each | Sections of the turtle's instructions |
| `agents_md` | Text | Pi's `AGENTS.md` (project rules) |
| `model` | Empty, a ChatGPT model id Pi knows (`[A-Za-z0-9._-]`, up to 80), or (version 2) `{"connection": "<model server name>", "id": "<model id>"}` | Empty: the profile uses the default model set in Box Turtle. A text id: the profile's own choice on ChatGPT. An object: a model on a model server, by the server's name (see below) |
| `thinking` | Empty or `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Pi's `defaultThinkingLevel` |
| `tools` | Any of `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | Pi's `defaultTools` (shapes behaviour; not a security limit) |
| `mem_mb` | 128–4096; a turtle starts only within the host's limit (2048 by default) | Turtle memory |
| `workspace_gb` | 1–50 | Workspace size when it is first created |
| `github.repos`, `github.access` | Versions 1 to 3. Up to 20 `owner/name` of the connected GitHub account; `read` or `write` | Repositories cloned into `/work`, 1-hour passes |
| `repositories.repos`, `repositories.access` | Version 4, instead of `github`. Up to 20 repository identities (see below); `read` or `write` for all of them | As `github` |
| `capabilities` | Version 3. Up to 50 of `{"extension", "permission", "params"}` (see below) | Extensions' actions its turtles may call, checked by the host on every call |
| `files` | Up to 50, 10 MB total; names `[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}` | `/work/inputs` at every start |

## Repositories on GitHub and GitLab (version 4)
- A repository identity is a bare `owner/name` for GitHub, as in earlier versions, or `gitlab:group/project` for a
  project on this Box Turtle's GitLab Community Edition instance. GitLab groups may be nested
  (`gitlab:group/sub/project`, up to 20 levels of groups).
- `owner/name` and `gitlab:owner/name` are two different repositories.
- Box Turtle writes version 4 only when the profile has a GitLab project, and the older versions otherwise, so
  GitHub-only files don't change. A GitLab project in a version 1 to 3 file is refused.
- Importing GitLab access needs your approval, like any new access. GitLab projects are approved for one GitLab
  address: if that address changes, the profile's GitLab projects need your approval again before its turtles can
  use them. GitHub repositories of the same profile are not affected.
- **How turtles use GitLab projects.** Connect GitLab (Connections → GitLab); approving a profile's GitLab projects
  makes their tokens. A turtle's GitLab projects are cloned into `/work/<last part of the path>` (`gitlab:grp/sub/app`
  goes to `/work/app`, like GitHub repositories, so avoid two with the same last part), and it uses git and `glab`
  through Box Turtle: it holds a placeholder, never a token. `access` applies to both providers: `read` can fetch and
  read issues and merge requests; `write` can also push branches, open and edit merge requests (title, description,
  labels) and comment. Approving and merging are refused by Box Turtle. Pushing to main is blocked by a guard in the
  turtle and, where main is protected in GitLab (the default), by GitLab, since the turtle token is a Developer.
  Commits are made as the project's turtle token bot. A turtle doesn't start if GitLab isn't connected or a project has no tokens yet, and says which. Making
  a profile narrower (read only, or a project removed) applies to its running turtles at once.

## A model on a model server (version 2)
```json
"model": { "connection": "Home Ollama", "id": "qwen2.5-coder:7b" }
```
- `connection` is the model server's **name** as it appears on the Connections page (case doesn't matter), so the
  file means the same on another computer. `"ChatGPT"` means the built-in ChatGPT connection.
- `id` is the model's name as the server reports it, up to 200 characters (`:`, `/`, `@` and `+` allowed).
- A file never holds the server's address or its API key; those stay on the computer.
- Box Turtle writes version 2 only when the profile uses a model server, and version 1 otherwise.
- **The server isn't set up on this computer:** the profile still imports, keeps that choice and says so. Its
  turtles don't start (Box Turtle never quietly uses another model) until you add a model server with that name and
  that model on the Connections page, or choose another model for the profile. Once the server exists the profile
  uses it, even if you later rename the server.

## Capabilities (version 3)
```json
"capabilities": [
  { "extension": "my-service", "permission": "my-service.read", "params": { "labels": ["inbox"] } },
  { "extension": "json-check" }
]
```
- An **extension** adds tools or a connected service to Box Turtle (ADR 0034). The owner installs it on this computer
  and turns it on; a profile then grants its permissions. Installing, turning on and granting are separate: an
  installed extension gives no turtle anything until a profile grants it.
- `extension` is the extension's id. `permission` is one of the permissions it declares (`"<extension>.<name>"`);
  the turtle may call every action of the extension that needs that permission. A guest tool (one that runs inside
  the turtle, with no access to anything on the host) is listed by `extension` alone. Its files are copied into the
  profile's turtles and its tools appear in Pi; adding it still needs your approval. A connected service listed
  without a `permission` grants nothing.
- Each granted action appears in Pi as a tool named after it (`my-service.search` becomes `my-service_search`), only for
  turtles whose profile (and workflow step) grants it. A profile that picks Pi's tools (`tools`) gets these as well.
- `params` (optional) **only restrict** a permission, with the names and types the extension declares: a label
  list, a date window. A param left out means not restricted. Narrower means: every param kept, with the same value,
  or for a list a subset of it; adding a param is narrower. Box Turtle can't tell which way a number narrows, so a
  changed number counts as new access.
- A file names extensions and permissions, never anything of this computer's. A grant for an extension that isn't
  installed or turned on here is kept but grants nothing until it is.
- The host checks each call against the turtle's grants and the action's declared arguments; the tool the model
  sees is only a convenience. Narrowing a profile's capabilities, turning the extension off or removing it refuses a
  running turtle's next call at once; wider grants apply from its next start.
- Box Turtle writes version 3 only when the profile has capabilities.
- The profile editor shows them under **Extensions** (#82): a tick box per installed guest tool and per permission of
  a connected service, with a field per limit (param) the permission declares. Saving checks each limit against what
  the extension declares (an unknown limit, or one of the wrong kind, is refused). A grant for an extension that isn't
  installed, or a permission it doesn't declare, is kept as it is and marked "needs <extension>"; the profile list says
  so too. A save from an older page that sends no capabilities keeps the profile's own.

## What a turtle receives
Box Turtle assembles the turtle's instructions (added to Pi's own system prompt) from `name`, `role`,
`responsibilities`, `instructions` and `info_sources`, followed by fixed **Box Turtle rules**: each task starts with
a fresh conversation, where the workspace and shared files are, never push to or merge into main (hand code off the
way the step says: a pull request, or a pushed branch for a later step to combine; in a workflow, the step's
instructions about hand-off come before the profile's), message other turtles only when
they need to act or know something (no thanks or acknowledgements), and ask the person only for access, passwords,
approvals or decisions. Don't repeat those rules in a profile.

### What a turtle's machine has
Node 22 with npm, Python 3 with `venv` and `pip` (packages go in a virtual environment: `python3 -m venv /work/.venv`),
git, the GitHub CLI `gh`, `rg` and `fd`. There is no sudo and nothing else can be installed system-wide; a project
that needs another runtime downloads it into `/work`. `/work` is the workspace disk (`workspace_gb`, 10 GB by default).
`/tmp` is in memory and small (at most half the turtle's `mem_mb`): `TMPDIR` points to `/work/.turtle/tmp` instead.

## Only these fields
A file with any other field (at the top, in `profile`, in `github` or in a file entry) is refused, naming the field.
Box Turtle's own rules, approvals and settings can't be set by a file. Exported profiles always pass. A profile can
also travel inside a [workflow file](workflow-format.md).

## Access needs the owner's approval
Importing a profile that lists GitHub repositories or capabilities, any edit that adds a repository, changes read to
write, adds a capability or widens its params, and restoring a backup that would do any of these, asks the owner to
approve that access. A file can't grant itself access. Duplicating a profile doesn't copy its GitHub access or
capabilities.

## Writing a good profile (for AI agents)
- One job. If it needs two jobs, make two profiles.
- Say where information lives instead of relying on memory: each task starts fresh.
- Prefer `read` GitHub access unless the role must push branches and open pull requests.
- Don't fix how code is handed off ("always open a pull request"): a profile used in workflows hands off the way each
  step says. Write "hand off the way your step says" instead.
- Leave `model` empty unless the role needs a specific one. If it does, name the model server as the person named
  it on their Connections page; don't guess one.
- Never put secrets in a profile or its files.
