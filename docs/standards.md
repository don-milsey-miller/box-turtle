# Standards

Rules every turtle profile and turtle image must follow.

> Status: draft.

## Naming
Profile and image names: lowercase, hyphen-separated, describing the job (e.g. `changelog-writer`). Display names
in the dashboard may use normal capitalisation (e.g. "Changelog Writer").

## Profiles
- One job per profile.
- A profile follows the [profile format](profile-format.md): name, role, responsibilities, instructions, where to
  find information, connections, and optional `AGENTS.md`, input files, model, thinking, tools, memory, workspace.
- Profile instructions add to Pi's system prompt; they don't replace it. Don't repeat the Box Turtle rules Box Turtle
  adds itself (fresh context, workspace, never push to main, when to ask).
- Grant the least access that does the job. A profile gets no repositories unless it lists them.

## Turtle images
- Each image lives in `images/<name>/`, built by `scripts/build-image.sh <name>`.
- Built from a `Containerfile` and a committed `package-lock.json`. Versions are pinned, including the base image
  (by digest) and any downloaded tool (by checksum).
- Pi Coding Agent is the npm package `@earendil-works/pi-coding-agent`. The older
  `@mariozechner/pi-coding-agent` is deprecated; don't use it. Node.js 22.19 or later.
- Include everything Pi needs at run time (`ripgrep`, `fd`), so nothing is downloaded when a turtle starts.
- No packages that need native build tools to install.
- Images become read-only VM disks. Don't rely on changing the image at run time.

## Extensions
An extension adds tools or a connected service without changing Box Turtle's own code. The whole contract, the
templates and the contract tests are in [Extension format](extension-format.md); [Host interface](host-interface.md)
has how the host installs, grants and delivers it. Every extension passes `scripts/extension-test.py`.
- **Guest tools** run only inside the turtle. They need no credentials and use no private data.
  - The bundle is `guest/index.ts` (or a `guest/package.json` naming its Pi extension). Its default export receives
    Pi's `pi` object and calls `pi.registerTool`.
  - Register a tool only for your own actions listed in `/agent/extensions/grants.json`, so a workflow step
    narrowed away from an action shows no tool for it.
  - Tool name: the action id with `.` turned into `_` (`json-check.validate` → `json-check_validate`).
  - Give `parameters` as a JSON Schema. Pi converts loose values before checking them (numeric strings become
    numbers), so a guest's own check is not a security check.
  - Keep a tool's output under 50 KB.
  - Nothing is downloaded in the turtle, and packages aren't supported yet: use Node's standard library. Imports of
    Pi's own packages (`@earendil-works/pi-coding-agent`, `typebox`, `@earendil-works/pi-ai`) resolve to Pi's copies.
  - Example: `extensions/json-check/`.
- **Connected services** run as a worker on the host and are reached only through port 1032. Write no Pi code for
  them: Box Turtle's adapter gives Pi a tool per granted action, from the action's `title`, `description` and
  `input` schema.
- Every file is listed in the manifest's `files` with its sha256, and a changed file needs a new `release`.

## Inputs and outputs
- A profile's input files are refreshed in `/work/inputs` each time its turtle starts. A job's go into `/work`.
- `/work` is the turtle's durable workspace. Keep work there, not in `/tmp` (RAM, lost at stop).
- Share files with the other turtles in the same workflow with `bt-artifact publish`; fetch theirs with
  `bt-artifact fetch`.
- Results are files the turtle writes to `/work`, or branches and pull requests in repositories it has write
  access to.
- A turtle with an assigned task reports with `bt-task done "summary"`, `bt-task blocked "what you need"` or
  `bt-task failed "why"`. Box Turtle adds this rule to every turtle's instructions.
- In a workflow run a turtle hands off with its report: `bt-task done "summary" --repo OWNER/NAME --branch BRANCH
  --commit SHA` for code it pushed (`--repo gitlab:GROUP/PROJECT` on GitLab) and `--file NAME[@VERSION]` for shared files; `bt-task rework "what must change"`
  sends work back. It messages the other turtles of its run with `bt-message send NAME "message"`. Profiles must
  allow the `bash` tool for a turtle to report or message at all.
- Merging into `main` needs the owner's approval.

## Secrets
- Never put secrets in a profile, input file, image or repository.
- Turtles receive only short-lived access tokens, handed over at launch and renewed by the host. Long-lived
  credentials stay on the host.

## Security wording
Don't describe turtles as secure or isolated until the microVM design has had an independent security review.
