# my-service (template)

A template for a **connected service**: an extension whose worker runs on this computer as its own
`systemd --user` service and answers turtles' calls through Box Turtle, which checks every call. Use it when the work
needs a credential or private data. The contract is in [docs/extension-format.md](../../../docs/extension-format.md).

- **Copy it:** copy this folder to its new home (for Box Turtle's own extensions, `extensions/<id>/` in the
  repository), then replace `my-service` everywhere (manifest, worker, tests) with your id.
- **Permission:** `my-service.read`, "Read your notes", with an optional `tags` limit (a grant can only narrow).
- **Actions:** `my-service.search` (`{query, page?}` → `{items[], next_page?}`, 20 per page) and
  `my-service.get` (`{id}` → one note). Pi tools: `my-service_search`, `my-service_get`.
- **Trigger:** `my-service.note.flagged` version 1, filter `tag`. The worker writes one event per newly flagged
  note into its outbox; a recheck says whether the note is still flagged.
- **Data:** `$BT_EXT_DATA/notes.json`.
- **Settings and sign-in (ADR 0036):** two settings, `client_id` and `client_secret` (secret), which the owner enters
  on the service's card; then **Sign in to My service**. The worker builds the provider's address with PKCE, and on
  finish stores its tokens in `$BT_EXT_CREDENTIALS/tokens.json` (mode 600). `exchange()` is a stub that makes up a
  token so the template tests offline: replace it, and `AUTHORIZE_URL` and `SCOPE`, with your provider's. Delete
  `config`, `signin` and the `signin()` handler if your service doesn't sign in.
- **Test:** `python3 -I scripts/extension-test.py --hash templates/extension/service` (from the repository's top
  folder; `--hash` rewrites the manifest's `files` list after a change).
- **Triggers and limits:** a grant's `tags` limit applies to calls, not to the trigger: any subscribed workflow
  sees each flagged note's id and first tag. Narrow a trigger with its `tag` filter.
- **Your own files:** `notes.json` lives in the data folder, which "forget" deletes on remove. A real service keeps
  the person's files elsewhere and reads a copy or a link.
- **Install:** `python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext install FOLDER`; it starts disabled.
