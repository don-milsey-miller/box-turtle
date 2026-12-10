# Box Turtle 🐢

A lightweight foundation for building small, single-purpose, **self-contained AI agents** ("turtles") on top of
[Pi Coding Agent](https://github.com/earendil-works/pi).

Box Turtle is meant to be used *by* an AI coding agent (Claude, Codex, …). It gives that agent documentation,
standards, templates, and a repeatable methodology for building a new turtle that does one job, with
everything it depends on kept inside the Box Turtle folder.

## Self-contained, not sandboxed
Box Turtle installs nothing system-wide. Node.js, Pi Coding Agent, each turtle's packages, and their caches
and settings all live inside this folder. Delete the folder and they're gone.

This contains a turtle's **dependencies**, not the turtle itself. A running turtle has the same file and
network access as the user who runs it. Run turtles only on tasks and files you trust them with.
See [docs/architecture.md](docs/architecture.md).

## What it is
- A **methodology**: step-by-step guidance for designing a turtle ([docs/methodology.md](docs/methodology.md)).
- A set of **standards**: naming, folder layout, dependencies, inputs/outputs ([docs/standards.md](docs/standards.md)).
- A **template** to copy when starting a new turtle ([templates/turtle/](templates/turtle/)).
- **Examples** of finished turtles ([turtles/](turtles/)).

## What it is not
- Not a complete end-to-end product or hosting platform.
- Not a replacement for Pi Coding Agent; it builds on it.
- Not a security sandbox (yet). Real isolation may be added later.

## Requirements
- **Reference platform:** Rocky Linux 10 (or another RHEL 10-compatible distribution) with SELinux enforcing.
  Box Turtle is designed and tested against this minimum: 8 GB RAM, a 64-bit x86-64-v3 CPU, integrated
  graphics. Everyday use needs no root.
- Also intended to work on other Linux distributions, Windows 11, and macOS.
- Git (on Windows, Git for Windows, which includes Git Bash).
- Access to a hosted AI model that Pi Coding Agent supports: an API key (Anthropic, OpenAI, Google, and others)
  or a subscription Pi can sign in with (for example ChatGPT Plus/Pro for Codex, or Claude Pro/Max).
  Models are not run locally.

## For AI agents
Start with [AGENTS.md](AGENTS.md).

## Layout
```
AGENTS.md            Instructions for an AI agent using Box Turtle
docs/                Methodology, standards, architecture
templates/turtle/    Skeleton for a new turtle
turtles/             Example turtles
scripts/             Helper scripts (planned)
runtime/             Portable Node.js, downloaded locally (not committed)
```

## Status
Early foundation. Structure and documentation first; tooling will follow.

## License
Box Turtle is licensed under the [Apache License, Version 2.0](LICENSE) (SPDX: `Apache-2.0`).
