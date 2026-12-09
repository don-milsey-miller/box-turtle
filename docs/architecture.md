# Architecture

> Status: draft.

## Overview
A turtle = Pi Coding Agent + task instructions + its own dependencies, all kept inside the Box Turtle folder.

## Containment: dependencies, not the agent
Box Turtle uses **folder-level containment**. Nothing is installed system-wide, and there is no container
or virtual machine, so a turtle adds no memory overhead beyond the Node.js process itself.

| Dependency | Where it lives |
|---|---|
| Node.js runtime | `runtime/node/`: the official portable download, with its version pinned. Node.js 22.19 or later (required by Pi) |
| Pi Coding Agent | `turtles/<name>/node_modules/`: the npm package `@earendil-works/pi-coding-agent`, installed locally per turtle, never globally |
| Turtle-specific packages | `turtles/<name>/node_modules/`: per turtle, so turtles can't conflict |
| Exact versions | `turtles/<name>/package-lock.json`: committed |
| npm download cache | `.cache/npm/` (not committed) |
| Pi settings, sessions, credentials, downloaded tools | `turtles/<name>/.turtle-state/` (not committed), by setting `PI_CODING_AGENT_DIR` |

**Host prerequisites** (not contained):
- Git. On Windows, Git for Windows, whose Git Bash provides a shell for commands.
- Native build tools are *not* required. Pi Coding Agent installs without a compiler (its native parts ship
  prebuilt). Turtles should avoid packages that need one.

**Pi's own downloads:** on first run Pi downloads `fd` and `rg` into its agent directory unless they are
already on the `PATH`. With `PI_CODING_AGENT_DIR` set, they stay inside the turtle folder.

## What containment does not do
A running turtle is **not sandboxed**. It runs as the user who starts it, with that user's access to files,
programs, and the network. Containment keeps Box Turtle tidy and removable; it does not protect the system
from the agent.

Real isolation is planned for Linux: each turtle in its own lightweight virtual machine (a Firecracker
microVM). It is not available yet. This layout is designed so that it can be added.

## Components
- **Pi Coding Agent**: the agent runtime.
- **Turtle definition**: instructions, configuration, and dependencies for one job.
- **Runtime**: the shared portable Node.js.
