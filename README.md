<p align="center">
  <img src="docs/images/box-turtle-logo.png" width="360"
       alt="Box Turtle logo: a cartoon box turtle whose shell is a sandbox, with a small robot building a sandcastle inside">
</p>

# Box Turtle

A self-hosted platform for creating and running small, single-purpose AI agents ("turtles") on one Linux
computer. Each turtle is [Pi Coding Agent](https://github.com/earendil-works/pi) with a role, instructions and
only the access its job needs.

You define reusable **profiles** (for example Planner, Developer, Tester) and launch **turtles** from them through
a local web dashboard. You don't need an AI coding agent such as Claude Code or Codex for everyday use. One can
optionally help you write profiles (see [AGENTS.md](AGENTS.md)).

> **Status: early.** Setup, the microVM runner, central command and a first dashboard work on the reference
> platform. The dashboard's planned layout, workflows and several other features are still to come. See
> [Status](#status).

## How it works
- **Central command:** a small, always-on virtual machine on your computer that hosts the web dashboard
  (`http://127.0.0.1:8770`, this computer only). It keeps profiles, history and activity. It never holds your
  passwords or sign-in tokens.
- **Host supervisor:** a background service running as your normal user. It is the only part that starts and
  stops virtual machines, and it keeps your model and GitHub credentials.
- **Turtles:** each running turtle is its own lightweight virtual machine (a Firecracker microVM) with Pi inside.
  Turtles start when needed and stop when done, to save memory.
- **Profiles vs. turtles:** a profile is a reusable definition (role prompt, `AGENTS.md`, input files, access).
  A turtle is a running instance of a profile. Editing a profile doesn't change turtles that are already running.

More detail: [docs/architecture.md](docs/architecture.md) and [docs/host-interface.md](docs/host-interface.md).

## Get started
```bash
git clone https://github.com/don-milsey-miller/box-turtle.git
cd box-turtle
./onboard.sh
```
See [docs/onboarding.md](docs/onboarding.md). Problems: [docs/troubleshooting.md](docs/troubleshooting.md).

## Security
Box Turtle is designed so that each turtle runs in its own microVM: separate kernel, no access to your files,
your local network or Box Turtle's own services, and only short-lived access tokens. Onboarding's self-test checks
the network rules on your computer. **The design has not had an independent security review yet, so don't rely
on Box Turtle for isolation.** Give turtles only tasks, files and repositories you would trust them with.

## Scope
- **One person, one computer.** No shared accounts, multiple users or teams, and turtles on different computers
  don't talk to each other.
- **Model:** your OpenAI ChatGPT subscription, signed in once, or your own OpenAI-compatible model servers (Ollama,
  vLLM, llama.cpp or a hosted service). Turtles never receive the long-lived sign-in or a server's key.
- **Other services** (GitHub first) are connected once and granted per profile. A profile gets only what it lists.
- **Profiles:** built-in examples to learn from and copy, plus your own.

## Requirements
- **Linux only** for now. Reference platform: **Rocky Linux 10** (or another RHEL 10-compatible distribution) with
  SELinux enforcing.
- Minimum hardware (what Box Turtle is designed and tested against): 8 GB RAM, 64-bit x86-64-v3 CPU with
  hardware virtualization, 60 GB free disk (a running turtle's workspace can grow to 10 GB), integrated graphics.
- **KVM** available to your user (`/dev/kvm`). Box Turtle runs directly on the host: it doesn't support running
  inside another virtual machine (nested virtualization).
- **One `sudo` step during setup** to create the network devices turtles use. Everyday use needs no root.
- A ChatGPT subscription that Pi can sign in with, or an OpenAI-compatible model server whose models can call tools.
  A model server can run on this computer, your network or the internet; the minimum hardware is too small to run
  a useful model locally.
- A GitHub account. Connecting it is part of setup: turtles keep and share their work in repositories you choose.

Windows and macOS are not supported.

## Status
| Capability | Status |
|---|---|
| One-command onboarding with self-test | Works |
| Turtles in Firecracker microVMs, host supervisor, central command | Works |
| ChatGPT subscription sign-in, refreshed on the host | Works |
| Profiles: create, edit, duplicate, import/export, Planner/Developer/Tester examples, model/thinking/tools, approval for wider access, push guard for main | Works |
| GitHub access per profile (GitHub App, 1-hour repository-scoped tokens) | Works |
| Lock main: a separate merging app, so only merges you approve can update main | Works |
| Connections page: providers (OpenAI, GitHub with Turtle access, Approved merges, Backups), summary, filters and search, side panels to set up and manage, one status vocabulary | Works |
| Model servers (OpenAI-compatible): add, list their models, model settings, Check model (streaming and tool calls with Pi); default model, profile and turtle model choice; a task keeps its model | Works (tested live with Ollama, vLLM and llama.cpp) |
| Model servers in profile files (format 2), workflow files (format 3) and backups, by name and never with keys | Works |
| Documentation, standards, profile format | Drafts |
| Independent security review | Planned |
| Dashboard navigation (Overview, Turtles, Workflows, Connections, Activity, Settings) | Works |
| Durable workspace per turtle, shared files within a group, launch queue, automatic memory/CPU/disk limits, idle stop after 30 minutes | Works |
| Turtles: several per profile, turtle page, Assign a task (reserves the turtle, starts or queues it), task reports and states, resume after interruption | Works |
| Workflows: steps run by turtles, in a line or in branches that work at the same time (up to 4) and join; runs that reserve their turtles (or wait in line), a fresh workspace per run, typed hand-offs (exact commit, pinned files), send-back with a round limit, messages between a run's turtles | Works |
| Workflows page: a library of workflow cards with pictures (search; new from a template or blank; duplicate, rename, export, delete), a whole-window canvas designer (place and wire steps, undo, keyboard for every action, step settings that open when needed) and a live run monitor on the same canvas; approval before merging to main (Approve and merge each tested commit, Send back, Reject); pause a run | Works |
| Workflow files: draft a workflow (and its profiles) with your own coding agent, import it with a review and approval of any new access, export ([docs/workflow-format.md](docs/workflow-format.md)) | Works |
| Triggers: a GitHub label or new issue, or a connected service's event, starts a workflow; automatic runs go one at a time in one line, your own work first | Works |
| Project triggers: a workflow runs a milestone's issues in the order GitHub's "blocked by" links set, one at a time, each merge approved by you | Being built (configuration, reading the backlog, starting ready issues, outcomes and retry) |
| Overview, Activity (30-day plain-language history, diagnostics export), Settings (manual limits, notifications, self-test), "needs you" notifications with sound | Works |
| Optional backup to your own private repository (automatic once you set it up: daily if changed; restore with preview and undo; [docs/backup.md](docs/backup.md)) | Works |

The roadmap and its decisions are tracked in GitHub issues.

## For AI agents
Start with [AGENTS.md](AGENTS.md).

## Layout
```
onboard.sh           Set up, update or remove Box Turtle
host/                Host supervisor, credential store, GitHub App tokens, the one root step
images/central/      Central command VM image (web dashboard)
images/pi-base/      Base turtle image (Pi Coding Agent)
AGENTS.md            Instructions for an AI coding agent helping with Box Turtle (optional)
docs/                Onboarding, troubleshooting, architecture, host interface, methodology, standards
templates/turtle/    Blank profile file (see docs/profile-format.md)
templates/workflow/  Example workflow file (see docs/workflow-format.md)
templates/extension/ Guest tool and connected service templates (see docs/extension-format.md)
extensions/          Box Turtle's own extensions (installed disabled by onboard.sh)
scripts/             Image builds and extension contract tests (scripts/extension-test.py)
turtles/             Example profiles (planned)
```

## License
Box Turtle is licensed under the [Apache License, Version 2.0](LICENSE) (SPDX: `Apache-2.0`).
