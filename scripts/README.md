# Scripts

- `build-image.sh NAME [--force]`: build `images/NAME/` with Podman and convert it to a read-only VM disk in
  `~/.local/share/box-turtle/`. Skips the build when the sources haven't changed. `onboard.sh` runs it for
  `pi-base` and `central`.
- `extension-test.py [--hash] FOLDER`: the contract tests for an extension
  ([docs/extension-format.md](../docs/extension-format.md#testing)). `--hash` first rewrites the manifest's `files`.
  Installs nothing; a guest tool runs in the turtle image.

Setup itself is [`../onboard.sh`](../onboard.sh). The one root step is [`../host/setup-host.sh`](../host/setup-host.sh).
