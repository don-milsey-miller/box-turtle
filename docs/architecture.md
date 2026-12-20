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
│  • starts and stops all microVMs        • keeps credentials (model sign-in, keys)        │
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
- **When the model forgets to report** (#65): the turtle's model-watch extension tells Box Turtle each time Pi stops
  normally (`settled`). If the task is still working, central command puts a fixed reminder into the conversation
  (at most twice since the last report), then shows the task as **May be finished** and leaves the decision to you:
  Mark done, Ask it to report, or Cancel. Nothing judges the work (no AI inside Box Turtle).
- **When the model service fails** (#39): a Pi extension in the turtle notices when Pi has stopped retrying a failed
  model call. A passing failure (overloaded, rate limited, a server error) is tried again after 2 and then 5 minutes;
  if it still fails, or the sign-in was refused or a usage limit was reached, the task waits for you with the reason
  and a notification. **Continue** tries again in the same conversation. A workflow run is not paused. Current.
- **After a task:** when other work is waiting for resources, a turtle that finished its task at least 2 minutes ago
  is stopped to make room, unless its terminal is open in a browser. Otherwise it keeps running until the 30-minute
  idle rule stops it. Current.
- **Job:** a task and input files go in; files the turtle writes to `/work` come back as results. Current.
- There is no chat interface in central command; you talk to a turtle in its terminal.

## Workflows
- **A workflow** is a set of steps wired together; each step is done by one turtle (one turtle per step) with optional
  instructions. A step **comes after** the steps it waits for: it starts when all of them are done, with all their
  hand-offs, and steps that don't wait for each other **work at the same time** (at most 4 at once, at most 8 steps,
  no loops). A plain list of steps is a line, as before (ADR 0031). A step may **narrow** what its turtle's profile allows (fewer repositories, read only, fewer tools),
  never widen it, and may be limited to messaging only some of the other turtles. A later step can **send work
  back** to an earlier one, at most N rounds (1–5, default 3); then the run pauses for you. An **approval step**
  (no turtle) makes the run wait for you. Current.
- **Workflows page** (three faces): a **library** of workflow cards, each with a small picture of its steps (search,
  New workflow from a template or blank, Duplicate, Rename, Export, Delete) with a second tab, **Runs & automation**,
  for every run and the automatic line; the **designer**, which takes the whole window when a workflow is opened,
  with tabs **Design**, **Runs** and **Triggers**; and the **run page**, the same canvas read only. **Design** is a
  canvas: steps are boxes you place freely and wire together (drag from a step's dot to another step, click the dot
  and then the next step, or tick **Comes after**), with pan, zoom, Tidy up, Undo/Redo and a key for every mouse
  action. Selecting a step opens its settings: name, turtle and instructions first; sending work back, narrowing and
  what the step can do (three layers: always, from its profile, this step only) are one click further. Problems (a
  loop, more than 4 steps at once, no turtle) are marked on the step and block saving; a note says when steps that
  can work at once need more memory than this computer has (they take turns). Leaving with unsaved changes asks
  first. Current.
- **A run** starts a workflow with a goal. It **reserves all its turtles at once**, or waits in line until they are
  all free (a turtle with a task, in another run, or running a session of its own is busy); nothing running is
  interrupted. Reserved turtles stay reserved while stopped, until the run is done or cancelled. Current.
- **The goal and the steps** (#40): every step sees the run's goal and its own instructions. The instructions set the
  step's job and limits; the goal says what this run is about. If they truly conflict, the turtle asks you
  (**Waiting for you**) before doing that part, and a later step that sees an earlier one settled a conflict on its
  own asks you too (it is told what the earlier step was asked to do). **Run…** lists what each step does. Current.
- **Each turtle in a run** gets a fresh workspace for that run (its own workspace and earlier work are not there),
  the run's own shared files, one Pi conversation for the whole run, and its own GitHub tokens, revoked when its VM
  stops. Run workspaces and shared files are deleted 7 days after the run ends; **Delete run** removes a finished run and
  everything it left at once. Current.
- **Steps and hand-offs:** a turtle ends its step with `bt-task`. **done** starts every step after it whose other
  steps are done too, each with a typed hand-off: code as repository + branch + exact commit (checked on GitHub;
  only the turtle's own repositories) and shared files pinned to a version. Box Turtle never combines code: steps
  working at the same time are told to push their own branches, and a step that gets several code hand-offs combines
  them itself. **rework** sends the work back: that step and the steps between it and the sender run again; other
  branches are left alone. **failed**, or a turtle that stops before reporting, pauses the run for you: steps already
  working finish, nothing new starts; **Continue** retries the stopped steps (or allows one more round), **Cancel
  run** stops it. Run changes are applied one at a time per run, so reports arriving together can't clash. A step
  for a turtle that is already running arrives in its conversation; otherwise the turtle is started (or queued).
  You can **pause** a run (its turtles stop; Continue picks the work up). Current.
- **Approval before main (D6):** a run that handed off code always ends waiting for your approval. The code to
  merge is each step's newest code hand-off, unless a later step handed off code too (a tester handing on the same
  commit, or a step that combined branches), one per repository and branch. The run page shows each pull request,
  the commit the turtles tested and whether the PR is still at it, GitHub's merge status and the last steps'
  outcome. **Approve and merge** checks every pull request first, then merges them one by one through the merging
  app, only into the default branch and only at exactly the tested commit (GitHub refuses otherwise); GitHub's own
  branch rules still apply. If GitHub refuses one, those already merged stay merged and the run keeps waiting.
  **Send back** returns it to the step that made the code (you choose when there are several) with your note;
  **Reject** ends the run. An approval step holds only its own branch (others keep working) and works the same way
  without merging; one that ends the run merges as above. Current.
- **Turtles and main:** turtles are told never to push to, merge into or approve for main; `git push` to main and
  `gh pr merge` / `gh pr review --approve` are refused inside the turtle. These are guards. The lock is **Lock
  main** (see Credentials and connections): turtles' tokens come from a different GitHub App than merges, and a
  locked main accepts updates only from the merging app and you. On a repository whose main isn't locked, a turtle
  with write access could still merge through GitHub's API (tested), so lock main wherever a profile can write.
- **Messages:** turtles in the same run message each other with `bt-message`, in any direction and at any time.
  Central command checks that both are in the same active run, delivers the message into the recipient's
  conversation (starting it if it was stopped) and records it; messages to anyone else are refused and recorded.
  A message is acknowledged only once it is in the conversation, and retried a few times if a turtle stops first.
  A run's turtles can send 100 messages before the run pauses for you (so they can't go round in circles
  unnoticed). Current.
- **Idle rule:** workflow turtles stop after 30 minutes without activity like any other; their reservation and
  conversation survive, and the next step or message starts them again. Sooner: a turtle whose part of the run is done
  (no step of its left, and no step still to finish that can send work back to it) stops after 2 quiet minutes, so its
  memory goes to other work. When the run ends, its turtles stop (unless you have a terminal open). Current.
- **Workflow files (drafting with a coding agent):** a workflow and the profiles it uses travel as one
  [workflow file](workflow-format.md). Your own coding agent can draft one (the dashboard writes the request); Box
  Turtle runs no AI for this and has no chat. Import shows a review first; it uses the same checks as the editor, in
  one transaction, refuses fields the format doesn't define, and any new GitHub access needs your approval. Export
  writes a file. Current.
- **Triggers** (#25): a workflow can start on its own when an issue on GitHub gets a label, or when a new issue is
  opened. A trigger watches one repository that the workflow's turtles can already reach (it never adds access).
  The host supervisor polls GitHub once a minute with a short-lived, read-only token for that repository (`issues:
  read`); the token never leaves the host, and unchanged answers are free against GitHub's rate limit. Turning a
  trigger on records where GitHub is now: nothing that already happened starts a run. Each event counts once, also
  across restarts. **Only people start runs:** labels added by apps (`…[bot]`, including Box Turtle's own and
  automations such as GitHub Actions) are ignored, and a new issue counts only when its author is the owner, a member
  or a collaborator of the repository. The issue goes into the run's goal after the trigger's own goal, its text
  marked as written by someone else and capped at 8,000 characters; the steps' instructions still set the job and
  limits, and a turtle asks you if the issue asks for anything else. A label trigger says when the repository has no
  such label (checked when it is saved or turned on, then every 5 minutes until it exists). **Keeping the issue up to
  date** (on by default, per trigger): Box Turtle comments on the issue when the run starts, when it waits for your
  approval or is paused, once per step when a step has waited 3 minutes for your answer (never the question itself),
  and when it ends; at the end it removes the trigger's label (adding it again starts a new
  run), and a run that merged its pull request closes the issue as completed. These use a separate host-side token
  with `issues: write` for that repository only, never given to a turtle. A trigger names any step whose turtle can't
  read the trigger's repository (it would stop each run to ask for access). After **Approve and merge** (ADR 0041),
  the Approved merges app deletes the run's branches whose every commit was merged (the merged branch and the ones
  its steps handed off); a branch with other commits is kept and named. Current.
- **Triggers from connected services** (#81, ADR 0034 §7): an enabled service can declare triggers (for example "an
  actionable message"), each with the permission a subscriber needs and the fields it can be filtered on. A
  workflow can subscribe only when one of its turtles already has that permission; a trigger never grants anything.
  The service writes events into an outbox on this computer; Box Turtle reads it every 15 seconds, keeps its place
  across restarts and counts each event once. An event carries only an opaque reference and its declared filter
  fields, never a message's text, subject or addresses; it goes into the run's goal marked as written by someone
  else. Events are not backed up and not logged. Turning a trigger on starts from now, unless you tick **Replay**
  (events the service still holds count too). The same line, limits and Pause as GitHub's triggers apply. When a run
  reaches the front, Box Turtle asks the service whether the event still counts and checks that a turtle still has
  the permission; if not, the run is skipped. Disabling or removing the service, or taking the permission away,
  turns its triggers off. Current.
- **Automatic runs** (#25): runs started by triggers wait in **one line** for all workflows and go **one at a time**,
  first in, first out. The next one starts only when the previous automatic run has ended: a run waiting for your
  approval, or paused for you, holds the line. Anything you start yourself (a terminal, Assign a task, Run…) goes
  first, also in the launch queue, and nothing running is ever stopped to make room. When a run reaches the front,
  Box Turtle checks the issue again and skips the run if the issue was closed or deleted, or the label was removed.
  While a run for an issue is in line or going, the same issue doesn't queue another. At most 25 wait in line; past
  that the trigger turns itself off and asks you. **Pause automatic runs** holds the line (triggers still queue).
  Problems reading GitHub show on the trigger (**Action required**, retried every 15 minutes; **Retrying**; **Waiting
  for GitHub** at a rate limit; **May have missed events** if more happened than one check reads). Current.
- **Project triggers** (#127, ADR 0043; how to prepare one: [projects.md](projects.md)): a workflow runs a prepared backlog, the issues of one
  repository's milestone or label, one issue at a time in the order GitHub's "blocked by" links set. GitHub stays the
  record: an issue is done when it is closed as completed. Turning one on approves the whole scope (issues already in
  it count), but only issues opened by the owner, a member or a collaborator run, never tracking issues (those with
  sub-issues) or issues opened by apps. One project per repository; it always keeps its issues up to date. **Done so
  far:** configuration (add and edit on a workflow's Triggers tab, turn on and off, checks, backup) and **reading the backlog**: a project
  that is on is read every minute (in full every 15 minutes) and each issue is ready, blocked (with why: waiting for
  #12, closed as not planned, in another repository, can't be read, a cycle), a tracking issue, not eligible, done or
  closed. A failed read keeps the last one. **Starting issues:** a project puts its lowest-numbered ready issue in
  the automatic line, one at a time, after asking GitHub again that it is still ready (and again at the front of the
  line); the line's order, Pause and your own work first apply as for any automatic run. An issue whose run ended
  without a merge (failed, cancelled, rejected, removed from the line) is held and doesn't run again on its own;
  Activity says so, and so does the issue's state ("held", with the run and what to do). **Retry** frees it: it runs
  again when it is ready and the project's turn comes (**Retry** in the project's
  **Issues** list, or `POST /api/triggers/<id>/retry` with `{"issue": <number>}`). A
  merge closes the issue as completed and reads the project again, so what waits for it starts soon after. If the
  merge happened but the issue couldn't be closed, the issue stays held and says to close it on GitHub; what waits for
  it doesn't start on the run's word alone. Holds and retries are worked out from the runs and kept in the database,
  so a restart loses neither. One issue never has two runs, whichever workflows or triggers want it.

## Overview, activity and notifications
- **Overview**: items that need you (in the turtle's own words, or a connection problem), a Get started checklist
  until setup is done, counts, current work, running turtles, quick actions, connections, recent activity and this
  computer's memory and disk. Current.
- **Activity**: a plain-language history of turtles, tasks, profiles (including access you approved), connections
  and the system, with filters. Events about a pull request (waiting for approval, merged, approval refused) link to
  it on GitHub, opened in a new tab. Routine problems are recorded without demanding attention; only what needs you is
  flagged, with a link to where you deal with it; the flag goes once it is dealt with. Kept 30 days on this computer; anything shaped like a password, token or key is removed before it is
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
- **Model servers** (ADR 0033, #44): your own OpenAI-compatible servers (Ollama, vLLM, llama.cpp or a hosted
  service), each with an address, an optional API key and a limit on streams at once. The host keeps them; the key
  never reaches central command or a turtle. A turtle on a server's model talks to `127.0.0.1:11400` inside its VM,
  which is a vsock channel to the host; the host sends only model calls for that turtle's one model to that one
  server, adding the key. So a server on this computer or your network works without opening the turtle's firewall.
  Which model a turtle uses: its own choice, else its profile's, else the default (Settings); a task keeps the model
  it started with until it ends, and a missing server or model stops the turtle with a message instead of switching
  to another model. **Check model** starts a short-lived turtle that runs Pi once against the model, through the
  same proxy and settings, and reports which of four steps worked: reaching it, streaming, a tool call, using the
  tool's result. Current (tested with a stand-in server; live tests with real servers pending).
- **GitHub:** a GitHub App created from the dashboard with GitHub's manifest flow (no webhooks; contents, pull
  requests and issues), installed on only the repositories turtles may use. GitHub returns a one-time code that only
  the host exchanges for the app's private key, which stays on the host. A profile lists repositories and an access
  level (read or write); at launch the turtle gets a 1-hour token limited to exactly those repositories. Current.
- **Merging app:** a second GitHub App, also created from the dashboard, whose key also stays on the host and whose
  tokens never reach a turtle. It merges a pull request only when you press **Approve and merge**, and **Lock main**
  uses it to add a GitHub ruleset to a repository's default branch: no updates, deletion or force-push except by the
  merging app and repository admins (you). On a locked main, turtles can't push, merge or approve their way in, even
  through GitHub's API. GitHub Free can't lock private repositories; there the guard inside each turtle is the only
  protection. Current.
- **Backup app** (optional, [backup.md](backup.md)): a third GitHub App with access to code only, installed on one
  private repository you made for backups. Its key stays on the host and its tokens never leave it. Before every
  backup or restore the host checks that it is installed on exactly one repository, that the repository is private,
  belongs to your account and that the turtle app is not installed on it; turtles are never given a token for it.
  Current.
- **Extensions** (ADR 0034, #70): tools and connected services added without new core code. An extension declares
  its actions and permissions in a manifest; the owner installs it on the host with a command, enables it, and
  grants its permissions to profiles. A connected service runs as its own worker process on the host, with its own
  data and credentials folders; a turtle reaches its granted actions only through a channel where the host checks
  every call and every argument, and the supervisor never runs extension code. Installing, enabling and granting are
  separate steps; none implies another. Every call is logged and shown in Activity (Connections), without its
  arguments or answer. Current: install, grants in profiles and workflow steps (with approval), the checked
  channel and live revocation, tested live in a real turtle; guest tools and Pi tools for granted service actions
  (#80; the first guest tool is `json-check`); the dashboard (#82): a Connections card per connected service with a
  Disabled state, Settings → Tools for guest tools, enable, disable and remove (keep or forget data), and grants with
  their limits in the profile editor. Disabling also skips automatic runs that need it and turns its triggers off; triggers
  from connected services (#81, below); the developer standard (#83): [Extension format](extension-format.md), a
  guest tool and a connected service template, and the contract tests (`scripts/extension-test.py`). Two kinds are
  built: a **guest tool** runs only inside the turtle and reaches only what the turtle already reaches; a **connected
  service** runs on the host as the owner's user (trusted, reviewed code, not a sandbox) and is reached only through
  the checked channel. Planned: an **isolated worker** in its own VM for untrusted code, packages for extensions,
  write actions with per-call approval, and limits on calls and workers.
- Default is no access: a profile gets only the connections and repositories you grant it.

## Isolation
- Each turtle runs in its own Firecracker microVM: its own kernel, hardware virtualization (KVM), fixed memory.
- Turtles reach the internet through NAT. They can't reach the host, its services or the local network. They
  can't reach the supervisor's management requests.
- A turtle can read its own access tokens, and code it runs could misuse them until they expire. Grant only what
  the job needs.
- Extension grants are different: they are checked by the host on every call, so narrowing or revoking them, or
  disabling the extension, refuses a running turtle's next call at once. GitHub tokens still last until the turtle
  stops or they expire.
- Onboarding's self-test checks the network rules on each computer. Release validation (#13) tested from inside
  turtles on the reference machine: the host on every address and port it listens on, the local network, cloud
  metadata addresses and other turtles were unreachable; only the VM's own host channels answered; no refresh token
  or key was in a turtle; GitHub tokens were revoked when the turtle stopped. The design has not had an independent
  security review yet: **don't treat turtles as isolated until it has.**
- Credentials on the host are plain files readable only by your user (`~/.config/box-turtle/credentials`), not in
  a keyring: any program running as you could read them.
- Firecracker runs without its `jailer`, which needs root at launch.

## Storage
- Central command keeps profiles, history and the launch queue on its data disk.
- **Workspace:** each turtle has a durable disk at `/work` (10 GB reserved), kept across stops until the turtle is
  deleted. Home folder and Pi's sessions live there; profile input files are refreshed in `/work/inputs`. In a
  workflow run a turtle works in a fresh workspace for that run instead, deleted 7 days after the run ends. Current.
- **Shared files:** turtles publish and fetch files through the host (`bt-artifact`). Each publish is a new version;
  nothing is overwritten. Turtles in the same workflow run share that run's group; a turtle on its own has a private
  one; only the owner copies between groups. Current.
- The host never mounts or reads a disk a turtle wrote; jobs hand back their results as a shared file.
- Git work stays in each turtle's own clone; turtles exchange it through branches and pull requests.
- **Backups** (optional; on once you set up a backup repository, and you can turn them off): profiles with their files, turtles (names only), workflows and settings, as readable
  JSON in your private backup repository, one commit per backup, daily if something changed or when you ask. Central
  command builds it; the host scans it for secrets and refuses the whole backup on a match, then commits it with the
  backup app. Restore shows what would change, is one all-or-nothing change, starts nothing, and can be undone once.
  Not in a backup: credentials, history, workspaces, shared files. See [backup.md](backup.md). Current.
- Planned: a read-only library of reference files the owner curates.

## Resources
Measured on the minimum spec (8 GB RAM):

| | Memory |
|---|---|
| Central command VM | about 136 MB |
| Host supervisor | about 25 MB |
| Each idle turtle | about 185–190 MB |

Turtles run on demand: a turtle with no terminal activity for 30 minutes is stopped cleanly (its workspace is kept).
A launch starts only if a network slot is free (by default as many as memory allows for 512 MB turtles, 4 to 16) and the memory budget has room: total RAM minus a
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
- Models run on a service: your ChatGPT subscription or a model server you run or rent. Box Turtle doesn't install or run models.
