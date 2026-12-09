# Standards

Rules every turtle must follow.

> Status: stub. To be written.

## Naming
Turtle folder names: lowercase, hyphen-separated, describing the job (e.g. `changelog-writer`).

## Folder contract
The files every turtle folder must contain. See `templates/turtle/`.

## Dependencies
- Nothing installed globally or system-wide.
- Pi and packages installed locally in the turtle's folder; `package-lock.json` committed.
- Pi Coding Agent is the npm package `@earendil-works/pi-coding-agent`, at a pinned version. The older
  `@mariozechner/pi-coding-agent` is deprecated; don't use it.
- Node.js 22.19 or later.
- No packages that need native build tools to install.

## Tools
Give the turtle only the tools and instructions its job needs. This is guidance, not enforcement:
turtles are not sandboxed.

## Inputs and outputs
Where a turtle reads input and writes output.

## Secrets
Never committed. Provided at run time.
