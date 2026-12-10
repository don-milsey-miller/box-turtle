# Profile template

A turtle profile is a file in the [profile format](../../docs/profile-format.md). Copy [`profile.json`](profile.json),
fill it in, and import it on the dashboard (Turtles → Import profile). Or create the profile in the dashboard and
export it.

Checklist (see [docs/methodology.md](../../docs/methodology.md)):
- **Job:** one sentence in `role`.
- **Responsibilities:** what it does and must not do.
- **Instructions:** how it works, and when to stop and ask.
- **Where to find information:** each task starts with a fresh conversation.
- **Access:** only the repositories it needs; `read` unless it must push branches.
- **Inputs:** reference files in `files` (they appear in `/work/inputs`).
