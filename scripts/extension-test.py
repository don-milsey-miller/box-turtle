#!/usr/bin/env python3
"""extension-test.py: contract tests for a Box Turtle extension (docs/extension-format.md). Python standard library.

    python3 -I scripts/extension-test.py [--hash] FOLDER

FOLDER is an extension's folder (manifest.json, guest/ or worker/, schemas/, tests/contract.json, README.md).
--hash first rewrites the manifest's "files" with the sha256 of every file in the folder (run it after each change).

Nothing is installed on this computer: the test uses throwaway folders, Box Turtle's own host code from this
repository (host/bt-ext.py and host/bt-supervisor.py, the same checks the real host runs) and a stand-in for
systemctl. A connected service's worker is started as a plain process; a guest tool runs in the turtle image
(podman, localhost/bt-turtle-pi-base, built by ./onboard.sh) with a stand-in for Pi.

What it checks:
  every extension   the manifest and files pass the host's checks; it installs; the host refuses broken copies
  a service         each call in tests/contract.json, through the real port-1032 checks; strict arguments; calls
                    without a grant or while disabled; answers match the declared output; paging; a malformed
                    request doesn't stop the worker; the trigger outbox and its events; rechecks; a marker string
                    in the arguments never reaches the worker's log or Box Turtle's
  a guest tool      no tool without a grant; one tool per action, named <id>_<name>, with the action's input;
                    each call's answer matches the declared output; the marker never reaches its console
Exit status 0 when every check passes.
"""
import asyncio, hashlib, importlib.util, json, os, shutil, sqlite3, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.realpath(__file__))
HOST = os.path.join(os.path.dirname(HERE), "host")
IMAGE = "localhost/bt-turtle-pi-base:latest"
MARK = "BT-CONTRACT-MARKER-6f1d2a"
results = []


def check(name, cond, detail=""):
    results.append(bool(cond))
    print(f"  {'PASS' if cond else 'FAIL'}  {name}{': ' + str(detail)[:600] if detail and not cond else ''}", flush=True)
    return bool(cond)


def section(t):
    print(f"\n== {t}", flush=True)


def files_of(folder):
    out = {}
    for root, dirs, names in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "node_modules")
        for n in sorted(names):
            if n.startswith("."):
                continue
            rel = os.path.relpath(os.path.join(root, n), folder).replace(os.sep, "/")
            if rel == "manifest.json":
                continue
            with open(os.path.join(root, n), "rb") as fh:
                out[rel] = "sha256:" + hashlib.sha256(fh.read()).hexdigest()
    return out


def rehash(folder):
    p = os.path.join(folder, "manifest.json")
    with open(p) as fh:
        m = json.load(fh)
    m["files"] = files_of(folder)
    with open(p, "w") as fh:
        json.dump(m, fh, indent=2)
        fh.write("\n")
    print(f"manifest.json: files rewritten ({len(m['files'])} files)")


def has(actual, want):
    """want is part of actual: objects by their listed keys, lists item by item (same length), values equal."""
    if isinstance(want, dict):
        return isinstance(actual, dict) and all(k in actual and has(actual[k], v) for k, v in want.items())
    if isinstance(want, list):
        return isinstance(actual, list) and len(actual) == len(want) and all(has(a, w) for a, w in zip(actual, want))
    return actual == want


def wrong_value(schema):
    """A value of the wrong JSON type for a schema (the host converts nothing, so this must be refused)."""
    t = schema.get("type")
    return {"string": 12345, "integer": "1", "number": "1.5", "boolean": "true", "array": "x", "object": "x"}.get(t, None if t else 12345)


def marked_args(args, schema, refs, ext):
    """args with the marker in a free-text string argument, if the input has one."""
    props = (ext._resolve(schema, refs) or {}).get("properties") or {}
    for k, s in props.items():
        s = ext._resolve(s, refs)
        if s.get("type") == "string" and "enum" not in s:
            room = s.get("maxLength", 10_000) - len(MARK) - 1
            if room < 0:
                continue
            base = str(args.get(k, ""))[:room]
            return {**args, k: (base + " " + MARK).strip()}
    return None


def load_host(tmp):
    os.environ["BT_HOME"] = os.path.join(tmp, "share")
    os.environ["XDG_CONFIG_HOME"] = os.path.join(tmp, "config")
    os.environ["XDG_RUNTIME_DIR"] = os.path.join(tmp, "run")
    os.makedirs(os.environ["XDG_RUNTIME_DIR"], mode=0o700)
    fake = os.path.join(tmp, "systemctl")   # a stand-in: nothing reaches the real systemd
    with open(fake, "w") as fh:
        fh.write('#!/bin/sh\n[ "$2" = is-active ] && echo active\nexit 0\n')
    os.chmod(fake, 0o755)
    os.environ["BT_SYSTEMCTL"] = fake
    spec = importlib.util.spec_from_file_location("btsup", os.path.join(HOST, "bt-supervisor.py"))
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    sup.log = lambda *a: sup.LOG_RING.append(" ".join(str(x) for x in a))   # kept for the marker check, not printed
    return sup, sup.btext


async def call_unix(path, obj=None, raw=None, timeout=30):
    r, w = await asyncio.open_unix_connection(path, limit=64 * 1024 * 1024)
    w.write(raw if raw is not None else json.dumps(obj).encode() + b"\n")
    await w.drain()
    try:
        line = await asyncio.wait_for(r.readline(), timeout)
    except (ConnectionResetError, asyncio.TimeoutError):
        line = b""
    w.close()
    try:
        return json.loads(line) if line else None
    except ValueError:
        return {"unparsable": line[:200].decode(errors="replace")}


# ---------------------------------------------------------------- every extension
def manifest_checks(folder, ext, tmp):
    section("manifest and files")
    try:
        checked = ext.read_folder(folder)
    except ext.ExtError as e:
        check("the host accepts the manifest and its files", False, f"{e}  (after editing a file, run with --hash)")
        return None
    check("the host accepts the manifest and its files", True)
    m = checked["manifest"]
    check("README.md is in the folder and listed", "README.md" in m["files"])
    check("tests/contract.json is in the folder and listed", "tests/contract.json" in m["files"])
    for a in (m.get("actions") or []):
        tool = a["id"].replace(".", "_")
        check(f"{a['id']}: its Pi tool name {tool} is valid for model providers", len(tool) <= 64 and all(c.isalnum() or c in "_-" for c in tool))
    if m["kind"] == "guest":
        check("a guest tool has guest/index.ts (Pi loads it)", "guest/index.ts" in m["files"])
    raw = json.load(open(os.path.join(folder, "manifest.json")))
    rd = lambda p: open(os.path.join(folder, p), "rb").read()

    def refused(change, why):
        x = json.loads(json.dumps(raw))
        change(x)
        try:
            ext.check_manifest(x, rd)
            return check(f"the host refuses a copy with {why}", False, "it was accepted")
        except ext.ExtError:
            return check(f"the host refuses a copy with {why}", True)
    refused(lambda x: x.update(surprise=True), "an unknown field (manifests are closed)")
    if (m.get("actions") or []):
        refused(lambda x: x["actions"][0]["input"].update(pattern="^x"), "a schema keyword outside the subset")
        refused(lambda x: x["actions"][0]["input"].update(additionalProperties=True), "an open input object")
    refused(lambda x: x.update(version=2), "a newer contract version")
    bad = os.path.join(tmp, "tampered")
    shutil.copytree(folder, bad, ignore=shutil.ignore_patterns(".*", "node_modules"))
    with open(os.path.join(bad, "README.md"), "a") as fh:
        fh.write("\nchanged\n")
    try:
        ext.read_folder(bad)
        check("the host refuses a folder whose file doesn't match its hash", False, "it was accepted")
    except ext.ExtError:
        check("the host refuses a folder whose file doesn't match its hash", True)
    try:
        r = ext.install(folder)
        check("it installs (and starts disabled)", r["action"] == "installed" and not ext.enabled(m["id"]), r)
    except ext.ExtError as e:
        check("it installs (and starts disabled)", False, e)
        return None
    try:
        contract = json.load(open(os.path.join(folder, "tests/contract.json")))
    except (OSError, ValueError) as e:
        check("tests/contract.json is valid JSON", False, e)
        return None
    calls = contract.get("calls") or []
    check("tests/contract.json has at least one call for each action", {c.get("action") for c in calls} >= {a["id"] for a in (m.get("actions") or [])},
          sorted({a["id"] for a in (m.get("actions") or [])} - {c.get("action") for c in calls}))
    return checked, contract


# ---------------------------------------------------------------- a connected service
async def service_checks(sup, ext, checked, contract, tmp):
    m, refs = checked["manifest"], checked["refs"]
    eid = m["id"]
    ext.set_enabled(eid, True)   # makes its data and credentials folders, as the real host does
    data = os.path.join(ext.BT_HOME, eid)
    for name, content in (contract.get("data_files") or {}).items():
        p = os.path.join(data, name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as fh:
            fh.write(content if isinstance(content, str) else json.dumps(content))
    if contract.get("settings"):   # what the owner would enter on the dashboard, written by the host's own code
        try:
            ext.set_settings(eid, contract["settings"])
        except ext.ExtError as e:
            check("tests/contract.json's settings match the manifest's config", False, e)
    section("the worker")
    sock = ext.socket_path(eid)
    os.makedirs(os.path.dirname(sock), exist_ok=True)
    logf = os.path.join(tmp, "worker.log")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.path.join(tmp, "home"), "LANG": "C.UTF-8",
           "BT_EXT_SOCKET": sock, "BT_EXT_DATA": data, "BT_EXT_CREDENTIALS": os.path.join(ext.CRED_HOME, eid)}
    os.makedirs(env["HOME"], exist_ok=True)
    fake = await start_provider(contract.get("provider"), ext.snapshot_dir(eid, m["release"]), env, tmp)
    if fake is False:
        return
    proc = subprocess.Popen(m["worker"]["command"], cwd=ext.snapshot_dir(eid, m["release"]), env=env,
                            stdout=open(logf, "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(150):
            if os.path.exists(sock) or proc.poll() is not None:
                break
            await asyncio.sleep(0.1)
        if not check("it starts and creates its socket ($BT_EXT_SOCKET)", os.path.exists(sock), open(logf).read()[-800:]):
            return
        check("its socket is private (mode 600)", (os.stat(sock).st_mode & 0o077) == 0, oct(os.stat(sock).st_mode))

        # The turtle's side: Box Turtle's own port-1032 handler, with a grant table built as a launch builds it
        S = object.__new__(sup.Supervisor)
        S.turtles, S.cap_events, S.signin_states, S.signin_seen = {}, [], {}, {}
        t = sup.Turtle("contract-test-000001", "contract", "interactive", 0, None)
        t.profile_name, t.cap_run = "Contract test", None
        port = os.path.join(tmp, "tv.sock_1032")
        srv = await asyncio.start_unix_server(lambda r, w: S.handle_cap(t, r, w), path=port, limit=sup.CAP_LINE_MAX)
        actions = {a["id"]: a for a in (m.get("actions") or [])}

        def grant(action, params=None):
            perm = actions[action]["permission"]
            caps = [{"extension": eid, "permission": perm, **({"params": params} if params else {})}]
            t.grants, t.cap_ext, _ = sup.grant_table(caps)

        async def via_host(action, args, params=None):
            grant(action, params)
            return await call_unix(port, {"call": os.urandom(6).hex(), "action": action, "args": args})

        async def direct(action, args, params=None):
            perm = actions[action]["permission"]
            return await call_unix(sock, {"call": os.urandom(6).hex(), "action": action, "args": args,
                                          "grant": {"permission": perm, "params": params or {}},
                                          "turtle": {"id": t.id, "name": t.profile_name}, "run": None})

        if not actions:   # a sign-in-only service (#48): nothing for turtles yet
            section("actions (it declares none)")
            r = await call_unix(sock, {"call": "000000000000", "action": f"{eid}.no_such_action", "args": {}})
            check("the worker refuses any action (ok: false), as one JSON line", isinstance(r, dict) and r.get("ok") is False, r)
            r = await call_unix(sock, raw=b"this is not json\n")
            check("the worker answers a malformed request with ok: false, as one JSON line", isinstance(r, dict) and r.get("ok") is False, r)
            check("the worker is still running after that", proc.poll() is None)
        else:
            section("calls (tests/contract.json), through Box Turtle's checks")
            sup.LOG_RING.clear()
            for c in contract.get("calls") or []:
                name, action, args, params, want = c.get("name") or c["action"], c["action"], c.get("args", {}), c.get("params"), c.get("expect") or {"ok": True}
                if action not in actions:
                    check(f"{name}: names a declared action", False, action)
                    continue
                raw = await direct(action, args, params)
                if raw and raw.get("ok") is True:
                    try:
                        ext.validate(raw.get("result"), actions[action]["output"], refs, "result")
                        check(f"{name}: the worker's answer matches the declared output", set(raw) <= {"ok", "result"}, sorted(raw))
                    except ValueError as e:
                        check(f"{name}: the worker's answer matches the declared output", False, e)
                r = await via_host(action, args, params)
                ok = r is not None and r.get("ok") == want.get("ok", True)
                if want.get("ok", True):
                    ok = ok and has(r.get("result"), want.get("result_has", {}))
                else:
                    ok = ok and (want.get("error") is None or r.get("error") == want["error"]) and isinstance(r.get("message"), str)
                check(f"{name}: answers as expected", ok, {"got": r, "want": want})
                # paging: follow next_page while the action takes a page
                pages, inp = 0, ext._resolve(actions[action]["input"], refs)
                seen = set()

                def fresh(res):   # every list in the answer: no item already returned on an earlier page
                    items = [json.dumps(x, sort_keys=True) for v in (res or {}).values() if isinstance(v, list) for x in v]
                    dup = [x for x in items if x in seen]
                    seen.update(items)
                    return dup
                if r and r.get("ok") and isinstance(r.get("result"), dict):
                    fresh(r["result"])
                while r and r.get("ok") and isinstance(r.get("result"), dict) and r["result"].get("next_page") and "page" in (inp.get("properties") or {}) and pages < 50:
                    pages += 1
                    r = await via_host(action, {**args, "page": r["result"]["next_page"]}, params)
                    if not check(f"{name}: page {pages + 1} answers and matches the output", r and r.get("ok"), r):
                        break
                    dup = fresh(r["result"])
                    if not check(f"{name}: page {pages + 1} repeats no item from an earlier page", not dup, dup[:3]):
                        break
                if pages >= 50:
                    check(f"{name}: paging ends (stopped after 50 pages)", False)

            section("strict arguments, grants and refusals")
            for aid, a in actions.items():
                sample = next((c.get("args", {}) for c in contract["calls"] if c["action"] == aid), {})
                r = await via_host(aid, {**sample, "unexpected_argument": 1})
                check(f"{aid}: an argument it doesn't declare is refused (invalid_args)", r and r.get("error") == "invalid_args", r)
                props = ext._resolve(a["input"], refs).get("properties") or {}
                for k, s in list(props.items())[:3]:
                    bad = wrong_value(ext._resolve(s, refs))
                    if bad is not None:
                        r = await via_host(aid, {**sample, k: bad})
                        check(f"{aid}: {k} of the wrong type ({json.dumps(bad)}) is refused, nothing converted", r and r.get("error") == "invalid_args", r)
                t.grants = {}
                r = await call_unix(port, {"call": os.urandom(6).hex(), "action": aid, "args": sample})
                check(f"{aid}: a turtle without a grant is refused (not_granted)", r and r.get("error") == "not_granted", r)
            first = next(iter(actions))
            grant(first)   # granted while enabled, then turned off: the next call is refused
            ext.set_enabled(eid, False)
            r = await call_unix(port, {"call": os.urandom(6).hex(), "action": first, "args": next(c.get("args", {}) for c in contract["calls"] if c["action"] == first)})
            check("while disabled, a granted call is refused (disabled)", r and r.get("error") == "disabled", r)
            ext.set_enabled(eid, True)
            r = await call_unix(sock, raw=b"this is not json\n")
            check("the worker answers a malformed request with ok: false, as one JSON line", isinstance(r, dict) and r.get("ok") is False, r)
            r = await direct(first, {})
            check("the worker refuses missing arguments itself (ok: false), without crashing", isinstance(r, dict) and r.get("ok") is False, r)
            r = await call_unix(sock, {"call": "000000000000", "action": f"{eid}.no_such_action", "args": {}})
            check("the worker refuses an action it doesn't have", isinstance(r, dict) and r.get("ok") is False, r)
            check("the worker is still running after all that", proc.poll() is None)

            section("the marker string stays out of logs")
            sent = 0
            for aid, a in actions.items():
                for c in [c for c in contract["calls"] if c["action"] == aid][:1]:
                    margs = marked_args(c.get("args", {}), a["input"], refs, ext)
                    if margs is not None:
                        await via_host(aid, margs, c.get("params"))
                        await direct(aid, margs, c.get("params"))
                        sent += 1
            if sent:
                await asyncio.sleep(0.5)
                wl = open(logf, errors="replace").read()
                check(f"the worker's log never holds its arguments ({sent} calls carried the marker)", MARK not in wl, wl[-400:])
                check("Box Turtle's log never holds them either", MARK not in "\n".join(sup.LOG_RING))
            else:
                check("no action has a free-text argument to carry the marker (nothing to check)", True)

        if m.get("triggers"):
            section("trigger events (the outbox)")
            ob = os.path.join(data, ext.OUTBOX)
            check("the worker creates its outbox ($BT_EXT_DATA/outbox.sqlite)", os.path.isfile(ob))
            if os.path.isfile(ob):
                db = sqlite3.connect(ob, timeout=5)
                cols = [r[1] for r in db.execute("PRAGMA table_info(events)")]
                check("events has id, type, version, occurred_at, ref, meta", cols[:6] == ["id", "type", "version", "occurred_at", "ref", "meta"], cols)
                check("outbox_state exists (for dropped_through)", db.execute("SELECT 1 FROM sqlite_master WHERE name = 'outbox_state'").fetchone() is not None)
                want = contract.get("events") or []
                got = None
                for _ in range(100):
                    got = ext.read_events(eid, after=0)
                    if all(any(e["type"] == w["type"] and e["version"] == w.get("version", 1) and e["ref"] == w["ref"] for e in got["events"]) for w in want):
                        break
                    await asyncio.sleep(0.1)
                for w in want:
                    e = next((e for e in got["events"] if e["type"] == w["type"] and e["ref"] == w["ref"]), None)
                    check(f"event {w['type']} for {w['ref']} is written, with meta {json.dumps(w.get('meta', {}))}", e is not None and e["meta"] == w.get("meta", {}), got["events"][:5])
                check("every event matches the manifest (none skipped by the host)", not got["rejected"], got["rejected"])
                declared = {(t["type"], t["version"]): set((t.get("filters") or {})) for t in m["triggers"]}
                extra = []
                for ty, ver, meta in db.execute("SELECT type, version, meta FROM events"):
                    try:
                        keys = set(json.loads(meta or "{}"))
                    except ValueError:
                        keys = {"(not JSON)"}
                    extra += [f"{ty}: {k}" for k in keys - declared.get((ty, ver), set())]
                check("the worker writes only declared filter fields in meta (the host would drop the rest)", not extra, extra[:5])
                db.close()
                check("events never hold the marker", MARK not in json.dumps(got))
            for rc in contract.get("recheck") or []:
                r = await S.ext_recheck(eid, rc["type"], rc.get("version", 1), rc["ref"])
                check(f"recheck {rc['ref']}: current is {rc['current']}", r.get("ok") and r.get("current") is rc["current"], r)
        await signin_checks(sup, ext, S, m, contract, sock, logf)
        srv.close()
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()


async def start_provider(spec, cwd, env, tmp):
    """tests/contract.json "provider": a stand-in for the outside service (#48), run from the extension's files on a
    free loopback port (BT_TEST_PORT). Its "env" (BT_ names, http://127.0.0.1:{port} values only) goes to the worker,
    so the worker talks to the stand-in, never to the real service. None without one; False if it couldn't start."""
    if not spec:
        return None
    import re, socket
    ok_env = isinstance(spec.get("env"), dict) and all(re.fullmatch(r"BT_[A-Z0-9_]{1,40}", k) and isinstance(v, str)
                                                       and v.startswith("http://127.0.0.1:{port}") for k, v in spec["env"].items())
    if not check("tests/contract.json's provider: a command, and env of BT_ names pointing at http://127.0.0.1:{port}",
                 isinstance(spec.get("command"), list) and spec["command"] and ok_env, spec):
        return False
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    flog = open(os.path.join(tmp, "provider.log"), "w")
    p = subprocess.Popen(spec["command"], cwd=cwd, env={"PATH": env["PATH"], "LANG": "C.UTF-8", "BT_TEST_PORT": str(port)},
                         stdout=flog, stderr=subprocess.STDOUT)
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), 0.2).close()
            break
        except OSError:
            if p.poll() is not None:
                break
            await asyncio.sleep(0.1)
    if not check("the stand-in provider starts", p.poll() is None, open(flog.name).read()[-400:]):
        return False
    import atexit
    atexit.register(p.terminate)
    env.update({k: v.replace("{port}", str(port)) for k, v in spec["env"].items()})
    return p


async def signin_checks(sup, ext, S, m, contract, sock, logf):
    """ADR 0036: settings and the sign-in round trip, through the host's own ops."""
    eid = m["id"]
    if not m.get("signin"):
        section("sign-in (it declares none)")
        r = await call_unix(sock, {"signin": "status"})
        check("the worker refuses sign-in requests (it has no signin), as one JSON line", isinstance(r, dict) and r.get("ok") is False, r)
        return
    section("sign-in (ADR 0036)")
    code = "contract-code-" + MARK
    want = (contract.get("signin") or {}).get("account")
    sup.LOG_RING.clear()
    r = await S.ext_control("ext_signin_status", {"id": eid})
    check("status answers before any sign-in: signed_out", r.get("ok") and r.get("state") == "signed_out", r)
    miss = ext.missing(m, ext.settings(eid))
    check("tests/contract.json sets every setting the sign-in needs", not miss, miss)
    r = await S.ext_control("ext_signin_start", {"id": eid})
    url = r.get("url", "")
    state = next(iter(S.signin_states), "")
    import urllib.parse as up
    qs = up.parse_qs(up.urlsplit(url).query)
    check("start: the host gets an https address from the worker", r.get("ok") and url.startswith("https://"), r)
    check("... carrying the host's state and its callback address", qs.get("state") == [state]
          and qs.get("redirect_uri") == [f"http://{sup.RELAY[0]}:{sup.RELAY[1]}/connections/ext/callback"], url[:300])
    r = await S.ext_control("ext_signin_finish", {"state": "not-a-state-the-host-issued", "code": code})
    check("finish with a state the host didn't issue is refused by the host", r.get("ok") is False and "expired" in r.get("error", ""), r)
    r = await S.ext_control("ext_signin_finish", {"state": state, "code": code})
    check("finish: the worker exchanges the code and names the account", r.get("ok") and isinstance(r.get("account"), str)
          and (want is None or r["account"] == want), r)
    r2 = await S.ext_control("ext_signin_finish", {"state": state, "code": code})
    check("... and the same state can't be used twice", r2.get("ok") is False, r2)
    r = await S.ext_control("ext_signin_status", {"id": eid})
    check("status: signed_in, with the account", r.get("ok") and r.get("state") == "signed_in" and r.get("account"), r)
    lst = (await S.ext_control("ext_list", {}))["extensions"]
    me = next(e for e in lst if e["id"] == eid)
    secret_vals = [v for k, v in ext.settings(eid).items() if any(c["name"] == k and c.get("secret") for c in m.get("config") or [])]
    check("the dashboard's list shows which settings are set, never a secret's value", all("value" not in c for c in me["config"] if c["secret"])
          and not any(v in json.dumps(me) for v in secret_vals), me["config"])
    bad = []
    for dp, _, names in os.walk(os.path.join(ext.CRED_HOME, eid)):
        bad += [n for n in names if os.stat(os.path.join(dp, n)).st_mode & 0o077]
    check("everything in its credentials folder is private to the owner (no group or other access)", not bad, bad)
    await asyncio.sleep(0.3)
    wl = open(logf, errors="replace").read()
    leak = [s for s in [code] + secret_vals if s in wl or s in "\n".join(sup.LOG_RING)]
    check("the code and secret settings never reach the worker's log or Box Turtle's", not leak, [x[:12] + "…" for x in leak])
    found = [x for x in sup.extension_secrets() if any(v.encode() == x for v in secret_vals)]
    check("the backup secret scan knows its secret settings", len(found) >= len(secret_vals) > 0 or not secret_vals, len(found))
    r = await S.ext_control("ext_sign_out", {"id": eid})
    check("sign out: signed_out", r.get("ok") and r.get("state") == "signed_out", r)
    r = await S.ext_control("ext_signin_status", {"id": eid})
    check("... and status agrees", r.get("ok") and r.get("state") == "signed_out", r)


# ---------------------------------------------------------------- a guest tool
RUNNER = r"""
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
const out = { console: [] };
for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = (...a) => out.console.push(a.map(String).join(" "));
const X = "/agent/extensions";
mkdirSync(X, { recursive: true });
const m = JSON.parse(process.env.MANIFEST), calls = JSON.parse(process.env.CALLS);
const grants = (actions) => actions === null ? rmSync(`${X}/grants.json`, { force: true })
  : writeFileSync(`${X}/grants.json`, JSON.stringify({ version: 1, actions }));
let n = 0;
const load = async () => (await import(`/ext/guest/index.ts?v=${++n}`)).default;
const tools = async () => { const t = []; (await load())({ registerTool: (x) => t.push(x), on: () => {} }); return t; };
const entries = m.actions.map((a) => ({ id: a.id, tool: a.id.replace(".", "_"), title: a.title, via: "guest" }));
grants(null); out.none = (await tools()).map((t) => t.name);
grants([{ id: "other.thing", tool: "other_thing", via: "guest" }]); out.other = (await tools()).map((t) => t.name);
grants(entries);
const t = await tools();
out.tools = t.map((x) => ({ name: x.name, parameters: x.parameters, description: x.description }));
out.calls = [];
for (const c of calls) {
  const tool = t.find((x) => x.name === c.action.replace(".", "_"));
  if (!tool) { out.calls.push({ error: "no tool" }); continue; }
  try {
    const r = await tool.execute("contract", c.args);
    const text = r && r.content && r.content[0] && r.content[0].text;
    let result; try { result = JSON.parse(text); } catch { result = undefined; }
    out.calls.push({ text, result });
  } catch (e) { out.calls.push({ error: String(e && e.message || e) }); }
}
process.stdout.write("\n@@RESULT@@" + JSON.stringify(out) + "\n");
"""


def guest_checks(ext, checked, contract, folder, tmp):
    m, refs = checked["manifest"], checked["refs"]
    section("the guest tool, in the turtle image")
    if not shutil.which("podman") or subprocess.run(["podman", "image", "exists", IMAGE]).returncode != 0:
        check(f"the turtle image {IMAGE} is here (./onboard.sh builds it)", False)
        return
    copy = os.path.join(tmp, "guest-copy")   # a copy, so the extension's own files never get a new SELinux label
    shutil.copytree(folder, copy, ignore=shutil.ignore_patterns(".*", "node_modules"))
    runner = os.path.join(tmp, "runner.mjs")
    with open(runner, "w") as fh:
        fh.write(RUNNER)
    calls = list(contract.get("calls") or [])
    marked = []
    for a in (m.get("actions") or []):
        c = next((c for c in calls if c["action"] == a["id"]), None)
        margs = c and marked_args(c.get("args", {}), a["input"], refs, ext)
        if margs is not None:
            marked.append({"action": a["id"], "args": margs, "marker": True})
    p = subprocess.run(["podman", "run", "--rm", "--network", "none", "-e", "MANIFEST=" + json.dumps(m),
                        "-e", "CALLS=" + json.dumps(calls + marked), "-v", f"{copy}:/ext:ro,Z", "-v", f"{runner}:/t/runner.mjs:ro,Z",
                        IMAGE, "node", "--experimental-strip-types", "--no-warnings", "/t/runner.mjs"],
                       capture_output=True, text=True, timeout=300)
    if "@@RESULT@@" not in p.stdout:
        check("the tool loads in the turtle's Node", False, (p.stdout + p.stderr)[-800:])
        return
    out = json.loads(p.stdout.split("@@RESULT@@", 1)[1])
    check("no grants.json: no tool", out["none"] == [], out["none"])
    check("grants.json without its actions (a narrowed step): no tool", out["other"] == [], out["other"])
    names = [t["name"] for t in out["tools"]]
    want = [a["id"].replace(".", "_") for a in (m.get("actions") or [])]
    check("granted: one tool per action, named <id>_<name>", sorted(names) == sorted(want), names)
    for a in (m.get("actions") or []):
        tool = next((t for t in out["tools"] if t["name"] == a["id"].replace(".", "_")), None)
        if not tool:
            continue
        inp = ext._resolve(a["input"], refs)
        tp = tool["parameters"] or {}
        check(f"{a['id']}: the tool's parameters are the action's input (same properties and required)",
              set((tp.get("properties") or {})) == set((inp.get("properties") or {})) and set(tp.get("required") or []) == set(inp.get("required") or []), tp)
        check(f"{a['id']}: the tool has a description for the model", isinstance(tool.get("description"), str) and len(tool["description"]) >= 10)
    by_action = {a["id"]: a for a in (m.get("actions") or [])}
    for c, r in zip(calls, out["calls"]):
        name, want = c.get("name") or c["action"], c.get("expect") or {"ok": True}
        if "error" in r:
            check(f"{name}: runs", False, r["error"])
            continue
        try:
            ext.validate(r["result"], by_action[c["action"]]["output"], refs, "result")
            check(f"{name}: the answer is JSON text matching the declared output", True)
        except (ValueError, KeyError) as e:
            check(f"{name}: the answer is JSON text matching the declared output", False, f"{e}: {str(r.get('text'))[:200]}")
            continue
        check(f"{name}: answers as expected", has(r["result"], want.get("result_has", {})), {"got": r["result"], "want": want})
    if marked:
        check(f"its console never holds its arguments ({len(marked)} calls carried the marker)", MARK not in json.dumps(out["console"]) and MARK not in p.stderr,
              out["console"][-3:])


def main():
    args = [a for a in sys.argv[1:]]
    do_hash = "--hash" in args
    args = [a for a in args if a != "--hash"]
    if len(args) != 1 or not os.path.isdir(args[0]):
        print(__doc__)
        sys.exit(2)
    folder = os.path.realpath(args[0])
    if do_hash:
        rehash(folder)
    tmp = tempfile.mkdtemp(prefix="bt-ext-contract-")
    try:
        sup, ext = load_host(tmp)
        got = manifest_checks(folder, ext, tmp)
        if got:
            checked, contract = got
            if checked["manifest"]["kind"] == "service":
                asyncio.run(service_checks(sup, ext, checked, contract, tmp))
            else:
                guest_checks(ext, checked, contract, folder, tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    failed = results.count(False)
    print(f"\n{len(results) - failed}/{len(results)} passed" + ("" if not failed else f" ({failed} failed)"))
    sys.exit(1 if failed or not results else 0)


if __name__ == "__main__":
    main()
