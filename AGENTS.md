# AGENTS.md: Building a turtle with Box Turtle

You are an AI coding agent using Box Turtle to build a **turtle**: a small, self-contained agent, built on
Pi Coding Agent, that does one specific task.

## Before you start
1. Read [docs/methodology.md](docs/methodology.md). It is the process to follow.
2. Read [docs/standards.md](docs/standards.md). Every turtle must meet it.
3. Skim [docs/architecture.md](docs/architecture.md) to understand how dependencies are contained.

## Building a new turtle
1. Copy `templates/turtle/` to `turtles/<turtle-name>/`.
2. Follow the methodology steps in order.
3. Keep the turtle to one job. If it needs two jobs, it should be two turtles.

## Rules
- Install nothing globally or system-wide. Every dependency goes inside the turtle's folder or the
  Box Turtle `runtime/` folder.
- Use Pi Coding Agent from the npm package `@earendil-works/pi-coding-agent` (not the deprecated
  `@mariozechner/pi-coding-agent`). It needs Node.js 22.19 or later.
- Pin versions: commit the turtle's `package-lock.json`.
- Avoid packages that need native build tools (Python, Visual Studio Build Tools) to install.
- Give the turtle only the tools and instructions its job needs.
- A turtle is **not** sandboxed. Never describe it as secure or isolated.
- Never put secrets in the repository.
- Document every turtle in its own README.md.

> Status: draft. These instructions will grow as the methodology is written.
