# Architecture

> Status: draft.

## Overview
A turtle = Pi Coding Agent + task instructions + its own dependencies, all kept inside the Box Turtle folder.

## Containment: dependencies, not the agent
Box Turtle uses **folder-level containment**. Nothing is installed system-wide, and there is no container
or virtual machine, so a turtle adds no memory overhead beyond the Node.js process itself.

| Dependency | Where it lives |
|---|---|
| Node.js runtime | `runtime/node/`: the official portable download, with its version pinned |
| Pi Coding Agent | `turtles/<name>/node_modules/`: installed locally per turtle, never globally |
| Turtle-specific packages | `turtles/<name>/node_modules/`: per turtle, so turtles can't conflict |
| Exact versions | `turtles/<name>/package-lock.json`: committed |
| npm download cache | `.cache/npm/` (not committed) |
| Pi settings and sessions | `turtles/<name>/.turtle-state/` (not committed) |

**Host prerequisites** (not contained):
- Git. On Windows, Git for Windows, whose Git Bash provides a shell for commands.
- Native build tools are *not* required. Turtles should avoid packages that need them.

## What containment does not do
A running turtle is **not sandboxed**. It runs as the user who starts it, with that user's access to files,
programs, and the network. Containment keeps Box Turtle tidy and removable; it does not protect the system
from the agent.

Real isolation (for example, a lightweight Linux VM through WSL 2 with a per-turtle sandbox) may be added
later. This layout is designed so that it can be.

## Components
- **Pi Coding Agent**: the agent runtime.
- **Turtle definition**: instructions, configuration, and dependencies for one job.
- **Runtime**: the shared portable Node.js.
