#!/usr/bin/env python3
"""bt-ext.py: Box Turtle extensions on the host (dev ADR 0034). Python standard library only.
  * checks extension manifests (box-turtle-extension, contract version 1) and the small JSON Schema subset they use;
  * installs, updates and removes hash-checked snapshots in ~/.local/share/box-turtle/extensions/<id>/<release>/;
  * keeps which release is live and whether it is enabled (extensions/state.json, read fresh on every check);
  * writes, starts and stops the systemd --user unit of a connected service's worker.
The supervisor loads this module. Neither ever imports or runs an extension's code in its own process: a worker is a
separate systemd --user service, and a guest tool runs only inside a turtle. Installing is a host command
(bt-supervisor.py ext install <folder>), never a request from central command. See docs/host-interface.md.
"""
import fcntl, hashlib, json, math, os, re, shutil, subprocess, sys, tempfile, time

BT_HOME = os.environ.get("BT_HOME") or os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "box-turtle")
CONFIG = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
RT = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "box-turtle")
EXT_HOME = os.path.join(BT_HOME, "extensions")
STATE = os.path.join(EXT_HOME, "state.json")
CRED_HOME = os.path.join(CONFIG, "box-turtle", "credentials")
UNIT_DIR = os.path.join(CONFIG, "systemd", "user")
SOCK_DIR = os.path.join(RT, "ext")
SYSTEMCTL = os.environ.get("BT_SYSTEMCTL") or "systemctl"   # tests point this at a stand-in

FORMAT, CONTRACT = "box-turtle-extension", 1
ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,40}$")                  # the part after "<id>." in action and permission ids
TRIGGER_RE = re.compile(r"^[a-z][a-z0-9_]{0,40}(\.[a-z][a-z0-9_]{0,40}){0,3}$")
CONFIG_RE = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
RELEASE_RE = re.compile(r"^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-[0-9A-Za-z][0-9A-Za-z.-]{0,30})?$")
SEGMENT_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$")
HASH_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
SECRET_NAME_RE = re.compile(r"secret|token|password|passwd|key|credential|auth", re.I)
SECRET_VALUE_RE = re.compile(r"^(sk-|ghp_|gho_|ghs_|github_pat_|xox[abprs]-|AIza|ya29\.|glpat-)|^[A-Za-z0-9+/_=-]{32,}$")
# Box Turtle's own folders in ~/.local/share/box-turtle/: a worker's data folder is ~/.local/share/box-turtle/<id>/,
# so an extension can never be called one of these
RESERVED = {"extensions", "turtles", "instances", "artifacts", "jobs", "mgmt", "runtime", "host", "credentials",
            "backup", "box-turtle", "central", "supervisor"}
MARK = ".bt-extension"   # in a worker's data folder: it belongs to an extension (kept after remove, reused on reinstall)
EFFECTS, APPROVALS, KINDS = ("read", "write"), ("none", "each_call"), ("guest", "service")
SCHEMA_KEYS = {"type", "properties", "required", "items", "enum", "minimum", "maximum", "minLength", "maxLength",
               "minItems", "maxItems", "additionalProperties", "title", "description", "$ref"}
TYPES = ("object", "string", "integer", "number", "boolean", "array")


class ExtError(Exception):
    """An extension or a request about one that Box Turtle refuses; the message says why, in plain words."""


def _only(o, allowed, where):
    if not isinstance(o, dict):
        raise ExtError(f"{where}: expected an object")
    extra = [k for k in o if k not in allowed]
    if extra:
        raise ExtError(f"{where}: {extra[0]!r} is not a field of this format (allowed: {', '.join(sorted(allowed))})")


def _text(v, where, lo, hi):
    if not isinstance(v, str) or not lo <= len(v) <= hi or CONTROL_RE.search(v):
        raise ExtError(f"{where}: text of {lo} to {hi} characters, without control characters")
    return v


# ---------------- the JSON Schema subset (ADR 0034 §2) ----------------
def check_schema(s, where, refs, seen=()):
    """Refuse a schema that uses anything outside the subset. refs: {path: schema} of the extension's schemas/ files.
    $ref names one of those files; a cycle is refused (a schema file may not refer back to itself)."""
    _only(s, SCHEMA_KEYS, where)
    if "$ref" in s:
        if set(s) - {"$ref", "title", "description"}:
            raise ExtError(f"{where}: $ref stands alone (only title and description may sit beside it)")
        ref = s["$ref"]
        if not isinstance(ref, str) or ref not in refs:
            raise ExtError(f"{where}: $ref {str(ref)[:80]!r} must name a schema file in schemas/ that \"files\" lists")
        if ref in seen:
            raise ExtError(f"{where}: $ref {ref} refers back to itself")
        return check_schema(refs[ref], f"{ref}", refs, seen + (ref,))
    for k in ("title", "description"):
        if k in s:
            _text(s[k], f"{where} {k}", 0, 2000)
    t = s.get("type")
    if "enum" in s:
        e = s["enum"]
        if not isinstance(e, list) or not e or any(not isinstance(x, (str, int, float, bool)) for x in e):
            raise ExtError(f"{where}: enum is a list of text, numbers or true/false")
    if t is None and "enum" not in s:
        raise ExtError(f"{where}: needs a type ({', '.join(TYPES)}) or an enum")
    if t is not None and t not in TYPES:
        raise ExtError(f"{where}: type must be one of {', '.join(TYPES)}")
    allowed = {"object": {"properties", "required", "additionalProperties"}, "array": {"items", "minItems", "maxItems"},
               "string": {"minLength", "maxLength"}, "integer": {"minimum", "maximum"}, "number": {"minimum", "maximum"},
               "boolean": set(), None: set()}[t]
    for k in s:
        if k in SCHEMA_KEYS - {"type", "enum", "title", "description"} and k not in allowed:
            raise ExtError(f"{where}: {k!r} doesn't apply to type {t or 'enum'}")
    if t == "object":
        props = s.get("properties", {})
        if not isinstance(props, dict):
            raise ExtError(f"{where}: properties must be an object")
        for name, sub in props.items():
            if not isinstance(name, str) or not 0 < len(name) <= 64 or CONTROL_RE.search(name):
                raise ExtError(f"{where}: bad property name {str(name)[:40]!r}")
            check_schema(sub, f"{where}.{name}", refs, seen)
        req = s.get("required", [])
        if not isinstance(req, list) or any(r not in props for r in req) or len(set(req)) != len(req):
            raise ExtError(f"{where}: required lists properties it defines, once each")
        if s.get("additionalProperties", False) is not False:
            raise ExtError(f"{where}: objects are closed; additionalProperties can only be false")
    if t == "array":
        if "items" not in s:
            raise ExtError(f"{where}: an array needs items")
        check_schema(s["items"], f"{where}[]", refs, seen)
    for k in ("minLength", "maxLength", "minItems", "maxItems"):
        if k in s and (type(s[k]) is not int or s[k] < 0):
            raise ExtError(f"{where}: {k} must be a whole number, 0 or more")
    for k in ("minimum", "maximum"):
        if k in s and (type(s[k]) not in (int, float) or not math.isfinite(s[k])):
            raise ExtError(f"{where}: {k} must be a number")


def _resolve(s, refs):
    while "$ref" in s:
        s = refs[s["$ref"]]
    return s


def _same(a, b):
    """Equal and of the same JSON type: true is not 1, and 1 is not "1"."""
    return type(a) is type(b) and a == b or type(a) in (int, float) and type(b) in (int, float) \
        and not isinstance(a, bool) and not isinstance(b, bool) and a == b


def validate(v, s, refs, where="args"):
    """Strictly check a value against a schema of the subset. Nothing is converted: Pi turns "5" into 5 before its
    own check, so the host never relies on the guest's (ADR 0034 §6). Raises ValueError naming the first problem."""
    s = _resolve(s, refs)
    if "enum" in s and not any(_same(v, e) for e in s["enum"]):
        raise ValueError(f"{where}: must be one of {', '.join(json.dumps(e) for e in s['enum'][:10])}")
    t = s.get("type")
    ok = {"object": lambda: isinstance(v, dict), "array": lambda: isinstance(v, list), "string": lambda: isinstance(v, str),
          "boolean": lambda: isinstance(v, bool), "integer": lambda: type(v) is int,
          "number": lambda: type(v) in (int, float) and math.isfinite(v), None: lambda: True}[t]
    if not ok():
        raise ValueError(f"{where}: must be {'an' if t in ('object', 'array', 'integer') else 'a'} {t}")
    if t == "object":
        props = s.get("properties", {})
        extra = [k for k in v if k not in props]
        if extra:
            raise ValueError(f"{where}: {str(extra[0])[:60]!r} is not an allowed field")
        for r in s.get("required", []):
            if r not in v:
                raise ValueError(f"{where}: {r!r} is required")
        for k, x in v.items():
            validate(x, props[k], refs, f"{where}.{k}")
    elif t == "array":
        if "minItems" in s and len(v) < s["minItems"] or "maxItems" in s and len(v) > s["maxItems"]:
            raise ValueError(f"{where}: {s.get('minItems', 0)} to {s.get('maxItems', 'any number of')} items")
        for i, x in enumerate(v):
            validate(x, s["items"], refs, f"{where}[{i}]")
    elif t == "string":
        if "minLength" in s and len(v) < s["minLength"] or "maxLength" in s and len(v) > s["maxLength"]:
            raise ValueError(f"{where}: {s.get('minLength', 0)} to {s.get('maxLength', 'any number of')} characters")
    elif t in ("integer", "number"):
        if "minimum" in s and v < s["minimum"] or "maximum" in s and v > s["maximum"]:
            raise ValueError(f"{where}: must be between {s.get('minimum', '-∞')} and {s.get('maximum', '∞')}")


def params_schema(perm):
    """A permission's params as one closed object schema: every param optional (absent = not restricted)."""
    return {"type": "object", "properties": perm.get("params") or {}}


# ---------------- the manifest (ADR 0034 §2) ----------------
TOP_KEYS = {"format", "version", "id", "release", "kind", "title", "description", "permissions", "actions",
            "triggers", "config", "signin", "worker", "files"}


def check_files(files):
    if not isinstance(files, dict) or not files:
        raise ExtError("files: the sha256 of every file the extension ships, as {\"path\": \"sha256:<64 hex>\"}")
    for p, h in files.items():
        parts = p.split("/") if isinstance(p, str) else []
        if not parts or len(p) > 300 or any(not SEGMENT_RE.match(x) for x in parts) or p == "manifest.json":
            raise ExtError(f"files: {str(p)[:80]!r} is not a plain relative path (letters, digits, _ . -; no ..)")
        if not isinstance(h, str) or not HASH_RE.match(h):
            raise ExtError(f"files: {p}: expected \"sha256:\" and 64 lowercase hex digits")


def check_manifest(m, read=None):
    """Check a manifest. read(path) -> bytes reads one of its listed files (for schemas/); None skips $ref files
    (they are then refused as unknown). Returns {"manifest": m, "refs": {path: schema}}."""
    if not isinstance(m, dict) or m.get("format") != FORMAT:
        raise ExtError(f"not a Box Turtle extension (expected \"format\": \"{FORMAT}\")")
    v = m.get("version")
    if type(v) is int and v > CONTRACT:
        raise ExtError(f"made for a newer Box Turtle (extension contract {v}; this one reads {CONTRACT})")
    if v != CONTRACT or type(v) is not int:
        raise ExtError(f"version must be {CONTRACT}")
    _only(m, TOP_KEYS, "manifest")
    eid = m.get("id")
    if not isinstance(eid, str) or not ID_RE.match(eid):
        raise ExtError("id: 2 to 31 characters, lowercase letters, digits and -, starting with a letter")
    if eid in RESERVED:
        raise ExtError(f"id: {eid!r} is a name Box Turtle uses itself; choose another")
    if not isinstance(m.get("release"), str) or not RELEASE_RE.match(m["release"]):
        raise ExtError("release: a version such as 1.0.0")
    kind = m.get("kind")
    if kind not in KINDS:
        raise ExtError("kind: guest (runs inside the turtle) or service (a worker on the host)")
    _text(m.get("title"), "title", 1, 60)
    _text(m.get("description"), "description", 1, 500)
    check_files(m.get("files"))
    files = m["files"]
    refs = {}
    for p in files:
        if p.startswith("schemas/") and p.endswith(".json") and read is not None:
            try:
                refs[p] = json.loads(read(p))
            except (ValueError, UnicodeDecodeError) as e:
                raise ExtError(f"{p}: not valid JSON ({e})")

    def ident(v, where, what):
        if not isinstance(v, str) or not v.startswith(eid + ".") or not NAME_RE.match(v[len(eid) + 1:]):
            raise ExtError(f"{where}: {what} ids are \"{eid}.<name>\" (lowercase letters, digits and _)")
        return v

    if not isinstance(m.get("permissions", []), list):
        raise ExtError("permissions: a list")
    perms = {}
    for i, p in enumerate(m.get("permissions") or []):
        where = f"permissions[{i}]"
        _only(p, {"id", "text", "params", "no_internet"}, where)
        pid = ident(p.get("id"), where, "permission")
        if "no_internet" in p and not isinstance(p["no_internet"], bool):
            raise ExtError(f"{where} no_internet: true or false")
        if pid in perms:
            raise ExtError(f"{where}: {pid} is listed twice")
        _text(p.get("text"), f"{where} text", 1, 200)
        params = p.get("params") or {}
        if not isinstance(params, dict):
            raise ExtError(f"{where} params: an object of name → schema")
        for name, s in params.items():
            if not isinstance(name, str) or not CONFIG_RE.match(name):
                raise ExtError(f"{where} params: bad name {str(name)[:40]!r}")
            check_schema(s, f"{pid} params.{name}", refs)
        perms[pid] = p

    actions = m.get("actions") or []
    triggers = m.get("triggers") or []
    if not isinstance(actions, list) or not isinstance(triggers, list):
        raise ExtError("actions and triggers are lists")
    if not actions and not triggers and not (m.get("kind") == "service" and m.get("signin")):
        raise ExtError("an extension needs at least one action or trigger (a connected service with a sign-in may have neither yet)")
    seen = set()
    for i, a in enumerate(actions):
        where = f"actions[{i}]"
        _only(a, {"id", "title", "description", "effect", "approval", "permission", "input", "output"}, where)
        aid = ident(a.get("id"), where, "action")
        if aid in seen:
            raise ExtError(f"{where}: {aid} is listed twice")
        seen.add(aid)
        _text(a.get("title"), f"{aid} title", 1, 80)
        if "description" in a:
            _text(a["description"], f"{aid} description", 0, 2000)
        if a.get("effect") not in EFFECTS:
            raise ExtError(f"{aid}: effect is read or write")
        if a.get("approval", "none") not in APPROVALS:
            raise ExtError(f"{aid}: approval is none or each_call")
        if a["effect"] == "write" or a.get("approval") == "each_call":
            raise ExtError(f"{aid}: write actions and per-call approval need a later Box Turtle (ADR 0034 §6: "
                           "a write needs approval of each call, which isn't built yet)")
        if kind == "service":
            if a.get("permission") not in perms:
                raise ExtError(f"{aid}: a service's action names one of its declared permissions")
        elif "permission" in a:
            raise ExtError(f"{aid}: a guest tool's actions run inside the turtle and name no permission")
        for k in ("input", "output"):
            if k not in a:
                raise ExtError(f"{aid}: needs an {k} schema")
            check_schema(a[k], f"{aid} {k}", refs)
            if _resolve(a[k], refs).get("type") != "object":
                raise ExtError(f"{aid}: {k} must be an object schema")
    seen = set()
    for i, t in enumerate(triggers):
        where = f"triggers[{i}]"
        if kind == "guest":
            raise ExtError("triggers: only a service can start workflows; a guest tool runs inside a turtle")
        _only(t, {"type", "version", "title", "permission", "filters"}, where)
        ty = t.get("type")
        if not isinstance(ty, str) or not ty.startswith(eid + ".") or not TRIGGER_RE.match(ty[len(eid) + 1:]):
            raise ExtError(f"{where}: type is \"{eid}.<name>\" (dotted lowercase names)")
        if type(t.get("version")) is not int or t["version"] < 1:
            raise ExtError(f"{ty}: version is a whole number, 1 or more")
        if (ty, t["version"]) in seen:
            raise ExtError(f"{ty} version {t['version']} is listed twice")
        seen.add((ty, t["version"]))
        if "title" in t:
            _text(t["title"], f"{ty} title", 1, 80)
        if t.get("permission") not in perms:
            raise ExtError(f"{ty}: names one of the declared permissions")
        filters = t.get("filters") or {}
        if not isinstance(filters, dict):
            raise ExtError(f"{ty}: filters is an object of name → schema")
        for name, s in filters.items():
            if not isinstance(name, str) or not CONFIG_RE.match(name):
                raise ExtError(f"{ty}: bad filter name {str(name)[:40]!r}")
            check_schema(s, f"{ty} filters.{name}", refs)
            if _resolve(s, refs).get("type") in ("object", "array"):
                raise ExtError(f"{ty} filters.{name}: a filter is text, a number, true/false or an enum")
    if m.get("permissions") and kind == "guest":
        raise ExtError("permissions: a guest tool has none; it reaches only what the turtle already reaches")

    cfg = m.get("config") or []
    if not isinstance(cfg, list):
        raise ExtError("config: a list")
    if cfg and kind == "guest":
        raise ExtError("config: a guest tool has no settings on the host")
    names = set()
    for i, c in enumerate(cfg):
        where = f"config[{i}]"
        _only(c, {"name", "type", "text", "default", "secret"}, where)
        n = c.get("name")
        if not isinstance(n, str) or not CONFIG_RE.match(n) or n in names:
            raise ExtError(f"{where}: name is lowercase letters, digits and _, once each")
        names.add(n)
        if c.get("type") not in ("string", "integer", "boolean"):
            raise ExtError(f"{n}: type is string, integer or boolean")
        _text(c.get("text"), f"{n} text", 1, 200)
        if c.get("secret") not in (None, True, False):
            raise ExtError(f"{n}: secret is true or false")
        if c.get("secret"):   # entered on the dashboard, kept in the credentials folder (ADR 0036)
            if c["type"] != "string" or "default" in c:
                raise ExtError(f"{n}: a secret setting is a string, with no default")
            continue
        if "default" in c:
            d = c["default"]
            if {"string": str, "integer": int, "boolean": bool}[c["type"]] is not type(d):
                raise ExtError(f"{n}: the default must be a {c['type']}")
            if SECRET_NAME_RE.search(n) or isinstance(d, str) and SECRET_VALUE_RE.search(d):
                raise ExtError(f"{n}: looks like a secret. Secrets go through the Connections page, never a manifest")

    si = m.get("signin")
    if si is not None:   # ADR 0036: the worker signs in to its service; the host does the browser round trip
        if kind != "service":
            raise ExtError("signin: only a connected service signs in to an account")
        _only(si, {"title", "account", "needs"}, "signin")
        _text(si.get("title"), "signin title", 1, 60)
        _text(si.get("account"), "signin account", 1, 80)
        needs = si.get("needs", [])
        if not isinstance(needs, list) or len(set(map(str, needs))) != len(needs) or any(x not in names for x in needs):
            raise ExtError("signin needs: a list of config names it declares, once each")

    w = m.get("worker")
    if kind == "service":
        _only(w, {"command", "python"}, "worker")
        cmd = w.get("command")
        if not isinstance(cmd, list) or not 0 < len(cmd) <= 20 or any(
                not isinstance(x, str) or not 0 < len(x) <= 500 or CONTROL_RE.search(x) or "\n" in x for x in cmd):
            raise ExtError("worker command: a list of 1 to 20 arguments, the first the program")
        if "python" in w:
            mm = re.match(r"^>=3\.(\d{1,2})$", str(w["python"]))
            if not mm:
                raise ExtError("worker python: \">=3.N\"")
            if sys.version_info < (3, int(mm.group(1))):
                raise ExtError(f"worker: needs Python {w['python'][2:]} or newer; this host has {sys.version.split()[0]}")
    elif w is not None:
        raise ExtError("worker: only a service has a worker; a guest tool runs inside the turtle")
    if kind == "guest" and not ("guest/index.ts" in files or "guest/package.json" in files):
        raise ExtError("a guest tool ships guest/index.ts (or guest/package.json naming its Pi extension)")
    return {"manifest": m, "refs": refs}


# ---------------- state, snapshots, install ----------------
def _lock():
    os.makedirs(EXT_HOME, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(EXT_HOME, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    return fd


def state():
    """{id: {"release", "enabled", "installed"}}: read fresh every time, so a disable from the command line reaches
    the running supervisor's next check at once."""
    try:
        with open(STATE) as fh:
            s = json.load(fh)
        return s if isinstance(s, dict) else {}
    except FileNotFoundError:
        return {}


def _save(s):
    fd, tmp = tempfile.mkstemp(dir=EXT_HOME, prefix=".state-")
    with os.fdopen(fd, "w") as fh:
        json.dump(s, fh, indent=1, sort_keys=True)
    os.replace(tmp, STATE)


def snapshot_dir(eid, release):
    return os.path.join(EXT_HOME, eid, release)


_CACHE = {}


def load(eid, release=None):
    """The checked manifest of an installed release (its live one by default), or None. Snapshots never change, so
    each is read once."""
    if not isinstance(eid, str) or not ID_RE.match(eid):
        return None
    release = release or (state().get(eid) or {}).get("release")
    if not release:
        return None
    key = (eid, release)
    if key not in _CACHE:
        d = snapshot_dir(eid, release)
        try:
            with open(os.path.join(d, "manifest.json"), "rb") as fh:
                m = json.loads(fh.read())
            _CACHE[key] = check_manifest(m, lambda p: open(os.path.join(d, p), "rb").read())
        except (OSError, ValueError, ExtError):
            return None
    return _CACHE[key]


def enabled(eid):
    st = state().get(eid)
    return bool(st and st.get("enabled"))


def _sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for b in iter(lambda: fh.read(1 << 20), b""):
            h.update(b)
    return "sha256:" + h.hexdigest()


def read_folder(folder):
    """Check an extension folder: its manifest, that every listed file is there as a regular file with its hash, and
    that nothing else is (hidden files and folders such as .git are ignored)."""
    folder = os.path.realpath(folder)
    mpath = os.path.join(folder, "manifest.json")
    try:
        with open(mpath, "rb") as fh:
            raw = json.loads(fh.read())
    except FileNotFoundError:
        raise ExtError(f"no manifest.json in {folder}")
    except ValueError as e:
        raise ExtError(f"manifest.json is not valid JSON ({e})")
    if isinstance(raw, dict) and isinstance(raw.get("files"), dict):
        check_files(raw["files"])
        for p, want in raw["files"].items():
            fp = os.path.join(folder, p)
            if os.path.islink(fp) or not os.path.isfile(fp) or any(
                    os.path.islink(os.path.join(folder, *p.split("/")[:i])) for i in range(1, p.count("/") + 1)):
                raise ExtError(f"{p}: listed in files but not a regular file in the folder (links are refused)")
            if _sha(fp) != want:
                raise ExtError(f"{p}: its sha256 doesn't match the manifest")
    checked = check_manifest(raw, lambda p: open(os.path.join(folder, p), "rb").read())
    listed = set(raw["files"]) | {"manifest.json"}
    for root, dirs, fnames in os.walk(folder):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for f in fnames:
            if f.startswith("."):
                continue
            rel = os.path.relpath(os.path.join(root, f), folder).replace(os.sep, "/")
            if rel not in listed:
                raise ExtError(f"{rel}: in the folder but not in the manifest's files (add its sha256, or remove it)")
    for p in listed:
        base = p.rsplit("/", 1)[-1]
        if p.startswith("node_modules/") or "/node_modules/" in p:
            raise ExtError(f"{p}: node_modules isn't shipped; packages are installed on the host from a lockfile (#80)")
        if base in ("package-lock.json", "requirements.txt", "pyproject.toml", "Pipfile", "poetry.lock") or base.startswith("requirements"):
            raise ExtError(f"{p}: installing packages for an extension isn't supported yet (guest packages come with "
                           "#80; a worker uses the Python standard library for now)")
        if base == "package.json":
            try:
                pj = json.loads(open(os.path.join(folder, p), "rb").read() or b"{}")
            except ValueError:
                raise ExtError(f"{p}: not valid JSON")
            if isinstance(pj, dict) and (pj.get("dependencies") or pj.get("optionalDependencies")):
                raise ExtError(f"{p}: has dependencies; installing packages isn't supported yet (#80)")
    return checked


def widening(old, new):
    """What an update adds that existing grants would otherwise cover, or that the owner hasn't seen: new permissions,
    new actions, read → write, no approval → each_call. Empty when nothing widens."""
    o, n = old["manifest"], new["manifest"]
    out = []
    oper = {p["id"] for p in o.get("permissions") or []}
    out += [f"new permission {p['id']}: {p['text']}" for p in n.get("permissions") or [] if p["id"] not in oper]
    ocut = {p["id"] for p in o.get("permissions") or [] if p.get("no_internet")}   # #94: losing the cut gives turtles the internet
    out += [f"{p['id']} no longer keeps turtles off the internet" for p in n.get("permissions") or []
            if p["id"] in ocut and not p.get("no_internet")]
    oact = {a["id"]: a for a in o.get("actions") or []}
    for a in n.get("actions") or []:
        b = oact.get(a["id"])
        if b is None:
            out.append(f"new action {a['id']} ({a['title']})")
        else:
            if b["effect"] == "read" and a["effect"] == "write":
                out.append(f"{a['id']} now writes")
            if b.get("approval", "none") == "each_call" and a.get("approval", "none") == "none":
                out.append(f"{a['id']} no longer asks for approval of each call")
            if a.get("permission") != b.get("permission"):
                out.append(f"{a['id']} now needs {a.get('permission')}")
    otr = {(t["type"], t["version"]) for t in o.get("triggers") or []}
    out += [f"new trigger {t['type']} v{t['version']}" for t in n.get("triggers") or [] if (t["type"], t["version"]) not in otr]
    return out


def install(folder, approve=False):
    """Install or update from a folder. Returns {"id", "release", "action": "installed" | "updated" | "unchanged",
    "widening": [...], "worker": note}. A fresh install starts disabled: installing grants nothing (ADR 0034 §4)."""
    checked = read_folder(folder)
    m = checked["manifest"]
    eid, rel = m["id"], m["release"]
    fd = _lock()
    try:
        st = state()
        cur = st.get(eid)
        if cur is None and os.path.exists(os.path.join(BT_HOME, eid)) and not os.path.exists(os.path.join(BT_HOME, eid, MARK)):
            raise ExtError(f"id: ~/.local/share/box-turtle/{eid} already exists and isn't an extension's; choose another id")
        dest = snapshot_dir(eid, rel)
        if cur and cur["release"] == rel:
            old = load(eid, rel)
            if old and old["manifest"]["files"] == m["files"]:
                return {"id": eid, "release": rel, "action": "unchanged", "widening": []}
            raise ExtError(f"release {rel} is already installed with different files; a changed extension needs a new release")
        wider = []
        if cur:
            old = load(eid, cur["release"])
            if old is None:
                raise ExtError(f"the installed release {cur['release']} can't be read; remove {eid} first")
            if old["manifest"]["kind"] != m["kind"]:
                raise ExtError(f"kind: {eid} is a {old['manifest']['kind']}; an update can't change that")
            wider = widening(old, checked)
            if wider and not approve:
                raise ExtError("this update widens what turtles granted it could do. Review, then run again with "
                               "--approve:\n  - " + "\n  - ".join(wider))
        stage = tempfile.mkdtemp(dir=EXT_HOME, prefix=f".stage-{eid}-")
        try:
            for p in list(m["files"]) + ["manifest.json"]:
                os.makedirs(os.path.dirname(os.path.join(stage, p)), exist_ok=True)
                shutil.copyfile(os.path.join(os.path.realpath(folder), p), os.path.join(stage, p))
            for p, want in m["files"].items():   # check the copy, not just the folder it came from
                if _sha(os.path.join(stage, p)) != want:
                    raise ExtError(f"{p}: changed while it was being installed")
            for root, dirs, fnames in os.walk(stage):
                for f in fnames:
                    os.chmod(os.path.join(root, f), 0o400)
                for d in dirs:
                    os.chmod(os.path.join(root, d), 0o500)
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
            if os.path.exists(dest):   # a leftover of a removed install of this release
                _rmtree(dest)
            os.rename(stage, dest)
            os.chmod(dest, 0o500)
        except BaseException:
            _rmtree(stage)
            raise
        was = cur["release"] if cur else None
        st[eid] = {"release": rel, "enabled": bool(cur and cur.get("enabled")), "installed": int(time.time())}
        _save(st)
        note = None
        if m["kind"] == "service":
            note = write_unit(eid)
            if st[eid]["enabled"]:
                note = unit_ctl("restart", eid) or note
        if was:
            _rmtree(snapshot_dir(eid, was))
        return {"id": eid, "release": rel, "action": "updated" if cur else "installed", "widening": wider,
                "from": was, "worker": note}
    finally:
        os.close(fd)


def _rmtree(d):
    if not os.path.exists(d):
        return
    for root, dirs, _ in os.walk(d):   # snapshots are read-only; make them deletable first
        os.chmod(root, 0o700)
        for x in dirs:
            os.chmod(os.path.join(root, x), 0o700)
    shutil.rmtree(d, ignore_errors=True)


def set_enabled(eid, on):
    """Enable or disable. Disabling refuses every later call from running turtles at once (the supervisor reads this
    state on each call) and stops the worker. Returns {"id", "enabled", "worker": note or None}."""
    fd = _lock()
    try:
        st = state()
        if eid not in st:
            raise ExtError(f"{eid} is not installed")
        st[eid]["enabled"] = bool(on)
        _save(st)
    finally:
        os.close(fd)
    ld = load(eid)
    note = None
    if ld and ld["manifest"]["kind"] == "service":
        if on:
            for d in (os.path.join(BT_HOME, eid), os.path.join(CRED_HOME, eid)):
                os.makedirs(d, mode=0o700, exist_ok=True)
            os.close(os.open(os.path.join(BT_HOME, eid, MARK), os.O_WRONLY | os.O_CREAT, 0o600))
            note = write_unit(eid)
            note = unit_ctl("start", eid) or note
        else:
            note = unit_ctl("stop", eid)
    return {"id": eid, "enabled": bool(on), "worker": note}


def remove(eid, forget=False):
    """Disable, then drop the snapshot and the worker's unit. Its data and credentials folders are kept unless forget
    (the owner's "Forget data"): then both go too. The data folder is deleted only if it carries the extension mark."""
    if eid not in state():
        raise ExtError(f"{eid} is not installed")
    set_enabled(eid, False)
    fd = _lock()
    try:
        st = state()
        st.pop(eid, None)
        _save(st)
        _rmtree(os.path.join(EXT_HOME, eid))
    finally:
        os.close(fd)
    unit = os.path.join(UNIT_DIR, f"bt-ext-{eid}.service")
    if os.path.exists(unit):
        os.unlink(unit)
        unit_ctl("daemon-reload", None)
    forgot = False
    if forget:
        data = os.path.join(BT_HOME, eid)
        if os.path.exists(os.path.join(data, MARK)):
            shutil.rmtree(data, ignore_errors=True)
            forgot = True
        cred = os.path.join(CRED_HOME, eid)
        if os.path.isdir(cred):
            shutil.rmtree(cred, ignore_errors=True)
            forgot = True
    return {"id": eid, "removed": True, "forgot": forgot}


# ---------------- workers: systemd --user units ----------------
def socket_path(eid):
    return os.path.join(SOCK_DIR, f"{eid}.sock")


def _sd_quote(arg):
    """One ExecStart argument, quoted for systemd: \\ and " escaped, % and $ doubled."""
    return '"' + arg.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$") + '"'


def unit_text(eid):
    ld = load(eid)
    m = ld["manifest"]
    snap = snapshot_dir(eid, m["release"])
    cmd = list(m["worker"]["command"])
    if "/" in cmd[0] and not cmd[0].startswith("/"):
        cmd[0] = os.path.join(snap, cmd[0])
    env = {"BT_EXT_ID": eid, "BT_EXT_RELEASE": m["release"], "BT_EXT_SOCKET": socket_path(eid),
           "BT_EXT_DATA": os.path.join(BT_HOME, eid), "BT_EXT_CREDENTIALS": os.path.join(CRED_HOME, eid)}
    return ("# Box Turtle extension worker. Written by the host supervisor from the extension's manifest (ADR 0034);\n"
            "# changes here are overwritten. Logs: journalctl --user-unit bt-ext-" + eid + "\n"
            f"[Unit]\nDescription=Box Turtle extension: {m['title']}\n\n"
            f"[Service]\nType=simple\nWorkingDirectory={snap.replace('%', '%%')}\n"   # a path as-is: systemd refuses quotes here
            + "".join(f"Environment={_sd_quote(f'{k}={v}')}\n" for k, v in env.items())
            + f"ExecStartPre=/usr/bin/mkdir -p -m 700 {_sd_quote(SOCK_DIR)}\n"
            + "ExecStart=" + " ".join(_sd_quote(x) for x in cmd) + "\n"
            "Restart=on-failure\nRestartSec=5\n")


def write_unit(eid):
    """Write the worker's unit if it changed. Returns a note when systemd couldn't be told, else None."""
    os.makedirs(UNIT_DIR, exist_ok=True)
    path = os.path.join(UNIT_DIR, f"bt-ext-{eid}.service")
    text = unit_text(eid)
    try:
        if open(path).read() == text:
            return None
    except FileNotFoundError:
        pass
    with open(path, "w") as fh:
        fh.write(text)
    return unit_ctl("daemon-reload", None)


def unit_ctl(verb, eid):
    """systemctl --user <verb> [bt-ext-<id>]. Returns None on success, else what went wrong (never raises: the
    state change stands, and the worker's health shows the problem)."""
    argv = [SYSTEMCTL, "--user", verb] + ([f"bt-ext-{eid}.service"] if eid else [])
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"systemctl {verb}: {e}"
    return None if r.returncode == 0 else f"systemctl {verb}: {(r.stderr or r.stdout).strip()[:300]}"


# ---------------- trigger events: a service's outbox (ADR 0034 §7) ----------------
# The worker writes events into <its data folder>/outbox.sqlite:
#   events(id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, version INTEGER, occurred_at INTEGER, ref TEXT, meta TEXT)
#   outbox_state(k TEXT PRIMARY KEY, v INTEGER): "dropped_through" = the highest id it dropped before it was acknowledged
# The supervisor reads a page on central's request, checks each event against the manifest and deletes what central
# has acknowledged. Nothing here logs or returns anything but the declared fields.
OUTBOX = "outbox.sqlite"
EVENTS_PAGE = 100
REF_MAX = 200


def outbox_path(eid):
    return os.path.join(BT_HOME, eid, OUTBOX)


def _outbox(eid):
    import sqlite3
    p = outbox_path(eid)
    if not os.path.isfile(p):
        return None
    db = sqlite3.connect(p, timeout=5, isolation_level=None)
    return db


def _event(m, refs, row):
    """One outbox row as an event, or (None, why). meta keeps only the trigger's declared filter fields, each valid."""
    rid, ty, ver, at, ref, meta = row
    trig = next((t for t in m.get("triggers") or [] if t["type"] == ty and t["version"] == ver), None)
    if not trig:
        return None, "undeclared type"
    if type(at) is not int or at < 0:
        return None, "bad occurred_at"
    if not isinstance(ref, str) or not 0 < len(ref) <= REF_MAX or CONTROL_RE.search(ref):
        return None, "bad ref"
    try:
        raw = json.loads(meta or "{}")
    except ValueError:
        return None, "bad meta"
    if not isinstance(raw, dict):
        return None, "bad meta"
    out = {}
    for name, schema in (trig.get("filters") or {}).items():
        if name in raw:
            try:
                validate(raw[name], schema, refs, f"meta.{name}")
                out[name] = raw[name]
            except ValueError:
                pass
    return {"event_id": rid, "source": m["id"], "type": ty, "version": ver, "occurred_at": at, "ref": ref, "meta": out}, None


def read_events(eid, after=None, ack=None, limit=EVENTS_PAGE):
    """Central's read of a service's outbox. ack: delete events up to that id first. after None: only the newest id
    (a trigger's baseline). Otherwise up to limit events after it, oldest first, with top, more and missed (events
    dropped before central read them). Rows that don't match the manifest are skipped and counted, never returned."""
    ld = load(eid)
    if not ld or ld["manifest"]["kind"] != "service":
        raise ExtError(f"{eid} is not an installed connected service")
    db = _outbox(eid)
    if db is None:
        return {"top": 0, "events": [], "more": False, "missed": False, "rejected": {}}
    try:
        if type(ack) is int and ack > 0:
            db.execute("DELETE FROM events WHERE id <= ?", (ack,))
        top = db.execute("SELECT COALESCE(MAX(id), 0) FROM events").fetchone()[0]
        try:
            dropped = db.execute("SELECT v FROM outbox_state WHERE k = 'dropped_through'").fetchone()
        except Exception:
            dropped = None
        dropped = dropped[0] if dropped and type(dropped[0]) is int else 0
        top = max(top, dropped)
        if after is None:
            return {"top": top, "events": [], "more": False, "missed": False, "rejected": {}}
        rows = db.execute("SELECT id, type, version, occurred_at, ref, meta FROM events WHERE id > ? ORDER BY id LIMIT ?",
                          (after, limit + 1)).fetchall()
    finally:
        db.close()
    more = len(rows) > limit
    events, rejected = [], {}
    for row in rows[:limit]:
        e, why = _event(ld["manifest"], ld["refs"], row)
        if e:
            events.append(e)
        else:
            rejected[why] = rejected.get(why, 0) + 1
    last = rows[:limit][-1][0] if rows else after
    return {"top": top, "last": last, "events": events, "more": more, "missed": dropped > after, "rejected": rejected}


def health(eid):
    """A worker's state for the dashboard: running (unit active and its socket there), starting, stopped or failed."""
    try:
        r = subprocess.run([SYSTEMCTL, "--user", "is-active", f"bt-ext-{eid}.service"], capture_output=True, text=True, timeout=10)
        unit = r.stdout.strip() or "unknown"
    except (OSError, subprocess.TimeoutExpired):
        unit = "unknown"
    sock = os.path.exists(socket_path(eid))
    if unit == "active":
        return "running" if sock else "starting"
    return {"failed": "failed", "activating": "starting"}.get(unit, "stopped")


def public(eid):
    """What central command may see of an installed extension: its manifest's descriptive parts and its state."""
    st = state().get(eid) or {}
    ld = load(eid)
    if not ld:
        return {"id": eid, "release": st.get("release"), "enabled": False, "error": "its snapshot can't be read"}
    m = ld["manifest"]
    return {"id": eid, "release": m["release"], "kind": m["kind"], "title": m["title"], "description": m["description"],
            "enabled": bool(st.get("enabled")), "installed": st.get("installed"),
            "permissions": [{"id": p["id"], "text": p["text"], "params": p.get("params") or {}, "no_internet": bool(p.get("no_internet"))}
                            for p in m.get("permissions") or []],
            "actions": [{"id": a["id"], "title": a["title"], "effect": a["effect"], "approval": a.get("approval", "none"),
                         "permission": a.get("permission")} for a in m.get("actions") or []],
            "triggers": [{"type": t["type"], "version": t["version"], "title": t.get("title"), "permission": t["permission"],
                          "filters": t.get("filters") or {}} for t in m.get("triggers") or []],
            "config": settings_public(m, settings(eid)) if m["kind"] == "service" else [],
            "signin": {**{k: m["signin"][k] for k in ("title", "account")}, "needs": list(m["signin"].get("needs", [])),
                       "missing": missing(m, settings(eid))} if m.get("signin") else None,
            "worker": health(eid) if m["kind"] == "service" else None}


# ---------------- settings and sign-in (ADR 0036) ----------------
SETTINGS = "settings.json"   # in the credentials folder, mode 600: every value the owner entered, secret or not
SETTING_MAX = 4000


def settings_path(eid):
    return os.path.join(CRED_HOME, eid, SETTINGS)


def settings(eid):
    try:
        with open(settings_path(eid)) as fh:
            v = json.load(fh)
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


def settings_public(m, values):
    """The manifest's settings as the dashboard may see them: a secret's value never, only whether it is set."""
    out = []
    for c in m.get("config") or []:
        e = {k: c[k] for k in ("name", "type", "text") if k in c}
        e["secret"] = bool(c.get("secret"))
        e["set"] = c["name"] in values
        if not e["secret"]:
            e["value"] = values.get(c["name"], c.get("default"))
        out.append(e)
    return out


def missing(m, values):
    """The settings sign-in needs that aren't set yet."""
    return [n for n in (m.get("signin") or {}).get("needs", []) if n not in values]


def set_settings(eid, values):
    """Set (or, with null, clear) settings by name; checked against the manifest. Returns the names changed; the
    worker is restarted so it reads them. Values are never logged or returned."""
    ld = load(eid)
    if not ld or ld["manifest"]["kind"] != "service":
        raise ExtError(f"{eid} is not an installed connected service")
    cfg = {c["name"]: c for c in ld["manifest"].get("config") or []}
    if not isinstance(values, dict) or not values:
        raise ExtError("values: an object of setting name -> value (null clears it)")
    cur = settings(eid)
    for n, v in values.items():
        c = cfg.get(n)
        if c is None:
            raise ExtError(f"{str(n)[:40]!r} is not one of {eid}'s settings")
        if v is None:
            cur.pop(n, None)
            continue
        t = {"string": str, "integer": int, "boolean": bool}[c["type"]]
        if type(v) is not t or (t is str and (not 0 < len(v) <= SETTING_MAX or CONTROL_RE.search(v))):
            raise ExtError(f"{n}: expected {'text of 1 to %d characters' % SETTING_MAX if t is str else c['type']}")
        cur[n] = v
    d = os.path.join(CRED_HOME, eid)
    os.makedirs(d, mode=0o700, exist_ok=True)
    tmp = settings_path(eid) + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(cur, fh)
    os.replace(tmp, settings_path(eid))
    note = unit_ctl("restart", eid) if enabled(eid) else None
    return {"changed": sorted(values), "worker": note}


def list_public():
    return [public(e) for e in sorted(state())]
