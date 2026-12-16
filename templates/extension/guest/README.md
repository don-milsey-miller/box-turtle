# my-tool (template)

A template for a **guest tool**: an extension that runs only inside a turtle, as a Pi extension. Use it for work
that needs no credentials and no private data (parsing, checking, formatting). It reaches only what the turtle
already reaches. The contract is in [docs/extension-format.md](../../../docs/extension-format.md); a full example is
[extensions/json-check](../../../extensions/json-check/).

- **Copy it:** copy this folder to its new home (for Box Turtle's own extensions, `extensions/<id>/` in the
  repository), then replace `my-tool` everywhere (manifest, `guest/index.ts`, tests) with your id.
- **Action:** `my-tool.count` (`{text}` → `{characters, words, lines}`). Pi tool: `my-tool_count`.
- **Permissions:** none. A profile turns it on with `"capabilities": [{"extension": "my-tool"}]`, with the owner's
  approval.
- **Packages:** none: Node's standard library and the `pi` object Pi passes in.
- **Test:** `python3 -I scripts/extension-test.py --hash templates/extension/guest` (from the repository's top
  folder; needs the turtle image, which `./onboard.sh` builds; `--hash` rewrites `files` after a change).
