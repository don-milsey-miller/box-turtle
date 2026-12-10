# Scripts

- `build-image.sh NAME [--force]`: build `images/NAME/` with Podman and convert it to a read-only VM disk in
  `~/.local/share/box-turtle/`. Skips the build when the sources haven't changed. `onboard.sh` runs it for
  `pi-base` and `central`.

Setup itself is [`../onboard.sh`](../onboard.sh). The one root step is [`../host/setup-host.sh`](../host/setup-host.sh).
