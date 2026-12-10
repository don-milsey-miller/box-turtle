# Host interface

How the parts of Box Turtle talk to the host. The host supervisor (`host/bt-supervisor.py`) is the only part that
can start virtual machines or read credentials, so this interface is deliberately small.

## Principles
- **No root at run time.** The supervisor runs as your user (systemd user service). Root is used once, by
  `host/setup-host.sh` during onboarding, only for network devices, firewall rules and packages.
- **A fixed list of requests.** Central command can ask for exactly the operations below. Every parameter is checked
  and bounded. There is no way to run a command, read a file or choose a path on the host.
- **No network path to the host.** Central command has no network device; it reaches the supervisor only over
  vsock. Turtles reach the internet but are blocked from this computer and the local network by the firewall.
- **Turtles can't control anything.** A turtle's only channel to the host answers token requests for that turtle.
- **Credentials stay on the host.** Central command never receives credentials. Turtles receive only short-lived
  access tokens.

## Channels
| From | To | Path | Allowed |
|---|---|---|---|
| Browser (this computer) | Central command | `127.0.0.1:8770` → supervisor relay → vsock port 8080 | Dashboard, after the one-time sign-in cookie |
| Central command | Supervisor | vsock CID 2, port 1024 (host socket `mgmt.vsock_1024`, mode 600) | Control API below |
| Turtle | Supervisor | Its own vsock socket, port 1025 | Fresh model access token (refresh token blanked), at most once per 30 s |
| Turtle with GitHub access | Supervisor | Its own vsock socket, port 1026 | Fresh GitHub token for its own repositories, at most once per 30 s |
| Host user | Supervisor | Same control socket: `bt-supervisor.py call '<json>'` | Control API below, for testing and onboarding |

Runtime sockets live in `$XDG_RUNTIME_DIR/box-turtle/` (mode 700).

## Control API (version 1)
One JSON object per line in, one per line out. Every reply has `"ok": true|false`; failures carry `"error"`.

| Request | Parameters and limits | Reply |
|---|---|---|
| `list` | none | Registered turtle images, running VMs, slots (total, free), `api` version, host memory |
| `launch` | `mode`: `job` or `interactive`; `turtle`: a registered image name; `mem_mb`: 128–1024; `rows`/`cols`: 5–300 / 20–500; job `task`: 1–20,000 characters; `files`: up to 50, 10 MB total, names `[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}`; `profile`: id, name (≤ 60), role prompt and `AGENTS.md` (≤ 100,000 characters each), GitHub repositories (installed on the App, ≤ 20) and access (`read`/`write`). One running instance per profile | `id`, `slot` |
| `stop` | `id` | ok |
| `attach` | `id` of a running interactive turtle | Switches the connection to the turtle's terminal (raw bytes both ways) |
| `result` | `id` | When finished: exit code, answer (jobs), console (last 200,000 characters), output files as a tar (≤ 20 MB). Results not fetched within 24 hours are dropped |
| `cred_status` | none | Whether a model sign-in is stored and when its token expires. Never secrets |
| `github_status` | none | GitHub App, account and installed repositories. Never secrets |
| `login_start` | `rows`, `cols` | Starts a sign-in turtle; its new sign-in is imported into the host store when it stops |
| `selftest` | none | Starts a job turtle with a fixed task and fixed network checks; returns each check's result |

Anything else returns `unknown or malformed request`.

## Turtle lifecycle
1. **Launch:** take a free slot (one network device); issue an access token (renewing on the host if fewer than
   45 minutes remain); build the turtle's disks in RAM: a seed disk (token, prompts), a work disk (input files);
   start Firecracker with the read-only image, 2 vCPUs and the requested memory.
2. **Run:** a job runs one task and powers off; an interactive turtle runs Pi on its terminal until stopped or
   `/quit`. The token helper inside renews the access token every 5 minutes over port 1025.
3. **Stop:** `stop` terminates Firecracker (killed after 5 s). When the VM exits, the supervisor collects `/work`
   files (and, for sign-in turtles, the new sign-in), then deletes the turtle's disks and sockets and frees the
   slot.

## Failure handling
| Situation | Behaviour |
|---|---|
| Central command VM exits | Restarted with backoff (2 s, doubling to 60 s) |
| Supervisor stopped normally | Stops all turtles, shuts central command down cleanly (its data disk is unmounted) |
| Supervisor crashes | systemd stops the remaining VMs and restarts the supervisor (up to 5 times in 5 minutes); leftover runtime files are removed at start |
| Second supervisor started | Refuses to start |
| Missing Firecracker, kernel or image | Refuses to start and says to run `./onboard.sh` |
| `/dev/kvm` not usable, port 8770 in use | Refuses to start with the reason |
| No free slot, not signed in, bad request | The request fails with a plain message; nothing is started |

## Known limits
- Firecracker runs without its `jailer` (which needs root at launch), so the Firecracker process itself is not
  confined by SELinux or seccomp beyond Firecracker's built-in filters.
- Turtles currently reach the whole internet (but not this computer or the local network).
- Nothing in a turtle persists after it stops except collected `/work` files. Durable workspaces, shared storage,
  queueing and resource budgets are planned.
- The number of turtles at once is capped by slots, not yet by memory.
