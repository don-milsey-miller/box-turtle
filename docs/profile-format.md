# Profile file format (version 1)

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
| `format`, `version` | Exactly `"box-turtle-profile"` and `1`. Other versions are refused | |
| `name` | 1–60 characters, unique (an import gets " (2)" added if taken) | Profile name |
| `role` | One line, up to 200 characters | First lines of the turtle's instructions |
| `responsibilities`, `instructions`, `info_sources` | Text, up to 100,000 characters each | Sections of the turtle's instructions |
| `agents_md` | Text | Pi's `AGENTS.md` (project rules) |
| `model` | Empty or a ChatGPT model id Pi knows, `[A-Za-z0-9._-]`, up to 80 | A model id makes it the profile's own choice on ChatGPT (Pi's `defaultModel`, provider `openai`). Empty: the profile uses the default model set in Box Turtle, which may be on another connection (ADR 0033) |
| `thinking` | Empty or `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Pi's `defaultThinkingLevel` |
| `tools` | Any of `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | Pi's `defaultTools` (shapes behaviour; not a security limit) |
| `mem_mb` | 128–4096; a turtle starts only within the host's limit (2048 by default) | Turtle memory |
| `workspace_gb` | 1–50 | Workspace size when it is first created |
| `github.repos`, `github.access` | Up to 20 `owner/name` of the connected GitHub account; `read` or `write` | Repositories cloned into `/work`, 1-hour passes |
| `files` | Up to 50, 10 MB total; names `[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}` | `/work/inputs` at every start |

## What a turtle receives
Box Turtle assembles the turtle's instructions (added to Pi's own system prompt) from `name`, `role`,
`responsibilities`, `instructions` and `info_sources`, followed by fixed **Box Turtle rules**: each task starts with
a fresh conversation, where the workspace and shared files are, never push to or merge into main, and ask the person
only for access, passwords, approvals or decisions. Don't repeat those rules in a profile.

## Only these fields
A file with any other field (at the top, in `profile`, in `github` or in a file entry) is refused, naming the field.
Box Turtle's own rules, approvals and settings can't be set by a file. Exported profiles always pass. A profile can
also travel inside a [workflow file](workflow-format.md).

## Access needs the owner's approval
Importing a profile that lists GitHub repositories, and any edit that adds a repository or changes read to write,
asks the owner to approve that access. A file can't grant itself access. Duplicating a profile doesn't copy its
GitHub access.

## Writing a good profile (for AI agents)
- One job. If it needs two jobs, make two profiles.
- Say where information lives instead of relying on memory: each task starts fresh.
- Prefer `read` GitHub access unless the role must push branches and open pull requests.
- Leave `model` empty unless the role needs a specific one.
- Never put secrets in a profile or its files.
