# AGENTS.md: Helping with Box Turtle

You are an AI coding agent (for example Claude Code or Codex) helping someone with Box Turtle. Box Turtle runs
small, single-purpose AI agents ("turtles") on one Linux computer, each in its own microVM, managed from a local
web dashboard. People don't need you for everyday use. You are an optional helper.

## What you may be asked to do
- **Draft a turtle profile:** role prompt, `AGENTS.md`, input files, and the access it needs. Follow
  [docs/methodology.md](docs/methodology.md) and document it with
  [templates/turtle/README.md](templates/turtle/README.md). The person adds it in the dashboard.
- **Write or change a turtle image** (`Containerfile`, `package.json`, lockfile). Follow
  [docs/standards.md](docs/standards.md).
- **Improve Box Turtle's documentation or code.** The host supervisor is the security boundary: keep its control
  API a fixed, validated list (see [docs/host-interface.md](docs/host-interface.md)), and never give central
  command or a turtle a new way to reach the host.

## Before you start
1. Read [docs/architecture.md](docs/architecture.md): how central command, the host supervisor and turtles fit
   together, and what is current versus planned. Setup: [docs/onboarding.md](docs/onboarding.md).
2. Read [docs/methodology.md](docs/methodology.md) and [docs/standards.md](docs/standards.md).

## Rules
- One job per profile. If it needs two jobs, it should be two profiles.
- Grant the least access that does the job: list only the repositories needed, and prefer read access.
- Pi Coding Agent is the npm package `@earendil-works/pi-coding-agent` (not the deprecated
  `@mariozechner/pi-coding-agent`), Node.js 22.19 or later. Pin versions with a committed `package-lock.json`.
- Avoid packages that need native build tools to install.
- Never put secrets in a profile, input file, image or repository.
- Don't describe turtles as secure or isolated: the microVM design hasn't had an independent security review.
- Don't describe planned features as available. Check the status table in [README.md](README.md).
- Linux only (Rocky Linux 10 reference). Don't add Windows or macOS instructions.
