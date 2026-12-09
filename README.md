# Box Turtle 🐢

A lightweight foundation for building small, single-purpose, **sandboxed AI agents** ("turtles") on top of
[Pi Coding Agent](https://github.com/badlogic/pi-mono).

Box Turtle is meant to be used *by* an AI coding agent (Claude, Codex, …). It gives that agent documentation,
standards, templates, and a repeatable methodology for building a new turtle that does one job inside a
well-defined sandbox.

## What it is
- A **methodology**: step-by-step guidance for designing a turtle ([docs/methodology.md](docs/methodology.md)).
- A set of **standards**: naming, folder layout, permissions, inputs/outputs ([docs/standards.md](docs/standards.md)).
- A **template** to copy when starting a new turtle ([templates/turtle/](templates/turtle/)).
- **Examples** of finished turtles ([turtles/](turtles/)).

## What it is not
- Not a complete end-to-end product or hosting platform.
- Not a replacement for Pi Coding Agent; it builds on it.

## For AI agents
Start with [AGENTS.md](AGENTS.md).

## Layout
```
AGENTS.md            Instructions for an AI agent using Box Turtle
docs/                Methodology, standards, architecture
templates/turtle/    Skeleton for a new turtle
turtles/             Example turtles
scripts/             Helper scripts (planned)
```

## Status
Early foundation. Structure and documentation first; tooling will follow.

## License
To be decided. See [LICENSE](LICENSE).
