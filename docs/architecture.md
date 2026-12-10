# Architecture

> Status: draft. Describes the intended design. Each part is marked **current** (works today) or **planned**.
> Interfaces and failure handling: [host-interface.md](host-interface.md).

## Overview
Box Turtle runs on one Linux computer (the **host**) for one person. Three parts:

```
 Browser (this computer only)
    │  http://127.0.0.1:8770
    ▼
┌──────────────────────── Host (Rocky Linux 10, your normal user) ─────────────────────────┐
│ Host supervisor (systemd user service)                                                   │
│  • starts and stops all microVMs        • keeps credentials (model sign-in, GitHub key)  │
│  • relays the dashboard to the browser  • accepts only a fixed list of requests          │
│       │ vsock (no network)                 │ vsock: access tokens only                   │
│       ▼                                    ▼                                             │
│ ┌──────────────────────┐          ┌──────────┐ ┌──────────┐                              │
│ │ Central command VM   │          │ Turtle VM│ │ Turtle VM│  …  one microVM              │
│ │ dashboard, profiles, │          │ Pi + role│ │ Pi + role│     per running turtle       │
│ │ history; no network, │          └────┬─────┘ └────┬─────┘                              │
│ │ no credentials       │               └──── tap devices, NAT ──► internet only          │
│ └──────────────────────┘                    (not the host, not the local network)        │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

## Components
| Component | Role | Status |
|---|---|---|
| **Host supervisor** | Background service (systemd user service, no root). The only part that can start VMs. Keeps credentials. Accepts a fixed, validated list of requests from central command: list, launch, stop, attach terminal, fetch results, connection status, start sign-in | Current |
| **Central command** | A persistent microVM running the web dashboard, with its own data disk for profiles, history and activity. No network device: it talks to the supervisor only over vsock. Never receives credentials | Current |
| **Turtle** | A microVM running Pi Coding Agent with a profile's role prompt, `AGENTS.md` and input files | Current |
| **Turtle image** | A container image built with Podman from a `Containerfile` and a `package-lock.json` (Node.js, Pi, `ripgrep`, `fd`, `socat`, guest init), converted to a read-only VM disk. Pi downloads nothing at run time | Current |
| **Onboarding** | `onboard.sh`: checks the computer, runs the single `sudo` step, downloads Firecracker and the guest kernel (pinned, checksummed), builds images, installs the supervisor, checks sign-in, runs a self-test. See [onboarding.md](onboarding.md) | Current |

## Profiles and turtles
- A **profile** is a reusable definition: name, description, role prompt (added to Pi's system prompt), `AGENTS.md`,
  input files, memory size, and the connections and repositories it may use.
- A **turtle** is a running instance of a profile. A profile's changes apply to turtles started afterwards.
- **VM state and task state are separate:** a turtle's VM can be starting, running or stopped; its task can be
  idle, working, waiting for you, done or failed.
- Current: one running turtle per profile; starting it again opens its terminal. Planned: several instances per
  profile.
- Built-in example profiles (planned: Planner, Developer, Tester) can be copied and edited. Custom profiles are
  supported.
- Each new assignment starts with fresh model context. A turtle is told where relevant information lives and
  fetches what it needs, within its access.

## Working with a turtle
- **Interactive:** the dashboard opens Pi's own terminal for a running turtle in the browser. Current.
- **Job:** a task and input files go in; files the turtle writes to `/work` come back as results. Current.
- Planned: workflows, where turtles in the same workflow hand work to each other through central command, with
  their activity recorded. There is no chat interface in central command; you talk to a turtle in its terminal.

## Credentials and connections
- **Model:** your ChatGPT subscription, signed in once with a device code. The **host** keeps the long-lived
  refresh token and renews it. Each turtle gets only a short-lived access token (about 1 hour), renewed by the host
  over a vsock channel that answers nothing but token requests, so turtles can run for hours. Current.
- **GitHub:** a GitHub App you create and install on only the repositories turtles may use. The host keeps the
  App's private key. A profile lists repositories and an access level (read or write); at launch the turtle gets a
  1-hour token limited to exactly those repositories. Current.
- Default is no access: a profile gets only the connections and repositories you grant it.
- Merging into `main` needs your approval. Planned: branch-based work, with testing against a specific commit
  before you merge.

## Isolation
- Each turtle runs in its own Firecracker microVM: its own kernel, hardware virtualization (KVM), fixed memory.
- Turtles reach the internet through NAT. They can't reach the host, its services or the local network. They
  can't reach the supervisor's management requests.
- A turtle can read its own access tokens, and code it runs could misuse them until they expire. Grant only what
  the job needs.
- Onboarding's self-test checks the network rules on each computer. The design has not had an independent
  security review yet: **don't treat turtles as isolated until it has.**
- Firecracker runs without its `jailer`, which needs root at launch.

## Storage
- Central command keeps profiles, history and activity on its data disk.
- Current: a turtle keeps nothing after it stops except the `/work` files collected into history.
- Planned: durable per-turtle workspaces kept across stops, plus a shared area for turtles to exchange documents
  and files.

## Resources
Measured on the minimum spec (8 GB RAM):

| | Memory |
|---|---|
| Central command VM | about 136 MB |
| Host supervisor | about 25 MB |
| Each idle turtle | about 185–190 MB |

Turtles run on demand: start when needed, stop when not. The number of turtles running at once is capped by the
network devices created during setup. Planned: central command queues launches when memory is short and shows
when the computer is under pressure.

## Scope
- One user, one host. No multiple users or teams, and no turtles across computers.
- Linux only (Rocky Linux 10 reference). Windows and macOS are not supported.
- No local models: the model runs in the cloud.
