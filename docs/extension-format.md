# Extension format

An **extension** adds tools or a connected service to Box Turtle without changing Box Turtle's own code. It is a
folder with a `manifest.json` (format `box-turtle-extension`, contract version 1) and the files the manifest lists.
This page is the whole contract. Start from a template, change it, and run the contract tests until they pass:

| You want | Start from | Example |
|---|---|---|
| A tool that runs inside the turtle and needs no credentials or private data (parsing, checking, formatting) | [templates/extension/guest](../templates/extension/guest/) | [extensions/json-check](../extensions/json-check/) |
| Access to something that needs a credential or private data on this computer (an account, a mailbox, a synced archive) | [templates/extension/service](../templates/extension/service/) | [extensions/gmail](../extensions/gmail/) (sign-in only so far) and the template |

```bash
cp -r templates/extension/service my-folder         # or templates/extension/guest
# rename the id everywhere, change the code, then:
python3 -I scripts/extension-test.py --hash my-folder
```

Installing, enabling and granting are separate steps, and only the owner takes them (see [Lifecycle](#lifecycle)).
An extension's files are a proposal: they never give a turtle anything by themselves.

## The kinds of extension
| Kind | Where it runs | What it can reach | Status |
|---|---|---|---|
| **Guest tool** (`"kind": "guest"`) | Inside the turtle, as a Pi extension | Only what the turtle already reaches. It isn't a boundary: the turtle's VM is | Built |
| **Connected service** (`"kind": "service"`) | On this computer, as its own `systemd --user` service (the **worker**). Turtles reach it only through Box Turtle, which checks every call | Its own data folder and credentials folder, and the network its service needs. It runs as the owner's user: trusted, reviewed code, not a sandbox | Built |
| **Isolated worker** | Its own virtual machine, for untrusted code or its own network rules | Its own disk | Planned |

Box Turtle never loads or runs an extension's code in its own processes. It reads manifests (data), checks grants
and arguments, and passes calls to a worker's socket.

## Folder layout
```
<id>/
  manifest.json
  guest/index.ts      a guest tool's Pi extension (or guest/package.json naming it)
  worker/             a connected service's worker (its command runs with this folder's copy as working folder)
  schemas/            JSON schemas the manifest refers to with $ref
  tests/contract.json the calls the contract tests make (see Testing)
  README.md           what it does, its permissions, how to test it
```
- Box Turtle's own extensions live in `extensions/<id>/` in this repository; `./onboard.sh` installs each one there,
  disabled. Put yours anywhere and install it with the host command.
- Every file is listed in `files` with its sha256. A file in the folder that isn't listed, a link, or a hash that
  doesn't match is refused. Hidden files and folders (`.git`) are ignored. `--hash` writes the list for you.
- **No packages yet** (planned): no `node_modules`, `package-lock.json`, `requirements.txt` or `package.json`
  dependencies. A guest tool uses Node's standard library and the `pi` object Pi passes in; imports of Pi's own
  packages (`@earendil-works/pi-coding-agent`, `typebox`, `@earendil-works/pi-ai`) resolve to Pi's copies. A worker
  uses its language's standard library.

## The manifest
```json
{
  "format": "box-turtle-extension", "version": 1,
  "id": "my-service", "release": "0.1.0", "kind": "service",
  "title": "My service", "description": "Searches and reads notes kept on this computer.",
  "permissions": [ { "id": "my-service.read", "text": "Read your notes",
                     "params": { "tags": { "type": "array", "items": { "type": "string" } } } } ],
  "actions": [ { "id": "my-service.search", "title": "Search notes", "effect": "read", "approval": "none",
                 "permission": "my-service.read",
                 "input":  { "type": "object", "properties": { "query": { "type": "string" }, "page": { "type": "string" } },
                             "required": ["query"] },
                 "output": { "type": "object", "properties": { "items": { "type": "array", "items": { "$ref": "schemas/note-summary.json" } },
                             "next_page": { "type": "string" } }, "required": ["items"] } } ],
  "triggers": [ { "type": "my-service.note.flagged", "version": 1, "title": "A note was flagged",
                  "permission": "my-service.read", "filters": { "tag": { "type": "string", "maxLength": 40 } } } ],
  "worker": { "command": ["python3", "-I", "worker/main.py"], "python": ">=3.9" },
  "files": { "worker/main.py": "sha256:…", "schemas/note-summary.json": "sha256:…", "tests/contract.json": "sha256:…", "README.md": "sha256:…" }
}
```
Every object in it is closed: a field this page doesn't name is refused. It never holds a secret.

| Field | Rule |
|---|---|
| `format`, `version` | `"box-turtle-extension"`, `1`. A newer version is refused ("made for a newer Box Turtle") |
| `id` | 2–31 characters: lowercase letters, digits and `-`, starting with a letter. Not a name Box Turtle uses itself (`extensions`, `turtles`, `host`, `credentials`, …). Never reused for something else |
| `release` | A version such as `1.0.0` (optionally `-beta.1`). **A changed file needs a new release** |
| `kind` | `guest` or `service` |
| `title`, `description` | Plain text, 1–60 and 1–500 characters. Shown on the dashboard |
| `permissions` | Services only, required as soon as an action or trigger names one (below) |
| `actions`, `triggers` | At least one action or trigger in all, except a service with `signin`, which may have neither yet (it only connects an account, as Gmail does before turtles can read mail). Triggers are for services only |
| `config` | Services only, optional: settings the owner enters on the dashboard (below) |
| `signin` | Services only, optional: the service signs in to an account (below) |
| `worker` | Required for a service, refused for a guest tool |
| `files` | `{"path": "sha256:<64 hex>"}` for every file except `manifest.json`; plain relative paths |

### Permissions
`{"id": "<id>.<name>", "text": "…", "params": {…}, "no_internet": true?}`
- `<name>`: lowercase letters, digits and `_`. `text` (1–200 characters) is what the owner reads in the approval
  dialog: say plainly what a turtle could do with it.
- `params` (optional) are **limits** a grant may set, each with a schema: `{"tags": {"type": "array", …}}`. A limit
  only ever restricts: a grant without it is unrestricted, a grant with it is narrower, and an empty list (`[]`)
  allows nothing. Your worker receives the grant's values and **must apply them on every call**.
- Limits apply to calls only, not to triggers (a recheck carries no grant). See [Triggers](#triggers).
- `no_internet: true` (optional) for a permission that gives turtles private data worth stealing, such as email: a
  turtle granted it launches **without internet** (#94). It reaches only Box Turtle: its model (a model server
  through Box Turtle's proxy, or ChatGPT through a relay to `chatgpt.com` only), its task and message channels and
  the connected services it was granted. It can't fetch packages or use GitHub, and a profile can't combine it with
  GitHub. An update that drops `no_internet` gives turtles more, so it asks for approval.

### Actions
`{"id", "title", "description"?, "effect", "approval", "permission"?, "input", "output"}`
- `id`: `<id>.<name>`. Stable: never reuse an id with a different meaning; a change that breaks callers gets a new id.
  Its Pi tool name is the id with `.` turned into `_` (`my-service.search` → `my-service_search`).
- `title` (1–80) and `description` (up to 2,000): what the model reads to decide when to use it.
- `effect`: `read`. (`write` and `approval: "each_call"`, the owner allowing each call, are planned; they are refused
  now.) `approval`: `none`.
- `permission`: for a service, the permission a grant must hold. A guest tool's actions name none.
- `input` and `output`: object schemas in the subset below. The host checks every call's `args` against `input`
  **exactly**, converting nothing (`"5"` is not an integer), and every answer against `output`.

### The schema subset
- `type`: `object`, `string`, `integer`, `number`, `boolean` or `array`; or an `enum` (a list of text, numbers or
  true/false). Every schema needs one of the two.
- `object`: `properties` (names up to 64 characters), `required` (names it defines, once each). **Objects are
  closed**: `additionalProperties` may only be `false`, which is also the default.
- `array`: `items` (required), `minItems`, `maxItems`. `string`: `minLength`, `maxLength`. `integer` and `number`:
  `minimum`, `maximum`. `title` and `description` anywhere.
- `$ref`: `"schemas/<file>.json"`, a file in your `schemas/` folder that `files` lists, in the same subset. It stands
  alone (only `title` and `description` beside it) and can't refer back to itself.
- Nothing else (`pattern`, `oneOf`, `format`, definitions inside the manifest, …). No bound is required.

### Triggers
`{"type", "version", "title"?, "permission", "filters"?}` (services only)
- `type`: `<id>.<name>` with up to four dotted parts (`my-service.note.flagged`). `version`: 1 or more. A new event
  shape gets a new version, so workflows subscribed to version 1 keep working while version 2 is added.
- `permission`: what a workflow needs to subscribe: one of its turtles must already have it. **A trigger never
  grants anything.**
- `filters`: the only event fields a workflow may filter on, each a text, number, true/false or enum schema. They are
  also the only fields an event may carry. Each is one value; a workflow's filter matches it exactly (text with case
  ignored). An item with several values (tags) needs one chosen value per event, said in your README.
- **What a run sees.** An event's `ref` and filter fields go into the goal of the run it starts, so the turtle can
  pass `ref` to your actions (make it the id your `get` action takes). Choose both so they are safe for any workflow
  that subscribes: never a subject, address or body.
- **Grant limits don't apply to triggers.** Any workflow whose turtles hold the permission can subscribe, and
  sees `ref` and filter fields of every event of that type; its turtles' calls are still limited as usual. The owner
  narrows a trigger with its filters. Say this in your README when your permission has limits.

### Config
`[{"name", "type", "text", "default"?, "secret"?}]`: settings a service needs (`string`, `integer` or `boolean`),
entered by the owner on the service's card.
- `name`: lowercase letters, digits and `_`. `text` (1–200 characters) is the field's label.
- `"secret": true` for anything secret (a client secret, an API key): a string with no default. The dashboard shows
  only whether it is set, never its value.
- Without `secret`, a name or default that looks like a secret (`token`, `password`, `key`, …) with a default is
  refused: a manifest never holds a secret.
- The host stores every value in the worker's credentials folder as `settings.json` (mode 600), and restarts the
  worker when they change. Central command passes them on and keeps none.

### Sign-in
`{"title", "account", "needs"?}` (services only): the service signs in to an account, such as a Google account.
- `title` (1–60): the button, such as "Sign in with Google". `account` (1–80): what is signed in to, such as "the
  Google account".
- `needs`: settings that must be set before the owner can sign in (an OAuth client, for example).
- Nothing about the provider is in the manifest: your worker builds its addresses, keeps its tokens and refreshes them
  (see [Signing in](#signing-in)). Box Turtle only carries the browser there and back.

### Worker
`{"command": ["python3", "-I", "worker/main.py"], "python": ">=3.N"?}`: the program and its arguments (1–20), run
from your release's read-only copy. `python` refuses the install on an older Python.

## A connected service's worker
Box Turtle runs the worker as `bt-ext-<id>.service` (`systemd --user`): started when the owner enables the extension
(and when Box Turtle starts), stopped on disable, restarted on update, deleted on remove. Logs:
`journalctl --user-unit bt-ext-<id>`. Its environment:

| Variable | What |
|---|---|
| `BT_EXT_SOCKET` | The Unix socket it must create (mode 600) and answer on |
| `BT_EXT_DATA` | Its data folder, `~/.local/share/box-turtle/<id>/`, made when the extension is first enabled. Kept on remove unless the owner chooses to forget it, which deletes it: never make it the only copy of the person's own files |
| `BT_EXT_CREDENTIALS` | Its credentials folder, `~/.config/box-turtle/credentials/<id>/` |

Its settings are in `$BT_EXT_CREDENTIALS/settings.json` (`{"name": value}`; a setting that isn't there wasn't
entered). A worker that reads the person's own files reads them from its data folder (they copy the file there, or
put a symbolic link there), and its README says so.

**Calls.** One request per connection, one JSON line each way. Box Turtle has already checked the turtle, its grant,
that the extension is on, and the arguments. It sends:
```json
{"call": "<12 hex>", "action": "my-service.search", "args": {"query": "invoice"},
 "grant": {"permission": "my-service.read", "params": {"tags": ["work"]}},
 "turtle": {"id": "…", "name": "Mail reader"}, "run": {"id": "r-…", "step": 2}}
```
and expects `{"ok": true, "result": {…}}` or `{"ok": false, "error": "<code>", "message": "<plain text>"}`.
- `error`: use `invalid_args` (the arguments don't fit), `unavailable` (the service can't be reached now) or
  `failed`. Any other code becomes `failed`; a message that isn't plain text
  of at most 2,000 characters is replaced. `run` is `null` outside a workflow run.
- A `result` that doesn't match the declared `output` is refused and never reaches the turtle.
- **Apply the grant's `params` on every call.** Something outside the grant should look exactly like something that
  isn't there.
- **Never log arguments, answers or anything private**, and never send credentials in an answer.
- **Return large results in pages** (`page` in, `next_page` out), never one huge answer: Pi hands an answer to the
  model as it is, and Box Turtle's tool cuts answers over 50 KB.
- Answer a malformed request with `ok: false` and keep running.

**Trigger events: the outbox.** A worker never pushes anything. It writes events into
`$BT_EXT_DATA/outbox.sqlite`, whether or not a trigger is on:
```sql
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, version INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL, ref TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}');
CREATE TABLE outbox_state (k TEXT PRIMARY KEY, v INTEGER);
```
- `type`, `version`: one of your triggers. `occurred_at`: milliseconds since 1970.
- `ref`: an id your worker and its actions understand (1–200 plain characters), such as a message id. The turtle
  sees it (above).
- `meta`: a JSON object with only the trigger's declared filter fields. Box Turtle drops anything else before it
  leaves the host, and skips a row with an undeclared type or a bad `ref`.
- Write events for items that already qualify when the worker first looks, too: a trigger starts from the moment
  it is turned on unless the owner ticks Replay, so old events start no runs by themselves.
- Box Turtle reads new rows every 15 seconds and deletes the ones it has stored. To keep the outbox small you may drop
  unread rows; then set `dropped_through` in `outbox_state` to the highest id you dropped, so Box Turtle says it may
  have missed events.
- **Rechecks.** Before a run an event queued starts, Box Turtle asks the worker
  `{"call": "<12 hex>", "recheck": {"type", "version", "ref"}}` and expects `{"ok": true, "result": {"current":
  true|false}}`. Say `false` when the item no longer qualifies; the run is then skipped.

## Signing in
For a service with `signin` (ADR 0036). The worker speaks the provider's protocol; Box Turtle does the browser's round
trip. Each step is one more JSON line on the worker's socket:

| Box Turtle sends | The worker answers | What the worker does |
|---|---|---|
| `{"signin": "start", "state", "redirect_uri"}` | `{"ok": true, "result": {"url": "https://…"}}` | Builds the provider's sign-in address with exactly that `state` and `redirect_uri` (Box Turtle's callback, `http://127.0.0.1:8770/connections/ext/callback`), and a PKCE challenge whose verifier it keeps in its credentials folder |
| `{"signin": "finish", "state", "code"}` | `{"ok": true, "result": {"account": "name@example.com"}}` | Exchanges the code (with the verifier kept for that `state`), stores the tokens in its credentials folder, names the account |
| `{"signin": "status"}` | `{"ok": true, "result": {"state": "signed_in" \| "signed_out" \| "expired", "account"?}}` | `expired`: the provider refused the stored sign-in (revoked, or a refresh that no longer works) |
| `{"signin": "sign_out"}` | `{"ok": true, "result": {"state": "signed_out"}}` | Revokes at the provider if it can, deletes its tokens, keeps its data |

- Box Turtle issues a single-use `state` for each sign-in (valid for an hour) and passes a code back only to the
  extension that state was issued for: a worker never sees another's code.
- The address must be `https` and carry the host's `state`, or the sign-in doesn't start.
- Refresh access tokens yourself, before calls need them. Say `expired` when the provider refuses the stored sign-in:
  the card then shows **Action required** and the owner is asked to sign in again.
- Write tokens and verifiers mode 600, in your credentials folder only. Never log a code, a token or a secret
  setting, and never put one in an answer to a turtle.
- A service without `signin` answers any `signin` request with `ok: false`.
- The owner's real sign-in can't be tested offline: the template's `exchange()` stub shows where your provider's token
  request goes.

## A guest tool
Pi loads `guest/index.ts` from the turtle's `/agent/extensions/<id>/` when a profile grants the tool. Its default
export receives Pi's `pi` object.
- **Register a tool only for your actions listed in `/agent/extensions/grants.json`** (`{"version": 1, "actions":
  [{"id", "tool", …}]}`). The list follows the profile and the workflow step, so a step narrowed away from an action
  shows no tool for it. No file means no tools.
- `pi.registerTool({name, label, description, promptSnippet, parameters, execute})`: `name` is the Pi tool name
  (`my-tool_count`), `parameters` the action's `input` as a JSON Schema (with descriptions for the model), and
  `execute(id, params)` returns `{content: [{type: "text", text: JSON.stringify(result)}]}`, `result` matching the
  action's `output`.
- Pi converts loose values before checking them (`"5"` becomes 5), so your own check is not a security check. Keep
  answers small (under 50 KB).
- It has no credentials and reaches nothing on the host: no ports, no sockets of Box Turtle's. Don't print
  arguments or answers.

## Lifecycle
- **Install or update** (the owner, on this computer; never from a turtle or the dashboard):
  `python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext install FOLDER`. The folder is checked and a
  read-only copy is kept per release. A new extension starts **disabled**. An update that adds a permission, an action
  or a trigger needs `--approve`, and grants the owner gave never cover a new permission. Running turtles keep the
  release they started with.
- **Enable or disable**: the dashboard (Connections for a service, Settings → Tools for a guest tool) or
  `ext enable ID` / `ext disable ID`. Disabling refuses running turtles' next call at once, turns its triggers off and
  skips queued automatic runs that need it.
- **Grant**: a profile's Extensions section, with the owner's approval; a workflow step can only narrow it. A profile
  file can propose grants (`capabilities`, [profile format](profile-format.md)); importing it asks for approval.
- **Revocation reaches running turtles**: narrowing a profile, disabling or removing the extension changes what a
  running turtle may call from its very next call.
- **Remove**: from the dashboard, which also drops the grants that name it from every profile, or `ext remove ID`
  (then profiles show "needs <id>" until it is back or the grant is unticked). The data and credentials folders are
  kept unless the owner chooses to forget them.
- Every call is logged and shown in Activity without its arguments or answer.

## Testing
`python3 -I scripts/extension-test.py [--hash] FOLDER` (from this repository's top folder) runs the contract tests
with Box Turtle's own host code, in throwaway folders: nothing is installed. A guest tool runs in the turtle image
(`./onboard.sh` builds it). It checks:
- the manifest and files pass the host's checks, it installs, and broken copies are refused;
- a service with `signin`: start gives an `https` address carrying the host's state and callback; a state the host
  didn't issue is refused; finish names the account and a state works once; status and sign out; secret settings
  never shown to the dashboard; credentials private to the owner; the code and secrets never in a log; the backup
  secret scan knows its secrets;
- a service: each call in `tests/contract.json` through the real checks of port 1032; that undeclared or wrongly
  typed arguments, calls without a grant and calls while disabled are refused; that answers match `output`; paging;
  that a malformed request doesn't stop the worker; the outbox and its events; rechecks;
- a guest tool: no tool without a grant; one tool per action with the right name and parameters; answers match
  `output`;
- a marker string sent in the arguments never appears in the worker's log, its console or Box Turtle's log.

`tests/contract.json`:
```json
{
  "data_files": { "notes.json": [ … ] },
  "calls": [ { "name": "the grant's tags restrict search", "action": "my-service.search", "args": { "query": "" },
               "params": { "tags": ["home"] }, "expect": { "ok": true, "result_has": { "items": [ { "id": "n2" } ] } } },
             { "name": "outside the grant", "action": "my-service.get", "args": { "id": "n1" }, "params": { "tags": ["home"] },
               "expect": { "ok": false, "error": "failed" } } ],
  "events":  [ { "type": "my-service.note.flagged", "version": 1, "ref": "n1", "meta": { "tag": "work" } } ],
  "recheck": [ { "type": "my-service.note.flagged", "version": 1, "ref": "n2", "current": false } ],
  "settings": { "client_id": "contract-test-client", "client_secret": "contract-test-secret-0123456789" },
  "signin":  { "account": "demo@example.com" }
}
```
- `settings` (services with `config`): stored as the owner would enter them, before the worker starts. Use test
  values, never real ones.
- `signin` (services with `signin`): the account the worker names after a test sign-in.
- `provider` (optional): a stand-in for the outside service, so the test never reaches the real one:
  `{"command": ["python3", "-I", "tests/fake_x.py"], "env": {"BT_X_URL": "http://127.0.0.1:{port}"}}`. The test
  starts the command from your files with `BT_TEST_PORT` set to a free port, waits for it to listen on
  `127.0.0.1`, and gives the worker `env` with `{port}` filled in (names start with `BT_`; values must be
  `http://127.0.0.1:{port}…`). Your worker uses such an address only when it is a loopback one, so a setting or
  variable can never send tokens elsewhere. `extensions/gmail/tests/fake_google.py` is an example.
- `data_files` (services): written into `$BT_EXT_DATA` before the worker starts.
- `calls`: at least one per action. `params`: the grant's limits for that call. `result_has`: the parts of the result
  that must match (objects by the keys given; a list must have the same length and match item by item).
- Paging is followed while the action takes `page` and the answer has `next_page`; every page must match the
  output, and no item may come back twice.
- `events` (services with triggers): events the worker must write from `data_files` (others may be written too).
  `recheck`: answers it must give.
- What `contract.json` can't express, such as an item changing while the worker runs, goes in your own test in
  `tests/` (listed in `files`), run by your README's instructions.

## Planned
Packages for guest tools and workers; write actions with the owner allowing each call; the isolated worker; size, rate and time limits for calls; memory, CPU and hardening for workers.
