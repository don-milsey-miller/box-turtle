# json-check

A guest tool: it runs only inside a turtle, needs no credentials, and reaches nothing on the host. It's Box Turtle's
first extension and the example of the guest kind (ADR 0034 §9).

- **Action:** `json-check.validate`. Pi tool name: `json-check_validate`.
  - Input: `{text, schema}`, both JSON as text.
  - Output: `{valid, errors[]}`. Each error names its path (`$` is the root) and what's wrong.
- **Schema support:**
  - type, enum, const;
  - properties, required, additionalProperties;
  - items, minItems, maxItems, uniqueItems;
  - minLength, maxLength, pattern;
  - minimum, maximum, exclusiveMinimum, exclusiveMaximum;
  - anyOf, oneOf, allOf, not;
  - `$ref` to `#`, `#/$defs/...` or `#/definitions/...`.

  Other keywords are ignored. It stops after 50 errors.
- **Permissions:** none. A profile turns it on with `"capabilities": [{"extension": "json-check"}]`. That decides
  only whether the bundle is copied into its turtles. It still shows in the approval dialog, so nothing new runs in a
  turtle unseen.
- **Install:** `./onboard.sh` installs it, disabled. Enable it with
  `python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext enable json-check`.
- **Test:** `python3 -I scripts/extension-test.py extensions/json-check` (from the repository's top folder; the
  calls are in `tests/contract.json`).
- **Packages:** none. It uses only Node's standard library and the `pi` object Pi passes in.
