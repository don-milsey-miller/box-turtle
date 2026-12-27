# Host interface

How the parts of Box Turtle talk to the host. The host supervisor (`host/bt-supervisor.py`) is the only part that
can start virtual machines or read credentials, so this interface is deliberately small.

## Principles
- **No root at run time.** The supervisor runs as your user (systemd user service). Root is used once, by
  `host/setup-host.sh` during onboarding, only for network devices, firewall rules and packages.
- **A fixed list of requests.** Central command can ask for exactly the operations below. Every parameter is checked
  and bounded. There is no way to run a command, read a file or choose a path on the host. On a turtle's capability
  channel (port 1032), the list of requests is the actions of the extensions the owner installed and granted: fixed by
  what is installed and granted, not by the supervisor's code. The host checks every call against the turtle's grants
  and every argument against the action's declared format, and it never runs extension code (ADR 0034).
- **No network path to the host.** Central command has no network device; it reaches the supervisor only over
  vsock. Turtles reach the internet but are blocked from this computer and the local network by the firewall.
- **Turtles can't control anything.** A turtle's channels to the host answer only for that turtle: its tokens, its
  task, its shared files, its one model connection, and the actions it was granted.
- **Credentials stay on the host.** Central command never receives credentials. Turtles receive only short-lived
  access tokens, and never the API key of a model connection: the host adds it.

## Channels
| From | To | Path | Allowed |
|---|---|---|---|
| Browser (this computer) | Central command | `127.0.0.1:8770` → supervisor relay → vsock port 8080 | Dashboard, after the one-time sign-in cookie |
| Central command | Supervisor | vsock CID 2, port 1024 (host socket `mgmt.vsock_1024`, mode 600) | Control API below |
| Turtle on ChatGPT | Supervisor | Its own vsock socket, port 1025 | Fresh model access token (refresh token blanked), at most once per 30 s |
| Turtle on an OpenAI-compatible connection | Supervisor | Its own vsock socket, port 1031 (the guest bridges `127.0.0.1:11400` to it) | Its model connection, through the host's proxy (ADR 0033): `POST /v1/chat/completions` for its one model, and `GET /v1/models`; nothing else. The host forwards to that connection's API base only, adds the API key, drops the guest's auth headers, never follows redirects, and limits streams at once per connection (others wait, up to 10 minutes, then 503; while one waits, `list` shows the turtle with `model_wait: true`). Request bodies need a length, up to 16 MB. One journal line per request: connection, model, status, time and token counts, never headers or bodies. Such a turtle gets no ChatGPT token (port 1025 isn't opened) |
| Turtle with GitHub access | Supervisor | Its own vsock socket, port 1026 | Fresh GitHub token for its own repositories, at most once per 30 s |
| Turtle with GitLab projects | Supervisor | Its own vsock socket, port 1033 (the guest bridges `127.0.0.1:11433` to it, with `bt_gitlab=1`) | GitLab through the host proxy (`bt-gitlab.py`), one request per connection. The guest's own auth headers and cookies are dropped; the host adds the project's turtle token (HTTP Basic for git, `PRIVATE-TOKEN` for the API). Allowed, for the turtle's projects only (by path or numeric id): git fetch, and git push with write access; `GET /api/v4/user`, `/version`; `GET` the project, its issues, an issue and its notes, merge requests, one merge request and its notes, branches; with write access also `POST` issue and merge request notes, `POST` a merge request (`target_project_id` only the project's own id, as glab sends it; no automatic merging) and `PUT` a merge request's title, description and labels. Everything else is refused with 403, including approve, unapprove and merge, glab's telemetry and metadata, and GraphQL. Bodies are streamed; GitLab's address in API answers is replaced with the proxy's; redirects are never followed; the grant is checked on every request, and stopping the turtle or narrowing its grant closes its open requests. Opened only for a turtle launched with `profile.gitlab` |
| Turtle with an assigned task | Supervisor | Its own vsock socket, port 1028 | Reports on its task (`bt-task done/blocked/failed "message"`; in a workflow run also `rework` and a typed hand-off), up to 4,000 characters, at most one report per 2 seconds. The turtle's model-watch extension also reports `model_failed` (with `kind`: `service`, `signin`, `limit`, `model_missing` (the server has no such model; not retried) or `other`, and `retries` 0–10) when the model service failed and Pi stopped retrying, and `resumed` when Pi works again; and `settled` each time Pi stops normally (#65: central command reminds a model that didn't report). `settled` never counts toward the 2-second limit. No hand-off. Like `blocked`, these only change that turtle's own task |
| Turtle with an assigned task | Supervisor | Its own vsock socket, port 1030 | `inbox` (messages for it, each handed out once per VM); `ack` (they reached the conversation). In a workflow run also `send` a message to another turtle of its run (by name; anyone else is refused at once), up to 8,000 characters, at most one per 3 s and 30 per 10 minutes; outside a run `send` is refused |
| Turtle | Supervisor | Its own vsock socket, port 1027 | Shared files of its own group only: publish, list, fetch (`bt-artifact`), at most one request per second |
| Turtle granted a connected service's actions | Supervisor | Its own vsock socket, port 1032, opened only when the turtle was launched with at least one granted action | Calls to its granted actions (see "Capability channel" below). A turtle launched with no grants has no listener |
| Supervisor | Extension worker | `$XDG_RUNTIME_DIR/box-turtle/ext/<id>.sock` | One granted, checked call at a time, with the grant and the turtle; never credentials. The worker's answer is checked against the action's declared output |
| Sign-in turtle | Supervisor | Its own vsock socket, port 1029 | Hands back the new sign-in once, when Pi exits. Sign-in turtles get no other port |
| Host user | Supervisor | Same control socket: `bt-supervisor.py call '<json>'` | Control API below, for testing and onboarding |
| Host user | Extension files | `bt-supervisor.py ext …`, on the host's files directly, not through any socket | Install, update, list, enable, disable and remove extensions (see "Extensions" below). Central command can't install anything |

Runtime sockets live in `$XDG_RUNTIME_DIR/box-turtle/` (mode 700).

## Dashboard pages without the session cookie
GitHub returns the browser to `/connections/github/callback` (after the app is created) and
`/connections/github/installed` (after it is installed). The session cookie is `SameSite=Strict`, so the browser
doesn't send it on that redirect, and these two pages work without it. The callback acts only with a single-use
`state` the host issued; central command passes the one-time code on but has no network to use it itself. Neither
page shows anything secret. Every other page and API needs the cookie.

## Control API (version 3)
One JSON object per line in, one per line out. Every reply has `"ok": true|false`; failures carry `"error"`.

Repositories are named by identity: a bare `owner/name` is GitHub; `gitlab:group/sub/project` is GitLab (ADR 0045).
A `github_*` request naming a GitLab project is refused (`That is a GitLab project: GitHub requests can't use it.`)
before any provider code runs. A `launch` carries GitHub repositories in `profile.github` and GitLab projects in
`profile.gitlab` (`{"repos": ["gitlab:…"], "access": "read"|"write"}`, 1 to 20): the host checks GitLab is connected
and each project has its tokens, seeds `gitlab-repos` (paths to clone) and the git settings (GitLab's address goes
through the proxy; commits on each project are made as its turtle token bot), and opens port 1033. No token goes into
the VM. A hand-off naming a GitLab project needs it to be one of the turtle's GitLab projects, read or write (a read-only
reviewer hands on the commit it was given, as on GitHub); its commit is checked on GitLab with the project's turtle token (the commit exists, the branch contains it).

GitLab connection requests (ADR 0045, #155). No reply ever holds a token:

| Request | Parameters | Reply |
|---|---|---|
| `gitlab_status` | none | `state` (`not_connected`, `unfinished`, `connected`, `attention`), `url`, `ca_set`, `ip`, `version`, `setup_user`, `setup_is_admin`, `setup_expires`, `token_prefix`, `problem`, and `projects` (each with its made tokens' role, expiry and when made or rotated, and any `error`). The made tokens are checked with GitLab at most every 5 minutes when this is asked, and every hour: one GitLab refuses (revoked or expired) sets the project's `error` and `problem`, and the state is `attention`; Box Turtle never makes a token by itself, `gitlab_sync` (**Make tokens again**) makes it again (#168) |
| `gitlab_connect` | `url` (`https://`, a host and an optional folder), `ca` (PEM certificates; absent keeps the stored one for the same address, `""` removes it), `ip` (optional), `setup_token` (absent keeps the stored one for the same address) | The status. Checks first: certificate (never skipped), GitLab ≥ 19.7, a person's token (not a bot) with `api`, expiring no sooner than in 2 days. A different `url` first revokes what Box Turtle made at the old address and then forgets every token (`address_changed: true`, `not_revoked`: what couldn't be revoked); running turtles lose their GitLab grant |
| `gitlab_sync` | `repos`: the `gitlab:` projects approved profiles use | Makes a turtle (Developer) and a merger (Maintainer) project access token, dated 30 days ahead and read back, for each project without them; revokes them for projects not listed. `projects`: each project's error or `null` |
| `gitlab_disconnect` | none | Revokes every made token (`not_revoked`: what couldn't be), then forgets the store |

The host rotates every token with 7 days or fewer left, soon after it starts and then twice a day; a failed rotation
keeps the old token and sets `problem`.

The approval gate on GitLab (#157). Each uses the project's merger token, never the setup token; a `github:` name is
refused (`not a GitLab project`):

| Request | Parameters | Reply |
|---|---|---|
| `gitlab_mr` | `repo`, `branch` | The newest merge request from that branch (open first), shaped like `github_pr`'s reply (`number` is the iid) plus `merge_status` (GitLab's `detailed_merge_status`), `pipeline` (`status`, `sha`, `url`), `merged_by`, `merged_by_box_turtle`, `lock` (as below, remembered 2 minutes) and `provider: "gitlab"`; null if none. Read only |
| `gitlab_merge` | `repo`, `number`, `commit` (40 hex) | Only after the owner approved: merges an open merge request into the default branch from another branch of the same project, only if its head is exactly `commit` (also passed as `sha`, so GitLab refuses a moved head), GitLab says `mergeable` (waits up to 10 s while it is still checking), and main reads back as locked right then (`kind` `not_locked` or `unverified` otherwise). Squash when the project's squash option allows it. Shares `github_merge`'s one per 10 s; logged |
| `gitlab_protection` | `repos`: 1 to 20 `gitlab:` projects | For each: `branch`, `locked` (`true`, `false`, or `null` when it can't be checked), `why`, `protected`. Read fresh |
| `gitlab_lock` | `repo` | Only when the owner pressed **Lock main**: adds a temporary `<branch>*` rule (push No one, merge Maintainers) if no rule has that name, deletes and recreates the default branch's rule with push No one, merge Maintainers, force push off, removes the temporary rule, then reads the lock back (refused unless it holds). A covering rule Box Turtle didn't make that is too permissive is never changed: the error names it. At most one per 5 s; logged |
| `gitlab_branches_cleanup` | `repo`, `merged` (40-character commit), `branches`: up to 20 names | After an approved merge: deletes each branch with no commit beyond `merged`, never the default branch or a protected one. Returns `deleted`, `kept` (each with why) and `gone` |

*Locked* means: at least one protected-branch rule covers the default branch, and every covering rule (exact names
and `*` wildcards; the most permissive wins on GitLab) lets no one push, lets only Maintainers (or admins) merge,
names no user, group or deploy key, and allows no force push; the merger token's bot is a Maintainer or above and the
turtle token's bot below Maintainer (`members/all`, inherited roles included).

| Request | Parameters and limits | Reply |
|---|---|---|
| `list` | none | Registered turtle images, running VMs (with state, idle time, task, terminal size and how many terminals are attached), slots (total, free), `api` version, host memory, capacity (memory budget, committed, disk free, why the next launch would be refused, how many turtles memory allows, today's peaks and refusals), effective limits and their safe bounds, Pi's OpenAI model ids in the turtle image and the tools a profile may choose |
| `launch` | `mode`: `job` or `interactive`; `turtle`: a registered image name; `instance`: an instance id (interactive only); `mem_mb`: 128 up to the memory limit (default 2048); `rows`/`cols`: 5–300 / 20–500; job `task`: 1–20,000 characters; `files`: up to 50, 10 MB total, names `[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}`; `profile`: id, name (≤ 60), role prompt and `AGENTS.md` (≤ 100,000 characters each), GitHub repositories (installed on the App, ≤ 20) and access (`read`/`write`), and `settings`: `connection` (`openai`, the default: the ChatGPT sign-in; or a connection id `c-` + 8 hex), `model` (for `openai` `[A-Za-z0-9._-]{1,80}` or empty for automatic; for a connection required, `[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}`), `model_meta` (connection only: `contextWindow`, `maxTokens`, `reasoning`, and `compat` limited to Pi's `openai-completions` compatibility settings), `thinking` (off…max), `tools` (any of read, bash, edit, write, grep, find, ls), written as Pi's `settings.json`; for a connection also Pi's `models.json` with one provider (`bt-<id>`, through the proxy, a placeholder key) and only that model. A connection that no longer exists is refused. `assignment` (with an instance): `id` (`t-` + 12 hex: the Pi session), `task` (the task it reports on; default `id`; may be null), `title` (≤ 200), `message` (≤ 20,000), `resume`; for workflow runs also `peers` (names it may message, ≤ 12) and `first` (the first message central command composed, or null to start idle in the session). `profile.capabilities`: the turtle's effective grants (profile narrowed by its workflow step), up to 200 of `{extension, permission, params}`; grants for an extension that isn't installed and enabled, or a permission it doesn't declare, are skipped and named in the reply's `capabilities_skipped`; params that don't match the permission's declared params refuse the launch. `profile.capability_run`: `{id, step}` of the workflow run, passed to workers with each call. The guest starts Pi with `--session-id <id>` and the first message. Each VM with GitHub access gets its own token, revoked when the VM stops. One running VM per instance or profile. Refusals carry a `reason`: `no_slot`, `memory`, `disk` (central command queues the first two) or `instance_busy` (with `running_id`). A turtle with an `instance` is refused with `disk` when its workspace's room to grow back to its full size would leave under 5 GB free (as `instance_create`) | `id`, `slot` |
| `stop` | `id` | Clean stop (see lifecycle) |
| `attach` | `id` of a running interactive turtle | Replies `{"ok": true, "rows", "cols"}` (the terminal size the VM was started with; it can't change while it runs), then switches the connection to the turtle's terminal (raw bytes both ways) |
| `result` | `id` | When finished: exit code, answer (jobs), console (last 200,000 characters), output files as a tar (≤ 20 MB). Results not fetched within 24 hours are dropped |
| `cred_status` | none | Whether a model sign-in is stored, when its token expires, and `needs_attention` (the last renewal was rejected). Never secrets |
| `conn_list` | none | The OpenAI-compatible model connections (ADR 0033): id, name, base URL, API base, `key_set`, streams allowed, whether it is a local address, streams in use and waiting, running turtles using it. Never keys |
| `conn_put` | `id` (none: add), `name` (1–60, unique, not ChatGPT's), `base_url` (`http`/`https`, no user, query or fragment), `max_streams` (0 = no limit … 16; default 1 for local addresses, else 0), `key` (absent: keep; empty: remove; else printable, ≤ 4,096) | The connection, without its key. Changing the base URL needs the key again. Stored in `~/.config/box-turtle/credentials/inference.json` (mode 600); the backup secret scan knows the keys |
| `conn_delete` | `id` | Forgets the connection; turtles using it get 503 from then on |
| `conn_discover` | `id` | `GET <API base>/models` from the host (the base URL when it ends in a version such as `/v1`, else base URL + `/v1`), with the key, no redirects, 15 s, ≤ 2 MB: model ids, and the context length when the server reports one (vLLM's `max_model_len`). Failures carry `kind`: `unreachable`, `auth`, `not_found` or `bad_response` |
| `conn_probe` | `settings` (`connection`: a model server's id, `model`, `model_meta`, as for a launch) | Check model (ADR 0033): starts a short-lived turtle (512 MB, one slot, mode `probe`) with that model's Pi settings and `models.json`, through the same proxy, with only Pi's `read` tool and a random token in a file; Pi runs once (3-minute limit) and the guest prints one summary line of Pi's events (never the prompt). Answers `result`: `ok`, `failed` (the first failed step), `seconds` and `steps` (`reach`, `stream`, `tool_call`, `round_trip`, each with `pass` true/false/null and a reason in words). No free slot: `reason: no_slot`. Takes up to about 4 minutes |
| `cred_disconnect` | none | Forgets the sign-in on the host (store and backup). Running turtles keep their current access token until it expires |
| `github_status` | none | `state`: `not_connected`, `not_installed` (app created, not installed) or `connected` with app, account, selection and repositories, plus `merger` with the same fields for the merging app (`attention` with an error if it can't be used). Errors mean needs attention. Never secrets |
| `github_manifest` | `app`: `turtle` (default), `merger` or `backup` | A GitHub App manifest and the github.com address to post it to, with a single-use `state` (1 hour; at most 10 open) that remembers which app it creates |
| `github_convert` | `code`, `state` | Only with a `state` this host issued, once: exchanges GitHub's one-time code for the app's key, stored on the host. Returns the app name and its install address |
| `github_protection` | `repos` (as for profiles) | For each: default branch, `protected` (classic protection or a ruleset requiring pull requests or restricting updates), `private`, `protectable` (false when GitHub's plan can't protect it), `locked` (an active ruleset restricting updates of the default branch that the merging app may bypass and the turtle app may not; null when the merging app isn't set up or installed there) |
| `github_lock` | `repo` | Only when the owner pressed Lock main: with the merging app, creates or repairs the ruleset "Box Turtle: only approved merges update main" on the default branch (restrict updates, deletion, force-push; bypass: the merging app and repository admins). At most one per 5 s; logged |
| `github_disconnect` | `app`: `turtle` (default), `merger` or `backup` | Forgets that app's key and settings on the host. The app stays on GitHub; locked branches stay locked; backups stay in their repository |
| `backup_status` | `provider`: `github` (default) or `gitlab` | GitHub: the backup app's `state`: `not_connected`, `not_installed`, `attention` (with the failed check) or `ready` with the checked `repo`. GitLab: `not_connected`, `not_set`, `attention` or `ready` with the checked `repo` (`gitlab:…`), `repo_url` and the backup token's role and expiry. Never secrets |
| `backup_push` | `files`: path → base64 (only `box-turtle-backup.json`, `README.md`, `turtles.json`, `settings.json`, `models.json`, `profiles/<id>.json`, `workflows/<id>.json`; ≤ 2,000 files, ≤ 20 MB), `message`, `provider` | Checks the destination (backup app on exactly one repository, private, the turtle app's account, turtle app not installed there), scans every file (and profile files inside) for secrets and refuses the whole backup on a match (naming file and kind, never the value), then commits exactly these files on the default branch, never forced: on GitHub with the Git Data API, on GitLab as one commit of create, update and delete actions with the backup token, every file read back and checked. An unchanged backup makes no commit. Checks on GitLab: the backup token works and is Maintainer, the project is private, no turtle or merger token exists for it. At most one per 30 s (sooner answers `wait: true`, which is not a failure); logged |
| `backup_gitlab_set` | `repo`: `gitlab:group/project` | Chooses the GitLab backup project (#159): checks it is private and that no profile gives turtles access to it, then makes the backup token there (Maintainer, `api`) from the setup token, revoking the one for a project chosen before. Answers the project, never a token |
| `backup_gitlab_clear` | none | Revokes the GitLab backup token and forgets the project; its backups stay in GitLab |
| `backup_versions` | `provider` | The last 50 commits on the backup repository's default branch (same checks) |
| `backup_fetch` | `commit` (40 hex), `provider` | That version's backup files (base64), each checked against Git's checksum (same checks and limits) |
| `login_start` | `rows`, `cols` | Starts a sign-in turtle; its new sign-in is imported into the host store when it stops |
| `task_events` | none | Task reports received since the last call (task, session, VM, instance, state, message, hand-off, time); central command polls it. A hand-off is checked before it is accepted: code only in the turtle's own repositories, a branch that contains the full 40-character commit (asked of GitHub); shared files only from the turtle's own group, pinned to a version |
| `github_pr` | `repo` (installed, owner's account), `branch` | The newest pull request from that branch (open first): number, address, title, state, head commit, base and default branch, GitHub's merge state; null if none. Read only |
| `github_merge` | `repo`, `number`, `commit` (40 hex) | Only after the owner approved in the dashboard, with the merging app (refused if it isn't set up or installed there): merges an open pull request into the default branch, from another branch, only if its head is exactly `commit` (passed to GitHub, which refuses if it moved); squash if the repository allows it. At most one per 10 s; logged |
| `github_poll` | `repo` (owner's account, the turtle app installed there; never the backup repository), `what`: `labels` (label-added events) or `issues` (issues by creation), `etag`, `since_id`, `since_time` (the cursor; none: only where GitHub is now) | Workflow triggers (ADR 0030). With a read-only `issues` token for that one repository, kept on the host: `status` `ok` with `items` newer than the cursor (plus up to 5 minutes older; central command skips those it has seen), `top`, `top_time`, `etag` and `complete` (false after 10 pages of 100 without reaching the cursor); `unchanged` (GitHub answered 304); `auth`; `rate` with `reset_at`; or `error`. Items carry the issue (number, title, body ≤ 8,000 characters, address, state, labels, author, author type and association, whether it is a pull request) and, for labels, the label and who added it (login and type). Never tokens |
| `github_issue` | `repo` (as above), `number`, optional `blockers` (true) | One issue as it is now (the check before an automatic run starts): `status` `ok` with the issue (also its milestone number, state reason, sub-issue and blocker counts; with `blockers`, its `blocked_by` list as in `github_project_read`, or `blocked_by_error`), `gone`, `auth`, `rate` (also when reading its blockers) or `error` |
| `github_label` | `repo`, `label` | Whether the label exists in the repository (checked when a label trigger is saved or turned on): `status` `ok` with `exists`, `auth`, `rate` or `error` |
| `github_project_check` | `repo`, and `milestone` (its number) or `label` | Before a project trigger is turned on (ADR 0043): `status` `ok` with `milestone` (`exists`, `title`, `state`) or `label_exists`, and `can_update_issues` (a write token for the issue updates could be minted; it is never used here) with `update_error`; or `auth`, `rate`, `error`. Read only |
| `github_project_read` | `repo`, `milestone` or `label`, optional `etags` (the last read's, one per page) and `full` | A project trigger's issues (ADR 0043, #129), read only: `status` `ok` with `issues` (number, title, address, state and reason, author, author type and association, whether it is a pull request, sub-issue count, blocker count, and for open issues with blockers `blocked_by`: each blocker's repository, number, state and reason, or `blocked_by_error`), `etags` and `complete` (false past 10 pages of 100); `unchanged` (every page answered 304; no blockers read); `auth`; `rate` with `reset_at` (also when reading a blocker list); or `error`. Never issue bodies, never tokens |
| `github_issue_update` | `repo`, `number`, optional `comment`, `remove_label`, `close` (boolean) | Notes on the issue that started an automatic run, when its trigger keeps the issue up to date: add a comment, remove the trigger's label, close it as completed. Uses the turtle access app with issue write access, on the host only (never given to a turtle). `done` lists what worked; `error` says what didn't |
| `gitlab_poll` | `repo` (`gitlab:` project), `what` (`issues` or `labels`), `etag`, `since_id`, `since_time`; for `labels`, `labels` (1 to 20 label names) | GitLab triggers (#158), with the project's turtle token on the host. The same answer as `github_poll`. `issues`: new issues by creation (tasks left out), key = the issue's number, `If-None-Match` on the first page. `labels`: GitLab has no project-wide list of label events, so the issues that have one of the labels and changed since the cursor (minus 5 minutes) are read, then each one's label events; each add of one of the labels is an item, key = the event id (global, increasing), with who added it. Authors and those who added a label carry `author_type`/`actor_type` (`Bot` when GitLab says so, else `User`) and `author_association`/`actor_association` (`MEMBER` at Developer or above, inherited memberships included; else `NONE`), and `author_role`/`actor_role` naming a membership below Developer (`Guest`, `Planner`, `Reporter`; else null, #168) |
| `gitlab_issue` | `repo`, `number`, optional `blockers` | As `github_issue`. `state` `open` or `closed`; `state_reason` `completed` for a closed issue (GitLab CE records no reason) unless it was `moved` or marked a `duplicate`. With `blockers`: `sub_issues` (child work items, read with GraphQL) and `blocked_by` from the description's `Blocked by:` lines (`#12` or `group/project#12`; a number that doesn't exist has `state` `missing`), or `blocked_by_error` when a line can't be read. A task is answered with `is_pr` true, so it never runs. `sub_issues` counts only children that aren't Tasks; `tasks` lists the issue's Task children (up to 50: `number`, `title`, `state` `open` or `closed`) |
| `gitlab_label` | `repo`, `label` | As `github_label`: whether the label exists for the project (its group's labels included) |
| `github_milestone_find`, `gitlab_milestone_find` | `repo`, `title` | A milestone by its title, case ignored (#175; GitHub: the first 100 open and closed; GitLab: project milestones): `status` `ok` with `milestone` (`exists`, `number`, `title`, `state`), or `auth`, `rate`, `error`. Read only |
| `gitlab_project_check` | `repo`, `milestone` (a project milestone's number, as in …/-/milestones/3) or `label` | As `github_project_check`. `can_update_issues` is whether the project's turtle token is Developer or above |
| `gitlab_project_read` | `repo`, `milestone` or `label`, optional `etags`, `full` | As `github_project_read`, with the facts of `gitlab_issue` for each issue (tasks left out). Child items that can't be read fail the read |
| `gitlab_issue_update` | `repo`, `number`, optional `comment`, `remove_label`, `close`, `close_tasks` (up to 50 task numbers) | As `github_issue_update`, with the project's turtle token: a note, the label removed, the issue closed (closing a closed one is fine). With `close`, each task in `close_tasks` that is still an open Task child of the issue is closed too; `tasks_closed` lists them |
| `github_branches_cleanup` | `repo`, `merged` (40-character commit), `branches`: up to 20 names | After an approved merge (ADR 0041): deletes each branch whose every commit is in `merged` (GitHub's compare says identical or behind), never the default branch. Uses the Approved merges app. Returns `deleted`, `kept` (each with why) and `gone` (already deleted) |
| `message_events` | none | Messages sent, refused and acknowledged by workflow turtles since the last call; central command polls it, checks membership again and delivers |
| `inbox_put` | `vm`, `items`: 1–50 of `{id: "m-" + 12 hex, text}` | Hands a running turtle with a task messages (from other turtles or its next step in a workflow run; "try again" when you choose Continue after a model failure); at most 200 waiting |
| `notify` | `title` (≤ 80), `body` (≤ 300), `sound` | Shows a GNOME notification (and plays its sound) on the owner's desktop. Plain text; control characters removed; at most one per 5 s and 30 per hour |
| `diagnostics` | none | The supervisor's recent log lines (it never logs secrets) and versions, for the diagnostics export |
| `versions` | none | Firecracker, guest kernel, Pi and control API versions |
| `reset_limits` | none | Removes manual limits: back to automatic |
| `selftest` | none | Starts a job turtle with a fixed task and fixed network checks; returns each check's result |
| `instance_create` | `size_gb`: 1–50 (default 10); `group`: `[a-z0-9-]{1,40}`, not starting with `job-` | The new instance. Refused with `reason: disk` if it would leave under 5 GB free, counting what running workspaces may still write (up to their size), what stopped ones hold and the shared file quota; the error says what holds the disk |
| `instance_delete` | `id` (`i-` + 8 hex) | Deletes the workspace. Refused while it runs |
| `instance_list` | none | Instances with size, space used, group, running |
| `artifact_list` | `group` | Files and versions in a group |
| `artifact_fetch` | `group`, `name`, `version` (0 = latest) | Metadata and the bytes (base64), up to 20 MB |
| `artifact_copy` | `group`, `name`, `version`, `to_group` | New version in `to_group` (the owner's way to move files between groups) |
| `artifact_delete` | `group`, optional `name` and `version` | Deletes one version, or the whole group |
| `cap_events` | none | Capability calls since the last call (VM, instance, action, extension, outcome, answer size, time taken, run); central command polls it and records each in Activity. Never arguments or answers |
| `cap_grants` | `id` (a running turtle), `grants` (as `profile.capabilities`; `[]` clears them) | Narrows or clears the turtle's grants at once: its next call is checked against the new table. Anything wider (a new action, a dropped or widened param) is refused and nothing changes; to add access, the turtle is relaunched. After a full revocation port 1032 stays open and answers `not_granted`. Replies `capabilities`: the action ids it still has |
| `ext_list` | none | Installed extensions: id, release, kind, title, description, enabled, permissions (with their params), actions (id, title, effect, approval, permission), triggers, config names, the worker's health (`running`, `starting`, `stopped` or `failed`; services only) and the running turtles that have it (`{vm, instance}`: granted one of its actions, or given its guest tool). Never the worker's command or files |
| `ext_set` | `id`, `enabled` (true/false) | Enable or disable. Disabling refuses every later call from running turtles at once and stops the worker; enabling starts it |
| `ext_events` | `id` (a connected service), `after` (optional: the cursor), `ack` (optional) | Trigger events from the service's outbox (#81; below). `ack` first deletes the events up to that id (what central command has stored). Without `after`: only `top`, the newest id (a trigger's baseline). With it: up to 100 events after it, oldest first, as `{event_id, source, type, version, occurred_at, ref, meta}`, with `top`, `last` (the last id read, the next cursor), `more`, `missed` (the service dropped events after `after` before they were read) and `rejected` (how many rows didn't match the manifest, by reason). A disabled service answers `status: disabled` |
| `ext_recheck` | `id`, `type`, `version`, `ref` | Asks the service's worker whether a queued run's event still counts (before the run starts). Answers `current` (true/false), or `status: unavailable` (worker not running), `disabled` or `error` |
| `ext_remove` | `id`, `forget` (optional, true/false) | Disables it, then removes its snapshot and its worker's unit. Its data and credentials folders are kept, unless `forget` is true: then both are deleted (the data folder only if it carries the extension's mark). Answers `forgot` |
| `set_limits` | `limits`: any of `reserve_mb`, `vm_mem_max_mb`, `artifact_max_mb`, `artifact_group_mb`, `artifact_total_mb` | Effective limits. Every value is clamped to safe bounds (for example the host reserve never drops below 1 GB or 15% of RAM); stored on the host |

Anything else returns `unknown or malformed request`.

## Capability channel (port 1032)
Connected services' actions (ADR 0034). One request per connection, one JSON line each way:
- Request: `{"call": "<12 hex>", "action": "<extension>.<name>", "args": {…}}`.
- Answer: `{"ok": true, "result": {…}}` or `{"ok": false, "error": "<code>", "message": "<plain text>"}`, with
  `error` one of `not_granted`, `disabled`, `invalid_args`, `approval_denied`, `unavailable` (the worker isn't
  running) or `failed`.
- The host checks, in order, and refuses at the first failure: the turtle hasn't ended; the action is in its live
  grant table; the extension is still installed and enabled; `args` match the action's input exactly. Nothing is
  converted: `"5"` is not an integer and `true` is not 1, whatever the guest's own tool did first.
- A call made any way from inside the turtle (Pi's tool or `bash` + `socat`) meets the same checks.
- The supervisor then relays to the worker `{"call", "action", "args", "grant": {permission, params}, "turtle":
  {id, name}, "run": {id, step} | null}` and expects `{"ok": true, "result"}` or `{"ok": false, "error", "message"}`.
  A result that doesn't match the action's declared output is `failed` and its content is not passed on; an
  unknown error code becomes `failed`, and a message that isn't plain text of at most 2,000 characters is replaced.
- One journal line per call: turtle, action, outcome, answer size, time and run. Never arguments or answers.
- Not built yet (ADR 0034 §11): size, rate and time limits, and worker memory, CPU and hardening.

## Trigger events from a connected service (#81)
A service whose manifest declares `triggers` can start workflows (ADR 0034 §7). It never pushes anything: it writes
events into a **durable outbox** in its own data folder, and central command reads them through `ext_events`.
- The outbox is the SQLite file `$BT_EXT_DATA/outbox.sqlite`:
  `events(id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, version INTEGER, occurred_at INTEGER, ref TEXT, meta TEXT)`,
  ids only going up, and `outbox_state(k TEXT PRIMARY KEY, v INTEGER)`. The worker writes events whether or not a
  trigger is on. If it must drop events before they were read (to keep the outbox small), it sets `dropped_through`
  in `outbox_state` to the highest id it dropped; a read past it says `missed`.
- `type` and `version` name one of the manifest's triggers; `occurred_at` is milliseconds since 1970; `ref` (at most
  200 characters, plain text) is an id only the worker understands, such as a message id; `meta` is a JSON object.
- The supervisor checks every row against the manifest before anything leaves the host. A row with an undeclared
  type or a bad `ref` is skipped and counted. `meta` keeps **only the trigger's declared filter fields**, each with a
  valid value; everything else in it is dropped. Events must never hold bodies, attachments, subjects, addresses or
  credentials. Nothing about an event is logged but how many were skipped and why.
- Central command keeps the cursor and acknowledges what it has stored on its next read; the supervisor then deletes
  those rows. A restart on either side resumes from the cursor.
- When a run an event queued reaches the front of the line, the supervisor sends the worker
  `{"call": "<12 hex>", "recheck": {"type", "version", "ref"}}` on its socket and expects
  `{"ok": true, "result": {"current": true|false}}`. Not current, or the service turned off, skips the run.

## Extensions (host)
An extension is a folder with a `manifest.json` (`box-turtle-extension`, contract version 1; ADR 0034 §2) and the
files it lists with their sha256. It is installed on the host by the owner:
- `python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext install FOLDER [--approve]` checks the manifest
  and every file (a file not listed, a link, or a hash that doesn't match is refused) and copies a read-only
  snapshot to `~/.local/share/box-turtle/extensions/<id>/<release>/`. A new extension starts **disabled**; installing
  grants nothing.
- Installing never runs an extension's code or a package's install script on the host. Extensions that need
  packages (a guest tool's npm dependencies, a worker's Python packages) are refused for now: an extension uses
  only its runtime's standard library and, for a guest tool, the `pi` object Pi passes in.
- A new release is an update. One that adds a permission, an action or a trigger, or makes an action write, needs
  `--approve`; the command lists what it widens. Existing grants never cover a new permission. Running turtles keep
  the release they started with.
- `ext list`, `ext enable ID`, `ext disable ID`, `ext remove ID`. These change `extensions/state.json`, which the
  supervisor reads on every call, so a disable from the command line refuses running turtles' next call at once.
- A connected service's worker runs as its own `systemd --user` service, `bt-ext-<id>.service`, which the
  supervisor writes from the manifest's `worker.command` and starts on enable (and at its own start), stops on
  disable, restarts on update and deletes on remove. The worker gets `BT_EXT_SOCKET` (the socket it must create),
  `BT_EXT_DATA` (`~/.local/share/box-turtle/<id>/`) and `BT_EXT_CREDENTIALS`
  (`~/.config/box-turtle/credentials/<id>/`). It is trusted, reviewed code running as your user, within limits
  (#182): 512 MB of memory and no swap, one CPU, 64 tasks; it can write only its data, credentials and socket
  folders (`ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp`, `NoNewPrivileges`). This limits what a
  faulty worker can do; it isn't isolation. The host waits 60 seconds for an answer, then fails the call.
  Logs: `journalctl --user-unit bt-ext-<id>`.
- First-party extensions in `box-turtle/extensions/` (today: `json-check`) are installed by `./onboard.sh`,
  disabled. An update that would widen access is reported and not applied.

## Tools in a turtle (#80)
At launch, from the turtle's effective capabilities (profile, narrowed by its workflow step):
- Each granted **guest tool**'s `guest/` folder is copied from its installed snapshot onto the seed disk, at
  `extensions/<id>/`. The guest copies it to `/agent/extensions/<id>/`, where Pi loads it. A turtle that wasn't
  granted a guest tool never gets its bundle.
- `/agent/extensions/grants.json` lists the turtle's actions: `{"version": 1, "actions": [{"id", "tool", "title",
  "via": "guest" | "host", …}]}`. A connected service's action (`via: "host"`) also carries `service`, `effect`,
  `description` and its `input` schema, with `$ref`s inlined. It never carries the grant's params. A bundle registers
  tools only for its own actions listed there.
- Box Turtle's adapter (`box-turtle-capabilities.ts`, in the turtle image) registers one Pi tool per `via: "host"`
  action. The tool calls port 1032 with `socat`, and its answer is cut at 50 KB. The file only decides which tools
  the model sees: the host's live grant table decides what a call may do.
- Tool names: `<extension>.<name>` becomes `<extension>_<name>`. A profile that picks Pi's built-in tools
  (`settings.tools`) gets these names added to `defaultTools`.
- `list` shows each running turtle's `tools`.

## Turtle lifecycle
**Instances** are a profile's durable turtles: each has a workspace disk (default 10 GB) mounted at `/work`, kept
across stops and restarts until the instance is deleted. **Jobs** run one task on a scratch disk that is deleted
afterwards.

1. **Admission:** a launch starts only if a slot is free, the memory budget has room, and at least 2 GB of disk is
   free. Memory budget = total RAM − host reserve (1.5 GB or 25% of RAM, whichever is larger) − central command −
   supervisor; each turtle counts its configured memory plus 64 MB. Free memory must also stay above 1 GB.
   Otherwise the launch is refused at once with a reason, and central command queues it and retries in order.
2. **Launch:** issue an access token (renewing on the host if fewer than 45 minutes remain); build a seed disk in RAM
   (token, prompts, input files); start Firecracker with the read-only image, the workspace or job disk, 2 vCPUs and
   the configured memory, in its own cgroup: memory limit (memory + 64 MB), CPU limit (its vCPU count) and process
   limit. The whole service has a lower CPU weight than the desktop.
3. **Boot:** if the guest doesn't report it has booted within 30 s, the VM is killed and marked failed.
4. **Run:** `HOME` and Pi's sessions are on `/work`, so tool caches work and an interrupted task can be resumed with
   Pi's `/resume`. Profile input files are refreshed in `/work/inputs` at each start. The token helper renews the
   access token every 5 minutes.
5. **Stop:** Ctrl+Alt+Del; the guest stops Pi, unmounts `/work` and powers off. Killed after 15 s if it hasn't.
   - An interactive or sign-in turtle with **no terminal activity for 30 minutes** is stopped this way. This is
     absolute: an open browser tab doesn't keep it running, and there is no override.
   - A job is stopped after 4 hours.
6. **Results:** a job publishes `/work` as `result.tar` to its own private group before powering off; the
   supervisor hands those bytes to central command. The host never mounts or reads a disk a guest wrote.

## Shared files
- Stored by the supervisor in `~/.local/share/box-turtle/artifacts/<group>/`, outside every VM. Each publish is a
  new, numbered version; turtles can't overwrite or delete.
- **A group is a workflow run:** all turtles in the same run share the run's group and can read everything in it. A
  turtle running on its own has a private group. Nothing crosses groups unless the owner copies it. A run's group is
  deleted 7 days after the run ends.
- Limits: 100 MB per file, 1 GB per group, 5 GB in total (adjustable within bounds).
- Inside a turtle: `bt-artifact publish FILE [NAME]`, `bt-artifact list`, `bt-artifact fetch NAME [VERSION] [OUT]`.

## Failure handling
| Situation | Behaviour |
|---|---|
| Central command VM exits | Restarted with backoff (2 s, doubling to 60 s) |
| Supervisor stopped normally | Stops all turtles cleanly, shuts central command down cleanly (its data disk is unmounted). Workspaces are kept |
| Supervisor crashes | systemd stops the remaining VMs and restarts the supervisor (up to 5 times in 5 minutes); leftover runtime files are removed at start |
| Second supervisor started | Refuses to start |
| Missing Firecracker, kernel or image | Refuses to start and says to run `./onboard.sh` |
| `/dev/kvm` not usable, port 8770 in use | Refuses to start with the reason |
| No free slot, not enough memory or disk | Refused with a reason; central command queues it and retries in order |
| Not signed in, bad request | The request fails with a plain message; nothing is started |
| Service not delegated (per-VM limits unavailable) | Turtles still run, without per-VM cgroup limits; a warning is logged |

## Known limits
- Firecracker runs without its `jailer` (which needs root at launch), so the Firecracker process itself is not
  confined by SELinux or seccomp beyond Firecracker's built-in filters.
- Turtles currently reach the whole internet (but not this computer or the local network).
- "Idle" means no terminal activity. A turtle working silently for 30 minutes inside a long command is stopped too.
- Admission counts configured memory, not memory in use, so mostly idle turtles leave RAM unused (deliberate on
  8 GB).
