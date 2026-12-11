#!/usr/bin/env python3
"""bt-cred.py: host-side credential store for Pi sign-ins.

The host keeps the refresh token; VMs get only a short-lived access token. Only this tool renews tokens
(under a lock), because OpenAI issues a new refresh token on every renewal and the old one stops working.

  python3 -I bt-cred.py status                 # what is stored and when it expires (never prints secrets); exit 1 if nothing
  python3 -I bt-cred.py import FILE            # store a Pi auth.json (from a sign-in VM)
  python3 -I bt-cred.py remove                 # forget the sign-in on this computer (disconnect)
  python3 -I bt-cred.py issue OUT [MINUTES]    # write a VM auth.json valid for at least MINUTES (default 45),
                                               # renewing first if needed; refresh tokens are left out

Store: $XDG_CONFIG_HOME/box-turtle/credentials/pi-auth.json (default ~/.config/...), mode 600, previous copy .bak.
Supports Pi's "OpenAI (ChatGPT subscription)" sign-in (provider id "openai"). Other providers are passed through
unchanged and are not renewed here.
"""
import fcntl, json, os, sys, tempfile, time, urllib.error, urllib.parse, urllib.request

STORE_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "box-turtle", "credentials")
STORE = os.path.join(STORE_DIR, "pi-auth.json")
# Values from Pi 1.8.0 pi-ai/dist/auth/oauth/openai-chatgpt.js
OPENAI_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token"
OPENAI_RESOURCE = "https://api.openai.com/v1"
DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct"
EXPIRY_MARGIN_MS = 3 * 60 * 1000


class CredError(Exception):
    """A credential problem; .code is the CLI exit code (3 = no sign-in stored, 4 = sign-in rejected)."""
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def die(msg, code=1):
    raise CredError(msg, code)


def valid(d):
    """At least one credential; every OAuth credential has access, refresh and expiry."""
    if not isinstance(d, dict) or not d:
        return False
    for c in d.values():
        if not isinstance(c, dict):
            return False
        if c.get("type") == "oauth" and not (c.get("access") and c.get("refresh") and isinstance(c.get("expires"), int)):
            return False
    return True


def load_store():
    try:
        with open(STORE) as f:
            d = json.load(f)
    except FileNotFoundError:
        die("no sign-in stored yet. Sign in on the dashboard's Connections page.", 3)
    if not valid(d):
        die(f"{STORE} is not a usable sign-in. Restore {STORE}.bak or sign in again.")
    return d


def save_store(d):
    """Atomic replace, mode 600, keep the previous version as .bak."""
    if not valid(d):
        die("refusing to store an incomplete sign-in")
    os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
    os.chmod(STORE_DIR, 0o700)
    fd, tmp = tempfile.mkstemp(dir=STORE_DIR, prefix=".pi-auth.", suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        json.dump(d, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    if os.path.exists(STORE):
        os.replace(STORE, STORE + ".bak")
    os.replace(tmp, STORE)


def describe(d):
    for name, c in d.items():
        e = c.get("expires")
        left = (e / 1000 - time.time()) / 60 if isinstance(e, int) else None
        when = "" if left is None else (f", access token valid {left:.0f} more min" if left > 0 else ", access token expired (renews at next launch)")
        print(f"  {name}: {c.get('type')}{when}")


def renew_openai(c):
    body = urllib.parse.urlencode({
        "grant_type": "refresh_token",
        "client_id": c["clientId"],
        "refresh_token": c["refresh"],
        "resource": OPENAI_RESOURCE,
    }).encode()
    req = urllib.request.Request(OPENAI_TOKEN_URL, data=body, method="POST", headers={
        "accept": "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "box-turtle-bt-cred",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            t = json.load(r)
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        if e.code in (400, 401):
            die(f"OpenAI refused to renew the sign-in ({e.code}): {detail}\n"
                "Sign in again on the dashboard's Connections page.", 4)
        die(f"renewal failed ({e.code}): {detail}")
    except (urllib.error.URLError, TimeoutError) as e:
        die(f"could not reach {OPENAI_TOKEN_URL}: {e}")
    for k in ("access_token", "refresh_token", "scope"):
        if not isinstance(t.get(k), str) or not t[k].strip():
            die(f"renewal response is missing {k}")
    if not isinstance(t.get("expires_in"), (int, float)) or t["expires_in"] <= 0:
        die("renewal response has no valid expires_in")
    scopes = t["scope"].split()
    if DIRECT_TOKEN_SCOPE not in scopes:
        die(f"renewal response lacks the {DIRECT_TOKEN_SCOPE} scope")
    return {**c, "access": t["access_token"], "refresh": t["refresh_token"],
            "expires": int(time.time() * 1000 + t["expires_in"] * 1000 - EXPIRY_MARGIN_MS), "scopes": scopes}


def status_info():
    """Summary for other programs (no secret values): {'stored': bool, 'providers': [{name, type, minutes_left}]}."""
    if not os.path.exists(STORE):
        return {"stored": False, "providers": []}
    d = load_store()
    out = []
    for name, c in d.items():
        e = c.get("expires")
        out.append({"name": name, "type": c.get("type"),
                    "minutes_left": round((e / 1000 - time.time()) / 60) if isinstance(e, int) else None})
    return {"stored": True, "providers": out}


def remove():
    """Forget the sign-in on this host (the store and its backup). Running turtles keep their current access token
    until it expires (under an hour); no new ones are issued."""
    with lock():
        n = 0
        for p in (STORE, STORE + ".bak"):
            try:
                os.unlink(p)
                n += 1
            except FileNotFoundError:
                pass
    return n > 0


def cmd_status():
    if not os.path.exists(STORE):
        print(f"No sign-in stored ({STORE}).")
        sys.exit(1)   # onboarding relies on this: exit status 0 only when a sign-in is stored
    print(f"Stored sign-in: {STORE}")
    describe(load_store())


def cmd_import(path):
    with open(path) as f:
        try:
            d = json.load(f)
        except json.JSONDecodeError:
            die("not valid JSON")
    if not valid(d):
        die("not a complete Pi sign-in (missing access/refresh token)")
    with lock():
        save_store(d)
    print(f"Sign-in stored in {STORE}")
    describe(d)


def lock():
    os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
    f = open(os.path.join(STORE_DIR, ".lock"), "w")

    class L:
        def __enter__(self):
            fcntl.flock(f, fcntl.LOCK_EX)  # renewals are serialized; waits for another launch to finish
        def __exit__(self, *a):
            fcntl.flock(f, fcntl.LOCK_UN)
    return L()


def cmd_issue(out, minutes):
    need_ms = minutes * 60 * 1000
    with lock():
        d = load_store()
        changed = False
        for name, c in d.items():
            if c.get("type") != "oauth" or c.get("expires", 0) - time.time() * 1000 >= need_ms:
                continue
            if name == "openai" and c.get("clientId"):
                d[name] = renew_openai(c)
                changed = True
            else:
                print(f"bt-cred: warning: cannot renew '{name}' on the host; passing it as is", file=sys.stderr)
        if changed:
            save_store(d)  # save the rotated refresh token before anything else can fail
            print("Renewed the access token on the host.")
    # The VM copy has no refresh tokens: VMs can use the access token but can never renew or rotate it.
    vm = {name: ({**c, "refresh": ""} if c.get("type") == "oauth" else c) for name, c in d.items()}
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(vm, f)
    describe(d)


def main(argv):
    os.umask(0o077)
    if len(argv) >= 1 and argv[0] == "status":
        cmd_status()
    elif argv == ["remove"]:
        print("Sign-in removed from this computer." if remove() else "No sign-in was stored.")
    elif len(argv) == 2 and argv[0] == "import":
        cmd_import(argv[1])
    elif len(argv) in (2, 3) and argv[0] == "issue":
        cmd_issue(argv[1], int(argv[2]) if len(argv) == 3 else 45)
    else:
        die(__doc__.strip().split("\n\n")[2], 2)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except CredError as e:
        print(f"bt-cred: {e}", file=sys.stderr)
        sys.exit(e.code)
