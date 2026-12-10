# Architecture

> Status: draft. Describes the intended design. Each part is marked **current** (works today) or **planned**.
> Interfaces and failure handling: [host-interface.md](host-interface.md).
> Dashboard pages and first-run experience: [design/dashboard.md](design/dashboard.md).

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
- A **profile** is a reusable definition. Basic: name, role, responsibilities, instructions, where to find
  information, and connections (ChatGPT always; GitHub repositories with read or write access). Advanced: `AGENTS.md`,
  input files, model, thinking level, Pi's tools, memory and workspace size. File format:
  [profile-format.md](profile-format.md). Current.
- Box Turtle assembles the turtle's instructions from the basic fields plus fixed rules (fresh context per task, where
  things live, never push to or merge into main, when to ask the person). Model, thinking and tools become Pi's
  `settings.json`. Current.
- **Access needs approval:** adding a repository or changing read to write asks the owner to approve; imports and
  duplicates can't grant themselves access. A guard in every turtle refuses pushes to main; the profile editor warns
  when main isn't protected on GitHub (GitHub Free can't protect private repositories). Current.
- A **turtle** is a running instance of a profile. A profile's changes apply to turtles started afterwards.
- **VM state and task state are separate:** a turtle's VM can be starting, running or stopped; its task can be
  idle, working, waiting for you, done or failed.
- **Turtles are named instances of a profile**: you can create several from one profile ("Developer", "Developer 2").
  Each has its own durable workspace and its own private shared-file group, and can be renamed or deleted. Current.
- Built-in example profiles **Planner, Developer, Tester** are added on first start; they can be edited, duplicated
  and re-added. Custom profiles can be created, imported and exported. Current.
- Each new assignment starts with fresh model context. A turtle is told where relevant information lives and
  fetches what it needs, within its access. Pi's earlier sessions stay on the workspace, so an interrupted task can
  be resumed (`/resume`).

## Working with a turtle
- **Interactive:** the dashboard opens Pi's own terminal for a running turtle in the browser. Current.
- **Tasks:** **Assign a task** on a turtle's page. The task **reserves** the turtle until it is done or cancelled, even
  while the turtle is stopped. Delivery starts the turtle in the task's own Pi session (fresh conversation; the
  workspace is kept); without room it waits in the queue and starts when resources free up. The turtle reports with
  `bt-task`: **done**, **waiting for you** (an attention item on Overview, in the turtle's words) or **failed**. A
  turtle that stops mid-task leaves the task **interrupted**; **Resume** continues it in the same session. Task
  states: queued, starting, working, waiting for you, interrupted, done, failed, cancelled. Current.
- **After a task:** when other work is waiting for resources, a turtle that finished its task at least 2 minutes ago
  is stopped to make room, unless its terminal is open in a browser. Otherwise it keeps running until the 30-minute
  idle rule stops it. Current.
- **Job:** a task and input files go in; files the turtle writes to `/work` come back as results. Current.
- Planned: workflows, where turtles in the same workflow hand work to each other through central command, with
  their activity recorded. There is no chat interface in central command; you talk to a turtle in its terminal.

## Overview, activity and notifications
- **Overview**: items that need you (in the turtle's own words, or a connection problem), a Get started checklist
  until setup is done, counts, current work, running turtles, quick actions, connections, recent activity and this
  computer's memory and disk. Current.
- **Activity**: a plain-language history of turtles, tasks, profiles (including access you approved), connections
  and the system, with filters. Routine problems are recorded without demanding attention; only what needs you is
  flagged. Kept 30 days on this computer; anything shaped like a password, token or key is removed before it is
  stored. Current.
- **Diagnostics export**: one file with versions, resources, events, sessions and the supervisor's recent log, secrets
  removed; turtle terminal output only if you tick it. Nothing is sent anywhere. Current.
- **Notifications**: when a turtle needs you, a notification and a sound. A dashboard tab with notification
  permission shows it; otherwise your desktop (GNOME) does, and the browser skips that one, so you never get both.
  Can be turned off in Settings. Current.
- **Settings**: resources on automatic, with manual limits under advanced (unsafe values are corrected and
  explained; "Back to automatic" undoes them), notifications, dashboard access, versions and the self-test. Current.

## Credentials and connections
- Managed on the dashboard's **Connections** page: connected, not connected, needs attention; connect, reconnect and
  disconnect. Secrets are never shown or sent to central command. Current.
- **Model:** your ChatGPT subscription, signed in once with Pi's own "OpenAI (ChatGPT subscription)" sign-in (an
  open-source client registering itself as "Pi"), inside a sign-in turtle that hands the result back to the host
  over its own channel. The **host** keeps the long-lived refresh token and renews it. Each turtle gets only a
  short-lived access token (about 1 hour), renewed by the host over a vsock channel that answers nothing but token
  requests, so turtles can run for hours. A rejected renewal shows as "needs attention". Current.
  OpenAI hasn't published terms for this use by open-source agents; check its current terms if that matters to you.
- **GitHub:** a GitHub App created from the dashboard with GitHub's manifest flow (no webhooks; contents, pull
  requests and issues), installed on only the repositories turtles may use. GitHub returns a one-time code that only
  the host exchanges for the app's private key, which stays on the host. A profile lists repositories and an access
  level (read or write); at launch the turtle gets a 1-hour token limited to exactly those repositories. Current.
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
- Central command keeps profiles, history and the launch queue on its data disk.
- **Workspace:** each profile's turtle has a durable disk at `/work` (10 GB reserved), kept across stops until the
  profile is deleted. Home folder and Pi's sessions live there; profile input files are refreshed in `/work/inputs`.
  Current.
- **Shared files:** turtles publish and fetch files through the host (`bt-artifact`). Each publish is a new version;
  nothing is overwritten. Turtles in the same workflow share a group; a turtle on its own has a private one; only
  the owner copies between groups. Current (workflows themselves are planned).
- The host never mounts or reads a disk a turtle wrote; jobs hand back their results as a shared file.
- Git work stays in each turtle's own clone; turtles exchange it through branches and pull requests.
- Planned: a read-only library of reference files the owner curates.

## Resources
Measured on the minimum spec (8 GB RAM):

| | Memory |
|---|---|
| Central command VM | about 136 MB |
| Host supervisor | about 25 MB |
| Each idle turtle | about 185–190 MB |

Turtles run on demand: a turtle with no terminal activity for 30 minutes is stopped cleanly (its workspace is kept).
A launch starts only if a network slot is free (4 by default) and the memory budget has room: total RAM minus a
reserve for the desktop (1.5 GB or 25%, whichever is larger) and central command. Otherwise central command queues it
and starts it when capacity returns. Each turtle runs with its own memory, CPU and process limits, and all turtles
yield CPU to the desktop. The dashboard shows memory and disk use, and says when more slots would fit. Current.

Measured on the minimum spec: a working turtle (Express: clone, `npm install`, 1,290 tests, Pi summarising the
code) completes at 256, 384, 512 and 1024 MB; a TypeScript build (`got`: install, build, tests) completes at 512 MB.
The default is **512 MB**. Memory allows about eight such turtles at once on 8 GB; four were tested together, with
4.4 GB still free.

## Scope
- One user, one host. No multiple users or teams, and no turtles across computers.
- Linux only (Rocky Linux 10 reference). Windows and macOS are not supported.
- No local models: the model runs in the cloud.
