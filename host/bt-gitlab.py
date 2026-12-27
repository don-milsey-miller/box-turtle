#!/usr/bin/env python3
"""bt-gitlab.py: the GitLab CE connection and the host proxy for turtles. See dev ADR 0045.

The owner gives Box Turtle one GitLab address, an optional private CA, an optional IP to connect to, and one setup
token: a personal access token with the api scope, best from a group Owner. Box Turtle uses the setup token only to
make, rotate and revoke project access tokens: for each project a profile is approved for, a turtle token
(Developer) and a merger token (Maintainer). No token leaves the host. A turtle reaches GitLab only through the proxy
below, which adds the project's turtle token itself and allows only the routes and projects of the turtle's grant.

  python3 -I bt-gitlab.py status        # the connection (tokens are never printed)

Store: $XDG_CONFIG_HOME/box-turtle/credentials/gitlab.json (default ~/.config/...), mode 600.
"""
import asyncio, base64, datetime, fcntl, http.client, json, os, re, socket, ssl, sys, time, urllib.parse

STORE_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "box-turtle", "credentials")
STORE = os.path.join(STORE_DIR, "gitlab.json")
MIN_VERSION = (19, 7)                 # ADR 0045: the version the spike tested
TOKEN_DAYS = 30                       # made tokens last this long, then are rotated
ROTATE_DAYS = 7                       # rotate when this many days or fewer are left
MIN_DAYS = 2                          # a token dated D stops at 00:00 UTC on D: refuse anything sooner than today + 2
PREFIX = "gitlab:"
GUEST_PORT = 11433                    # the guest's 127.0.0.1 port bridged to vsock 1033 (#156)
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
TOKEN_RE = re.compile(r"^[\x21-\x7e]{16,4096}$")
IP_RE = re.compile(r"^(\d{1,3}(\.\d{1,3}){3}|[0-9a-fA-F:]+)$")
ROLES = {"turtle": (30, ["api", "read_repository", "write_repository"]),   # Developer: branches and MRs
         "merger": (40, ["api"])}                                          # Maintainer: merges main (#157)
# #159: the backup token, made only for the backup project (never by sync, never for a turtle's project)
TOKEN_ROLES = {**ROLES, "backup": (40, ["api"])}                    # Maintainer: commits to the default branch
ROLE_NAME = {10: "Guest", 15: "Planner", 20: "Reporter", 30: "Developer", 40: "Maintainer", 50: "Owner"}
TIMEOUT_S = 30
# GitLab token formats (scrubbed from logs, events and reports; dev ADR 0045)
TOKEN_FORMAT = r"\bgl(?:pat|dt|cbt|rtr|rt|ptt|ft|imt|agent|oas|soat|ffct|wt)-[A-Za-z0-9_.-]{16,}"


def log(msg):
    """The journal (the supervisor's stderr); the supervisor may replace this with its own."""
    print(f"bt-gitlab: {msg}", file=sys.stderr, flush=True)


class GitLabError(Exception):
    """A problem the person can act on. kind: unreachable, certificate, auth, refused, invalid, not_connected."""
    def __init__(self, msg, kind="invalid", status=None):
        super().__init__(msg)
        self.kind = kind
        self.status = status


# ---------- store ----------
def _load():
    try:
        with open(STORE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        raise GitLabError(f"{STORE} can't be read ({e}); fix or remove it")


def _save(d):
    os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
    tmp = STORE + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
        json.dump(d, fh, indent=1)
    os.replace(tmp, STORE)


class _Lock:
    def __enter__(self):
        os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
        self.fd = os.open(STORE + ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)

    def __exit__(self, *a):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def today():
    return datetime.datetime.now(datetime.timezone.utc).date()


def _date(s):
    try:
        return datetime.date.fromisoformat(str(s)[:10]) if s else None
    except ValueError:
        return None


# ---------- checks on what the owner gives ----------
def check_url(url):
    """https://host[:port][/relative/root], cleaned. No user, query or fragment."""
    if not isinstance(url, str) or not 0 < len(url.strip()) <= 500 or CONTROL.search(url):
        raise GitLabError("GitLab address: up to 500 characters, like https://gitlab.example.com")
    u = urllib.parse.urlsplit(url.strip())
    if u.scheme != "https" or not u.hostname:
        raise GitLabError("GitLab address: must start with https:// and name a host")
    if u.username or u.password or u.query or u.fragment:
        raise GitLabError("GitLab address: no user name, password, ? or #")
    try:
        u.port
    except ValueError:
        raise GitLabError("GitLab address: bad port")
    path = u.path.rstrip("/")
    if path and not re.match(r"^(/[A-Za-z0-9._~-]+)+$", path):
        raise GitLabError("GitLab address: the part after the host may only be a folder, like /gitlab")
    return urllib.parse.urlunsplit(("https", u.netloc.lower(), path, "", ""))


def check_ca(ca):
    """PEM certificate text, or '' for the system's trusted CAs. Checked by loading it."""
    if not ca:
        return ""
    if not isinstance(ca, str) or len(ca) > 200_000 or "-----BEGIN CERTIFICATE-----" not in ca:
        raise GitLabError("Private CA: paste the CA certificate in PEM form (-----BEGIN CERTIFICATE-----)")
    if "PRIVATE KEY" in ca:
        raise GitLabError("Private CA: that text has a private key in it. Paste only the CA certificate")
    try:
        ssl.create_default_context(cadata=ca)
    except (ssl.SSLError, ValueError) as e:
        raise GitLabError(f"Private CA: it isn't a certificate Box Turtle can use ({e})")
    return ca.strip() + "\n"


def check_ip(ip):
    if not ip:
        return ""
    if not isinstance(ip, str) or not IP_RE.match(ip.strip()):
        raise GitLabError("Connect to IP: an IPv4 or IPv6 address, or leave it empty")
    return ip.strip()


def parse_version(v):
    m = re.match(r"^(\d+)\.(\d+)", str(v or ""))
    return (int(m.group(1)), int(m.group(2))) if m else None


# ---------- talking to GitLab (host side) ----------
def ssl_context(ca):
    """Certificate checks are always on. A private CA replaces the system's list; never skipped."""
    ctx = ssl.create_default_context(cadata=ca) if ca else ssl.create_default_context()
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx


def _target(conf):
    u = urllib.parse.urlsplit(conf["url"])
    return u.hostname, u.port or 443, u.path, conf.get("ip") or u.hostname


def _tls_error(e, host):
    s = str(e)
    if isinstance(e, ssl.SSLCertVerificationError) or "CERTIFICATE_VERIFY_FAILED" in s or "certificate" in s.lower():
        why = getattr(e, "verify_message", "") or s
        return GitLabError(f"GitLab's certificate for {host} was refused ({why}). Box Turtle never skips this check: "
                           "add the right private CA, or fix the certificate on the GitLab server", "certificate")
    return GitLabError(f"can't reach GitLab at {host} ({type(e).__name__}: {e})", "unreachable")


def request(conf, method, path, token, body=None, query=None, headers=None, raw=False):
    """One API call. path is under /api/v4 (or /api/graphql). Returns (status, parsed JSON or None, headers).
    Never follows a redirect. query: a dict or a list of pairs (for repeated keys such as iids[]). raw: the body as
    bytes, not parsed (a file's content)."""
    want_raw = raw
    host, port, root, addr = _target(conf)
    p = root + (path if path.startswith("/api/") else "/api/v4" + path)
    if query:
        p += "?" + urllib.parse.urlencode(query)
    data = json.dumps(body).encode() if body is not None else None
    try:
        sock = socket.create_connection((addr, port), TIMEOUT_S)
        try:
            tls = ssl_context(conf.get("ca") or "").wrap_socket(sock, server_hostname=host)
        except Exception:
            sock.close()
            raise
        c = http.client.HTTPConnection(host, port, timeout=TIMEOUT_S)
        c.sock = tls
        hdrs = {"PRIVATE-TOKEN": token, "User-Agent": "box-turtle", "Accept": "application/json",
                "Host": f"{host}:{port}" if port != 443 else host}
        if data is not None:
            hdrs["Content-Type"] = "application/json"
        for k, v in (headers or {}).items():
            if k.lower() == "if-none-match" and isinstance(v, str) and v and not CONTROL.search(v):
                hdrs["If-None-Match"] = v
        c.request(method, p, body=data, headers=hdrs)
        r = c.getresponse()
        body_raw = r.read()
        c.close()
    except (ssl.SSLError, ssl.CertificateError) as e:
        raise _tls_error(e, host)
    except (OSError, http.client.HTTPException) as e:
        raise _tls_error(e, host) if isinstance(e, ssl.SSLError) else GitLabError(
            f"can't reach GitLab at {host} ({type(e).__name__}: {e})", "unreachable")
    if want_raw:
        return r.status, body_raw, {k.lower(): v for k, v in r.getheaders()}
    try:
        j = json.loads(body_raw) if body_raw else None
    except ValueError:
        j = None
    return r.status, j, {k.lower(): v for k, v in r.getheaders()}


def _ok(conf, method, path, token, body=None, query=None, what="GitLab"):
    st, j, _ = request(conf, method, path, token, body, query)
    if 300 <= st < 400:
        raise GitLabError(f"{what}: GitLab answered with a redirect (HTTP {st}). Use the address GitLab itself "
                          "uses (its external_url)", "invalid", st)
    if st == 401:
        raise GitLabError(f"{what}: GitLab refused the token (401): it's revoked, expired or mistyped", "auth", st)
    if st >= 400:
        msg = (j or {}).get("message") or (j or {}).get("error") if isinstance(j, dict) else None
        raise GitLabError(f"{what}: GitLab answered {st}{': ' + str(msg)[:300] if msg else ''}",
                          "refused" if st in (403, 404, 400) else "invalid", st)
    return j


def enc(path):
    return urllib.parse.quote(path, safe="")


# ---------- the connection ----------
def _check_setup_token(conf, token):
    """The setup token: a person's personal access token with api, at least MIN_DAYS left. Returns its facts."""
    if not isinstance(token, str) or not TOKEN_RE.match(token.strip()):
        raise GitLabError("Setup token: paste the personal access token (no spaces)")
    token = token.strip()
    v = _ok(conf, "GET", "/version", token, what="Checking the version")
    ver = parse_version((v or {}).get("version"))
    if not ver or ver < MIN_VERSION:
        raise GitLabError(f"GitLab {(v or {}).get('version') or '(unknown version)'} is older than "
                          f"{MIN_VERSION[0]}.{MIN_VERSION[1]}, the oldest version Box Turtle supports", "invalid")
    me = _ok(conf, "GET", "/user", token, what="Checking the setup token's user")
    if not isinstance(me, dict) or me.get("bot"):
        raise GitLabError("Setup token: this is a project, group or bot token. Use a personal access token of a "
                          "person who is Owner of the group (or Maintainer of the projects) turtles will use")
    pat = _ok(conf, "GET", "/personal_access_tokens/self", token, what="Checking the setup token")
    if not isinstance(pat, dict) or not pat.get("active", True) or pat.get("revoked"):
        raise GitLabError("Setup token: GitLab says it's revoked or inactive", "auth")
    if pat.get("granular_scopes") or pat.get("granular"):
        raise GitLabError("Setup token: fine-grained tokens aren't supported yet (ADR 0045). Make a classic personal "
                          "access token with the api scope")
    if "api" not in (pat.get("scopes") or []):
        raise GitLabError("Setup token: it needs the api scope, to make and rotate project access tokens")
    exp = _date(pat.get("expires_at"))
    if exp and (exp - today()).days < MIN_DAYS:
        raise GitLabError(f"Setup token: it expires on {exp}, too soon. Give it at least {MIN_DAYS} days; "
                          "Box Turtle rotates it before it runs out")
    prefix = "glpat-"
    try:
        st, s, _ = request(conf, "GET", "/application/settings", token)
        if st == 200 and isinstance(s, dict) and s.get("personal_access_token_prefix"):
            prefix = str(s["personal_access_token_prefix"])[:20]
    except GitLabError:
        pass
    return token, {"version": v.get("version"), "user": me.get("username"), "user_id": me.get("id"),
                   "is_admin": bool(me.get("is_admin")), "expires": str(exp) if exp else None,
                   "token_id": pat.get("id"), "prefix": prefix}


def connect(req):
    """Save the address, CA, IP and setup token. A different address first revokes what Box Turtle made at the old
    one (best effort) and forgets every token, so no old credential is ever sent to the new address."""
    url = check_url(req.get("url"))
    ip = check_ip(req.get("ip") or "")
    with _Lock():
        d = _load()
        changed = bool(d.get("url")) and d["url"] != url
        # no "ca" at all: keep the stored one for the same address; "" removes it
        ca = check_ca(req.get("ca") or "") if req.get("ca") is not None or changed or not d.get("url") else d.get("ca") or ""
        conf = {"url": url, "ca": ca, "ip": ip}
        given = req.get("setup_token")
        if not given and not changed and (d.get("setup") or {}).get("token"):
            given = d["setup"]["token"]         # same address, new CA or IP: check the stored token through them
        token, facts = _check_setup_token(conf, given)   # the new address and token work before anything changes
        notes = []
        if changed:
            notes = _revoke_all(d)              # at the old address, with the old setup token
            d = {}
        d.update(conf)
        d["setup"] = {"token": token, **facts}
        d["prefix"] = facts["prefix"]
        d.setdefault("projects", {})
        d["checked"] = int(time.time())
        d.pop("problem", None)
        _save(d)
    return {"ok": True, "address_changed": changed, "not_revoked": notes, **public(d)}


def disconnect():
    """Revoke every token Box Turtle made (best effort), then forget everything."""
    with _Lock():
        d = _load()
        notes = _revoke_all(d) if d.get("url") else []
        try:
            os.unlink(STORE)
        except FileNotFoundError:
            pass
    return {"ok": True, "not_revoked": notes}


def _revoke_all(d):
    """Revoke every made token at d's address. Returns what couldn't be revoked (never raises)."""
    notes = []
    setup = (d.get("setup") or {}).get("token")
    for pid, p in list((d.get("projects") or {}).items()):
        for role in ROLES:
            t = p.get(role)
            if not t:
                continue
            try:
                if not setup:
                    raise GitLabError("no setup token")
                _revoke_token(d, p["project_id"], t["id"], setup)
            except (GitLabError, KeyError) as e:
                notes.append(f"{pid} {role} token: {e}")
    b = d.get("backup") or {}
    if (b.get("token") or {}).get("id"):
        try:
            if not setup:
                raise GitLabError("no setup token")
            _revoke_token(d, b["project_id"], b["token"]["id"], setup)
        except (GitLabError, KeyError) as e:
            notes.append(f"{b.get('repo')} backup token: {e}")
    return notes


def _revoke_token(conf, project_id, token_id, setup):
    st, j, _ = request(conf, "DELETE", f"/projects/{project_id}/access_tokens/{token_id}", setup)
    if st not in (204, 200, 404):
        raise GitLabError(f"GitLab answered {st} to revoking it", "refused", st)


def _token_dead(conf, project_id, token_id, setup):
    """True when GitLab says a made token is revoked, expired or gone; False when it is active; None when Box Turtle
    can't tell (GitLab down, an answer it can't read). Asked with the setup token (#168)."""
    try:
        st, j, _ = request(conf, "GET", f"/projects/{project_id}/access_tokens/{token_id}", setup)
    except GitLabError:
        return None
    if st == 404:
        return True
    if st != 200 or not isinstance(j, dict):
        return None
    return bool(j.get("revoked")) or j.get("active") is False


def _dead_why(roles):
    names = " and ".join(roles)
    return (f"GitLab refused the {names} token{'s' if len(roles) > 1 else ''} (revoked or expired): "
            "press Make tokens again")


def check_tokens():
    """Ask GitLab about every made token, and mark a project (or the backup) whose token is revoked or expired, so
    Connections shows it. Never makes a token by itself: a token revoked in GitLab may have been revoked on purpose;
    Make tokens again replaces it (#168). Returns {"dead": ["<repo> <role>", ...]}."""
    dead = []
    with _Lock():
        d = _load()
        setup = (d.get("setup") or {}).get("token")
        if not setup:
            return {"dead": dead}
        for r, p in (d.get("projects") or {}).items():
            if not p.get("project_id"):
                continue
            seen = {role: _token_dead(d, p["project_id"], p[role]["id"], setup)
                    for role in ROLES if (p.get(role) or {}).get("id")}
            gone = [role for role, v in seen.items() if v is True]
            if gone:
                p["dead"], p["error"] = gone, _dead_why(gone)
                dead += [f"{r} {role}" for role in gone]
                _forget_lock(r)
            elif p.get("dead") and all(v is False for v in seen.values()):
                p.pop("dead", None)
                p.pop("error", None)
        b = d.get("backup") or {}
        bt = b.get("token") or {}
        if b.get("project_id") and bt.get("id"):
            v = _token_dead(d, b["project_id"], bt["id"], setup)
            if v is True:
                b["error"] = "GitLab refused the backup token (revoked or expired): Connections → Backups → Save again"
                dead.append(f"{b.get('repo')} backup")
            elif v is False:
                b.pop("error", None)
        _save(d)
    return {"dead": dead}


def public(d=None):
    """The connection as central command may see it: never a token."""
    d = _load() if d is None else d
    if not d.get("url"):
        return {"state": "not_connected"}
    s = d.get("setup") or {}
    projects = []
    for pid, p in sorted((d.get("projects") or {}).items()):
        projects.append({"repo": pid, "path": p.get("path"), "project_id": p.get("project_id"),
                         "tokens": {r: {"bot": (p.get(r) or {}).get("bot"), "role": ROLE_NAME.get((p.get(r) or {}).get("access_level")),
                                        "expires": (p.get(r) or {}).get("expires"), "made": (p.get(r) or {}).get("made"),
                                        "rotated": (p.get(r) or {}).get("rotated")} for r in ROLES if p.get(r)},
                         "error": p.get("error")})
    state = "connected" if s.get("token") else "unfinished"
    problem = d.get("problem")
    dead = [f"{p.get('path') or r} ({', '.join(p['dead'])})" for r, p in sorted((d.get("projects") or {}).items())
            if p.get("dead")]
    if dead and not problem:
        problem = "GitLab refused tokens Box Turtle made, for " + "; ".join(dead) + ": press Make tokens again"
    if problem:
        state = "attention"
    return {"state": state, "url": d["url"], "ca_set": bool(d.get("ca")), "ip": d.get("ip") or "",
            "version": s.get("version"), "setup_user": s.get("user"), "setup_is_admin": bool(s.get("is_admin")),
            "setup_expires": s.get("expires"), "token_prefix": d.get("prefix") or "glpat-",
            "problem": problem, "projects": projects, "backup": _backup_public(d)}


def status():
    return {"ok": True, **public()}


def token_prefix():
    try:
        return _load().get("prefix") or "glpat-"
    except GitLabError:
        return "glpat-"


def secrets():
    """Every token this host holds for GitLab (for the backup secret scan). Never logged."""
    try:
        d = _load()
    except GitLabError:
        return []
    out = [(d.get("setup") or {}).get("token")]
    for p in (d.get("projects") or {}).values():
        out += [(p.get(r) or {}).get("token") for r in ROLES]
    out.append(((d.get("backup") or {}).get("token") or {}).get("token"))
    return [t for t in out if isinstance(t, str) and t]


# ---------- making, rotating and revoking project tokens ----------
def _project_path(repo):
    if not isinstance(repo, str) or not repo.startswith(PREFIX):
        raise GitLabError(f"{repo!r} isn't a GitLab project (gitlab:group/project)")
    return repo[len(PREFIX):]


def _make_token(d, project_id, role, setup, path):
    level, scopes = TOKEN_ROLES[role]
    exp = str(today() + datetime.timedelta(days=TOKEN_DAYS))
    j = _ok(d, "POST", f"/projects/{project_id}/access_tokens", setup,
            {"name": f"box-turtle {role}", "access_level": level, "scopes": scopes, "expires_at": exp},
            what=f"Making the {role} token for {path}")
    if not isinstance(j, dict) or not j.get("token") or not j.get("id"):
        raise GitLabError(f"Making the {role} token for {path}: GitLab's answer had no token")
    # read it back: a write's status isn't proof (ADR 0045)
    back = _ok(d, "GET", f"/projects/{project_id}/access_tokens/{j['id']}", setup, what=f"Checking the {role} token for {path}")
    if (not isinstance(back, dict) or back.get("access_level") != level or sorted(back.get("scopes") or []) != sorted(scopes)
            or str(back.get("expires_at") or "")[:10] != exp or back.get("revoked") or not back.get("active", True)):
        try:
            _revoke_token(d, project_id, j["id"], setup)
        except GitLabError:
            pass
        raise GitLabError(f"Making the {role} token for {path}: GitLab made it with a different role, scopes or date "
                          "than asked, so Box Turtle revoked it")
    return {"token": j["token"], "id": j["id"], "bot": j.get("user_id"), "username": _bot_username(d, j.get("user_id"), setup),
            "access_level": level, "scopes": scopes, "expires": exp, "made": int(time.time())}


def _bot_username(conf, user_id, setup):
    """The token's bot user name (for the commit identity), or None if GitLab won't say."""
    try:
        u = _ok(conf, "GET", f"/users/{int(user_id)}", setup, what="Reading the token's bot user")
        return str(u.get("username"))[:255] if isinstance(u, dict) and u.get("username") else None
    except (GitLabError, TypeError, ValueError):
        return None


def sync(repos):
    """Make the tokens for each wanted GitLab project that has none, and revoke them for projects no longer wanted.
    repos: the gitlab: identities that approved profiles use. Returns {ok, projects: {repo: error or None}}."""
    want = []
    for r in repos or []:
        path = _project_path(r)
        if r not in want:
            want.append(r)
    with _Lock():
        d = _load()
        if not (d.get("setup") or {}).get("token"):
            raise GitLabError("GitLab isn't connected on this Box Turtle", "not_connected")
        setup = d["setup"]["token"]
        projects = d.setdefault("projects", {})
        result = {}
        for r in list(projects):
            if r in want:
                continue
            p = projects[r]
            left = {}
            for role in ROLES:
                if p.get(role):
                    try:
                        _revoke_token(d, p["project_id"], p[role]["id"], setup)
                    except GitLabError as e:
                        left[role] = p[role]
                        result[r] = f"couldn't revoke the {role} token: {e}"
            if left:
                projects[r] = {**p, **{k: None for k in ROLES}, **left}
            else:
                del projects[r]
        backup_repo = (d.get("backup") or {}).get("repo")
        for r in want:
            if backup_repo and r.lower() == backup_repo.lower():
                result[r] = "it is your Box Turtle backup project; turtles can't be given access to it"
                continue
            p = projects.get(r) or {}
            if all(p.get(role) for role in ROLES):
                # a made token revoked or expired in GitLab is made again (#168); can't tell: keep it
                seen = {role: _token_dead(d, p["project_id"], p[role]["id"], setup) for role in ROLES}
                gone = [role for role, v in seen.items() if v is True]
                if not gone:
                    if p.get("dead") and all(v is False for v in seen.values()):
                        p.pop("dead", None)
                        p.pop("error", None)
                    result.setdefault(r, None)
                    continue
                p = {**p, **{role: None for role in gone}}
                p.pop("dead", None)
                _forget_lock(r)
            path = _project_path(r)
            try:
                info = _ok(d, "GET", f"/projects/{enc(path)}", setup, what=f"Finding {path}")
                if not isinstance(info, dict) or not info.get("id"):
                    raise GitLabError(f"Finding {path}: GitLab's answer had no project")
                p = {**p, "project_id": info["id"], "path": info.get("path_with_namespace") or path}
                for role in ROLES:
                    if not p.get(role):
                        p[role] = _make_token(d, info["id"], role, setup, path)
                p.pop("error", None)
                projects[r] = p
                result[r] = None
            except GitLabError as e:
                why = str(e)
                if e.status in (403, 404) or e.kind == "refused":
                    why += (". The setup token's user must be Maintainer of the project (or Owner of its group) "
                            "for Box Turtle to make its tokens")
                if p:
                    p["error"] = why
                    projects[r] = p
                result[r] = why
        _save(d)
    return {"ok": all(v is None for v in result.values()), "projects": result}


def rotate_due(now_date=None):
    """Rotate each made token and the setup token that has ROTATE_DAYS or fewer left. A failed rotation keeps the old
    token and records the problem. Returns {"rotated": [...], "failed": [...]}."""
    t0 = now_date or today()
    new_exp = str(t0 + datetime.timedelta(days=TOKEN_DAYS))
    rotated, failed = [], []
    with _Lock():
        d = _load()
        s = d.get("setup") or {}
        if not s.get("token"):
            return {"rotated": rotated, "failed": failed}
        for r, p in (d.get("projects") or {}).items():
            for role in ROLES:
                t = p.get(role)
                exp = _date((t or {}).get("expires"))
                if not t or not exp or (exp - t0).days > ROTATE_DAYS:
                    continue
                try:
                    j = _ok(d, "POST", f"/projects/{p['project_id']}/access_tokens/{t['id']}/rotate", s["token"],
                            {"expires_at": new_exp}, what=f"Rotating the {role} token for {p.get('path') or r}")
                    if not isinstance(j, dict) or not j.get("token"):
                        raise GitLabError("GitLab's answer had no token")
                    p[role] = {**t, "token": j["token"], "id": j.get("id") or t["id"],
                               "expires": str(j.get("expires_at") or new_exp)[:10], "rotated": int(time.time())}
                    rotated.append(f"{r} {role}")
                except GitLabError as e:
                    failed.append(f"{r} {role} token: {e}")
        b = d.get("backup") or {}
        bt = b.get("token") or {}
        bexp = _date(bt.get("expires"))
        if bt.get("id") and bexp and (bexp - t0).days <= ROTATE_DAYS:
            try:
                j = _ok(d, "POST", f"/projects/{b['project_id']}/access_tokens/{bt['id']}/rotate", s["token"],
                        {"expires_at": new_exp}, what=f"Rotating the backup token for {b.get('path')}")
                if not isinstance(j, dict) or not j.get("token"):
                    raise GitLabError("GitLab's answer had no token")
                b["token"] = {**bt, "token": j["token"], "id": j.get("id") or bt["id"],
                              "expires": str(j.get("expires_at") or new_exp)[:10], "rotated": int(time.time())}
                rotated.append(f"{b.get('repo')} backup")
            except GitLabError as e:
                failed.append(f"{b.get('repo')} backup token: {e}")
        exp = _date(s.get("expires"))
        if exp and (exp - t0).days <= ROTATE_DAYS:
            try:
                j = _ok(d, "POST", "/personal_access_tokens/self/rotate", s["token"], {"expires_at": new_exp},
                        what="Rotating the setup token")
                if not isinstance(j, dict) or not j.get("token"):
                    raise GitLabError("GitLab's answer had no token")
                d["setup"] = {**s, "token": j["token"], "token_id": j.get("id") or s.get("token_id"),
                              "expires": str(j.get("expires_at") or new_exp)[:10], "rotated": int(time.time())}
                rotated.append("setup")
            except GitLabError as e:
                failed.append(f"setup token: {e}")
        if failed:
            d["problem"] = "Couldn't rotate: " + "; ".join(failed)[:900]
        elif rotated:
            d.pop("problem", None)
        _save(d)
    return {"rotated": rotated, "failed": failed}


def turtle_seed(repos, access, base=None):
    """What a turtle with these GitLab projects gets (#156): its grant for the proxy, the list of project paths to
    clone, and its git configuration: GitLab URLs go through the proxy, and each project's commits are made as that
    project's turtle token bot. Raises GitLabError when GitLab isn't connected or a project has no tokens yet."""
    base = base or f"http://127.0.0.1:{GUEST_PORT}"
    if access not in ("read", "write"):
        raise GitLabError("access: read or write")
    if not isinstance(repos, list) or not 0 < len(repos) <= 20:
        raise GitLabError("GitLab projects: 1 to 20")
    with _Lock():
        d = _load()
        if not (d.get("setup") or {}).get("token"):
            raise GitLabError("GitLab isn't connected on this Box Turtle", "not_connected")
        host = urllib.parse.urlsplit(d["url"]).hostname
        grant, paths, includes, idents, changed = {}, [], [], {}, False
        for i, r in enumerate(repos):
            path = _project_path(r)
            p = (d.get("projects") or {}).get(r) or {}
            t = p.get("turtle") or {}
            if not t.get("token"):
                raise GitLabError(f"Box Turtle has no tokens for {path} yet: see Connections → GitLab", "no_tokens")
            if not t.get("username") and t.get("bot"):
                t["username"] = _bot_username(d, t["bot"], d["setup"]["token"])
                changed = changed or bool(t["username"])
            user = t.get("username") or f"project_{p.get('project_id')}_bot"
            grant[r] = access
            paths.append(path)
            idents[f"gitconfig-gitlab-{i}"] = f"[user]\n\tname = {user}\n\temail = {user}@noreply.{host}\n"
            # git matches the remote URL as written, before insteadOf: both the proxy's and GitLab's own address
            for u in (base, d["url"]):
                for suffix in (".git", ""):
                    includes.append(f'[includeIf "hasconfig:remote.*.url:{u}/{path}{suffix}"]\n\tpath = /agent/gitconfig-gitlab-{i}\n')
        if changed:
            _save(d)
    gitconfig = f'[url "{base}/"]\n\tinsteadOf = {d["url"]}/\n' + "".join(includes)
    return {"grant": grant, "repos": "\n".join(paths) + "\n", "gitconfig": gitconfig, "files": idents, "url": d["url"]}


def narrow(grant, repos, access):
    """A running turtle's grant after its profile changed: only projects still in the profile, and read if the profile
    is now read only. Never wider than the grant it launched with (a workflow step may have narrowed that)."""
    if not access:
        return {}
    return {k: ("read" if access == "read" else v) for k, v in (grant or {}).items() if k in repos}


def role_token(repo, role):
    """The made token for a project and role, or None. Only the proxy (turtle) and #157/#159 callers use this."""
    p = (_load().get("projects") or {}).get(repo) or {}
    return (p.get(role) or {}).get("token")


# ---------- merge requests, the approved merge and the locked main (#157) ----------
# Everything here uses the project's merger token (Maintainer) or, for a turtle's hand-off, its turtle token. The
# setup token is never used: it only makes, rotates and revokes tokens.
LOCK_TTL = 120                        # the lock check is remembered this long for what the gate shows; merging asks fresh
MERGE_WAIT_S = 10                     # how long a merge waits for GitLab to finish working out mergeability
SHA40 = re.compile(r"^[0-9a-f]{40}$")
BRANCHES_MAX = 20
NO_ONE, DEVELOPER, MAINTAINER, ADMIN = 0, 30, 40, 60
# detailed_merge_status -> the gate's words (the same keys the GitHub gate uses)
MERGE_STATE = {"mergeable": "clean", "ci_must_pass": "unstable", "ci_still_running": "unstable", "conflict": "dirty",
               "need_rebase": "behind", "discussions_not_resolved": "blocked", "draft_status": "blocked",
               "blocked_status": "blocked", "not_approved": "blocked", "requested_changes": "blocked",
               "jira_association_missing": "blocked", "external_status_checks": "blocked", "merge_request_blocked": "blocked",
               "security_policy_violations": "blocked", "locked_paths": "blocked", "locked_lfs_files": "blocked",
               "checking": "unknown", "unchecked": "unknown", "preparing": "unknown", "approvals_syncing": "unknown",
               "not_open": "closed", "broken_status": "dirty", "commits_status": "behind"}
MERGE_WHY = {"unstable": "its pipeline must pass first (it failed or is still running)",
             "dirty": "it conflicts with the target branch", "behind": "it must be rebased onto the target branch first",
             "blocked": "a GitLab rule blocks it (for example unresolved threads or draft)",
             "unknown": "GitLab is still working out whether it can be merged", "closed": "it isn't open"}
_lock_cache = {}


def _project(repo, role):
    """(conf, project entry, token) for a project's made token. Raises not_connected or no_tokens."""
    path = _project_path(repo)
    d = _load()
    if not (d.get("setup") or {}).get("token"):
        raise GitLabError("GitLab isn't connected on this Box Turtle", "not_connected")
    p = (d.get("projects") or {}).get(repo) or {}
    t = (p.get(role) or {}).get("token")
    if not t or not p.get("project_id"):
        raise GitLabError(f"Box Turtle has no {role} token for {path}: see Connections → GitLab", "no_tokens")
    return d, p, t


def _glob(pattern, name):
    """A protected-branch name matches like GitLab's: * stands for any characters (slashes too)."""
    return re.fullmatch(".*".join(re.escape(x) for x in str(pattern).split("*")), name) is not None


def _levels(rule, key):
    return [x for x in rule.get(key) or [] if isinstance(x, dict)]


def _role_name(level):
    return {NO_ONE: "No one", ADMIN: "Admins"}.get(level, ROLE_NAME.get(level, f"level {level}") + "s")


def _rule_problem(rule):
    """Why one protected-branch rule lets more than Maintainers merge into, or anyone push to, the branch; None if it
    doesn't. Rules combine on GitLab: the most permissive one wins, so every matching rule must pass."""
    name = rule.get("name")
    for x in _levels(rule, "push_access_levels"):
        if x.get("user_id") or x.get("group_id") or x.get("deploy_key_id"):
            return f"the protected-branch rule {name!r} lets a named user, group or deploy key push"
        if x.get("access_level") not in (NO_ONE, None):
            return f"the protected-branch rule {name!r} lets {_role_name(x.get('access_level'))} push"
    for x in _levels(rule, "merge_access_levels"):
        if x.get("user_id") or x.get("group_id"):
            return f"the protected-branch rule {name!r} lets a named user or group merge"
        if x.get("access_level") not in (NO_ONE, MAINTAINER, ADMIN, None):
            return f"the protected-branch rule {name!r} lets {_role_name(x.get('access_level'))} merge"
    if rule.get("allow_force_push"):
        return f"the protected-branch rule {name!r} allows force push"
    return None


def _member_level(d, pid, user_id, tok):
    st, j, _ = request(d, "GET", f"/projects/{pid}/members/all/{int(user_id)}", tok)
    if st == 404:
        return None
    if st >= 400 or not isinstance(j, dict):
        raise GitLabError(f"reading the members of the project: GitLab answered {st}", "refused", st)
    return j.get("access_level")


def _read_lock(d, p, tok):
    """{locked: True|False, why, branch}: read back from GitLab, never taken from a write's status (ADR 0045)."""
    pid = p["project_id"]
    info = _ok(d, "GET", f"/projects/{pid}", tok, what="Reading the project")
    branch = info.get("default_branch") or "main"
    rules = _ok(d, "GET", f"/projects/{pid}/protected_branches", tok, query={"per_page": 100}, what="Reading protected branches")
    if not isinstance(rules, list):
        raise GitLabError("Reading protected branches: GitLab's answer wasn't a list")
    matching = [r for r in rules if isinstance(r, dict) and _glob(r.get("name", ""), branch)]
    out = {"branch": branch, "rules": [r.get("name") for r in matching]}
    if not matching:
        return {**out, "locked": False, "why": f"{branch} isn't protected"}
    for r in matching:
        why = _rule_problem(r)
        if why:
            return {**out, "locked": False, "why": why}
    merge = {x.get("access_level") for r in matching for x in _levels(r, "merge_access_levels")} - {NO_ONE, None}
    if not merge:
        return {**out, "locked": False, "why": f"no one may merge into {branch}, not even the merger token"}
    m = (p.get("merger") or {}).get("bot")
    t = (p.get("turtle") or {}).get("bot")
    if not m:
        return {**out, "locked": False, "why": "the merger token's bot user isn't known: make the project's tokens again"}
    ml = _member_level(d, pid, m, tok)
    if ml is None or ml < MAINTAINER:
        return {**out, "locked": False, "why": f"the merger token is {_role_name(ml)[:-1] if ml else 'not a member'}, not a Maintainer"}
    if t:
        tl = _member_level(d, pid, t, tok)
        if tl is not None and tl >= MAINTAINER:
            return {**out, "locked": False, "why": f"the turtle token is a {_role_name(tl)[:-1]}: it could merge"}
    return {**out, "locked": True, "why": f"only Maintainers may merge into {branch}, no one may push to it, and force push is off"}


def lock_status(repo, fresh=False):
    """The lock of a project's default branch: {locked: True|False|None, why, branch}. None when Box Turtle can't tell
    (GitLab down, a token revoked, an answer it can't read): never remembered, and never taken as locked. Remembered
    LOCK_TTL seconds for display unless fresh; merging always asks fresh."""
    hit = _lock_cache.get(repo)
    if hit and not fresh and time.monotonic() - hit[0] < LOCK_TTL:
        return hit[1]
    try:
        d, p, tok = _project(repo, "merger")
        v = _read_lock(d, p, tok)
    except GitLabError as e:
        _lock_cache.pop(repo, None)
        return {"locked": None, "why": str(e), "branch": None}
    _lock_cache[repo] = (time.monotonic(), v)
    return v


def _forget_lock(repo):
    _lock_cache.pop(repo, None)


def lock_main(repo):
    """Lock the default branch (the owner pressed Lock main): push No one, merge Maintainers, force push off. GitLab
    ignores some changes to an existing rule with a success status, so the rule is deleted and made again, with a
    temporary "<branch>*" rule keeping the branch protected meanwhile; then the lock is read back. A rule Box Turtle
    didn't make that is too permissive is never deleted: the answer names it."""
    d, p, tok = _project(repo, "merger")
    pid = p["project_id"]
    _forget_lock(repo)
    info = _ok(d, "GET", f"/projects/{pid}", tok, what="Reading the project")
    branch = info.get("default_branch") or "main"
    rules = _ok(d, "GET", f"/projects/{pid}/protected_branches", tok, query={"per_page": 100}, what="Reading protected branches") or []
    names = {r.get("name") for r in rules if isinstance(r, dict)}
    for r in rules:
        if isinstance(r, dict) and r.get("name") != branch and _glob(r.get("name", ""), branch) and _rule_problem(r):
            raise GitLabError(f"{_rule_problem(r)}, and it covers {branch}. Box Turtle doesn't change rules it didn't make: "
                              "change or remove it in GitLab (Settings → Repository → Protected branches), then lock again", "refused")
    lock = {"push_access_level": NO_ONE, "merge_access_level": MAINTAINER, "allow_force_push": "false"}
    bridge = f"{branch}*"
    made_bridge = False
    if branch in names and bridge not in names:
        _ok(d, "POST", f"/projects/{pid}/protected_branches", tok, query={"name": bridge, **lock}, what="Protecting main meanwhile")
        made_bridge = True
    elif branch in names:
        log(f"lock of {repo}: a rule named {bridge!r} exists, so {branch} is briefly unprotected while it is recreated")
    try:
        if branch in names:
            _ok(d, "DELETE", f"/projects/{pid}/protected_branches/{enc(branch)}", tok, what="Replacing the protection of main")
        _ok(d, "POST", f"/projects/{pid}/protected_branches", tok, query={"name": branch, **lock}, what="Locking main")
    except GitLabError as e:
        if made_bridge:
            raise GitLabError(f"{e}. Main stays protected by the temporary rule {bridge!r} (push No one); lock again "
                              "to finish", e.kind, e.status)
        raise
    if made_bridge:
        try:
            _ok(d, "DELETE", f"/projects/{pid}/protected_branches/{enc(bridge)}", tok, what="Removing the temporary rule")
        except GitLabError as e:
            log(f"lock of {repo}: couldn't remove the temporary rule {bridge!r}: {e}")
    v = lock_status(repo, fresh=True)
    if v["locked"] is not True:
        raise GitLabError(f"Locking main didn't hold: {v['why']}", "refused")
    return {"repo": repo, "branch": v["branch"], "locked": True}


def protection(repos):
    """For the profile editor: each project's default branch and its lock, read fresh."""
    out = []
    for r in repos:
        _project_path(r)
        v = lock_status(r, fresh=True)
        out.append({"repo": r, "branch": v.get("branch"), "locked": v["locked"], "why": v["why"],
                    "protected": v["locked"] is True or bool(v.get("rules")), "protectable": True})
    return out


def _mr_view(repo, p, mr, info, lock):
    det = mr.get("detailed_merge_status") or ""
    state = {"opened": "open", "merged": "merged", "closed": "closed", "locked": "open"}.get(mr.get("state"), mr.get("state"))
    ms = MERGE_STATE.get(det, det or "unknown")
    if ms == "clean" and lock and lock.get("locked") is True:
        ms = "locked"
    pipe = mr.get("head_pipeline") or mr.get("pipeline") or None
    by = mr.get("merged_by") or mr.get("merge_user") or None
    return {"repo": repo, "number": mr["iid"], "url": mr.get("web_url"), "title": mr.get("title") or "",
            "state": state, "draft": bool(mr.get("draft") or mr.get("work_in_progress")),
            "head_branch": mr.get("source_branch"), "head_sha": mr.get("sha") or "", "base": mr.get("target_branch"),
            "default_branch": info.get("default_branch") or "main", "mergeable_state": ms, "merge_status": det,
            "pipeline": {"status": pipe.get("status"), "sha": pipe.get("sha"), "url": pipe.get("web_url")} if isinstance(pipe, dict) else None,
            "merged_by": by.get("username") if isinstance(by, dict) else None,
            "merged_by_box_turtle": bool(isinstance(by, dict) and by.get("id") and by.get("id") == (p.get("merger") or {}).get("bot")),
            "lock": lock, "provider": "gitlab"}


def merge_request(repo, branch):
    """The newest merge request from this branch (open first), with what the approval gate shows; None if there is
    none. Read with the merger token."""
    if not isinstance(branch, str) or not branch or len(branch) > 255:
        raise GitLabError("give the branch name")
    d, p, tok = _project(repo, "merger")
    pid = p["project_id"]
    found = _ok(d, "GET", f"/projects/{pid}/merge_requests", tok,
                query={"source_branch": branch, "state": "all", "per_page": 20}, what="Finding the merge request")
    found = [m for m in found or [] if isinstance(m, dict) and m.get("source_branch") == branch
             and m.get("source_project_id", pid) == pid and m.get("target_project_id", pid) == pid]
    if not found:
        return None
    found.sort(key=lambda m: (m.get("state") != "opened", -int(m.get("iid") or 0)))
    mr = _ok(d, "GET", f"/projects/{pid}/merge_requests/{int(found[0]['iid'])}", tok, what="Reading the merge request")
    info = _ok(d, "GET", f"/projects/{pid}", tok, what="Reading the project")
    return _mr_view(repo, p, mr, info, lock_status(repo))


def merge(repo, iid, sha):
    """Merge the merge request the owner approved: open, into the default branch, from another branch of the same
    project, its head still exactly the tested commit (GitLab refuses a moved head: sha), and only when main is
    verified locked right now (#157: fail closed). Done with the merger token."""
    if not isinstance(sha, str) or not SHA40.match(sha):
        raise GitLabError("give the full 40-character commit SHA")
    d, p, tok = _project(repo, "merger")
    pid, iid = p["project_id"], int(iid)
    info = _ok(d, "GET", f"/projects/{pid}", tok, what="Reading the project")
    deadline = time.monotonic() + MERGE_WAIT_S
    while True:
        mr = _ok(d, "GET", f"/projects/{pid}/merge_requests/{iid}", tok, what="Reading the merge request")
        v = _mr_view(repo, p, mr, info, None)
        if v["state"] != "open":
            raise GitLabError(f"merge request !{iid} is {v['state']}", "refused")
        if v["base"] != v["default_branch"] or v["head_branch"] == v["default_branch"] or mr.get("source_project_id", pid) != pid:
            raise GitLabError(f"merge request !{iid} is not a change into {v['default_branch']} from another branch of this project", "refused")
        if v["head_sha"] != sha:
            raise GitLabError(f"merge request !{iid} changed after it was tested (now at {v['head_sha'][:12]}, tested {sha[:12]})", "moved", 409)
        if v["mergeable_state"] != "unknown" or time.monotonic() > deadline:
            break
        time.sleep(1)
    if v["merge_status"] != "mergeable":
        raise GitLabError(f"GitLab won't merge !{iid} yet: {MERGE_WHY.get(v['mergeable_state'], v['merge_status'] or 'unknown status')}", "refused")
    lock = lock_status(repo, fresh=True)
    if lock["locked"] is None:
        raise GitLabError(f"Box Turtle couldn't verify that main is locked ({lock['why']}), so it didn't merge", "unverified")
    if lock["locked"] is not True:
        raise GitLabError(f"main isn't locked on GitLab ({lock['why']}): lock it in the profile editor, then approve again", "not_locked")
    squash = info.get("squash_option") in ("always", "default_on", "default_off")
    st, j, _ = request(d, "PUT", f"/projects/{pid}/merge_requests/{iid}/merge", tok,
                       {"sha": sha, "squash": squash, "should_remove_source_branch": False})
    msg = (j or {}).get("message") if isinstance(j, dict) else None
    if st == 409:
        raise GitLabError(f"merge request !{iid} changed after it was tested ({msg or 'GitLab: the head moved'})", "moved", 409)
    if st in (401, 403):
        raise GitLabError(f"the merger token can't merge !{iid} (GitLab answered {st}): check it is a Maintainer and main lets Maintainers merge", "refused", st)
    if st >= 400 or not isinstance(j, dict):
        raise GitLabError(f"GitLab refused to merge !{iid} ({st}{': ' + str(msg)[:300] if msg else ''})", "refused", st)
    return {"merged": j.get("state") == "merged", "sha": j.get("merge_commit_sha") or j.get("squash_commit_sha") or sha,
            "method": "squash" if squash else "merge", "url": j.get("web_url") or v["url"], "number": iid}


def commit_exists(repo, sha, branch=None):
    """For a turtle's hand-off: whether this exact commit is in the project and the branch contains it. (ok, reason).
    Read with the project's turtle token, as the turtle could itself."""
    d, p, tok = _project(repo, "turtle")
    pid, path = p["project_id"], _project_path(repo)
    st, c, _ = request(d, "GET", f"/projects/{pid}/repository/commits/{sha}", tok)
    if st == 404:
        return False, f"commit {sha[:12]} is not in {path} (was it pushed?)"
    if st >= 400 or not isinstance(c, dict):
        raise GitLabError(f"checking the commit: GitLab answered {st}", "refused", st)
    if c.get("id") != sha:
        return False, "give the full 40-character commit SHA"
    if branch:
        st, b, _ = request(d, "GET", f"/projects/{pid}/repository/branches/{enc(branch)}", tok)
        if st == 404:
            return False, f"branch {branch} is not in {path} (was it pushed?)"
        refs = _ok(d, "GET", f"/projects/{pid}/repository/commits/{sha}/refs", tok, query={"type": "branch", "per_page": 100},
                   what="Checking the branch")
        if branch not in {r.get("name") for r in refs or [] if isinstance(r, dict)}:
            return False, f"branch {branch} does not contain commit {sha[:12]}"
    return True, ""


def branches_cleanup(repo, merged_sha, branches):
    """After an approved merge (#120): delete the run's branches with nothing beyond the merged commit, never the
    default branch or a protected one. {"deleted", "kept": [{"branch", "why"}], "gone"}."""
    if not isinstance(merged_sha, str) or not SHA40.match(merged_sha):
        raise GitLabError("give the full 40-character commit SHA that was merged")
    if not isinstance(branches, list) or not all(isinstance(b, str) for b in branches) or len(branches) > BRANCHES_MAX:
        raise GitLabError(f"give at most {BRANCHES_MAX} branch names")
    d, p, tok = _project(repo, "merger")
    pid = p["project_id"]
    info = _ok(d, "GET", f"/projects/{pid}", tok, what="Reading the project")
    rules = _ok(d, "GET", f"/projects/{pid}/protected_branches", tok, query={"per_page": 100}, what="Reading protected branches") or []
    out = {"deleted": [], "kept": [], "gone": []}
    for br in dict.fromkeys(branches):
        if br == info.get("default_branch"):
            continue
        if any(isinstance(r, dict) and _glob(r.get("name", ""), br) for r in rules):
            out["kept"].append({"branch": br, "why": "it is protected"})
            continue
        st, cmp, _ = request(d, "GET", f"/projects/{pid}/repository/compare", tok, query={"from": merged_sha, "to": br, "straight": "true"})
        if st == 404:
            out["gone"].append(br)
            continue
        if st >= 400 or not isinstance(cmp, dict):
            out["kept"].append({"branch": br, "why": f"GitLab answered {st}"})
            continue
        extra = len(cmp.get("commits") or [])
        if extra:
            out["kept"].append({"branch": br, "why": f"has {extra} commit(s) that weren't merged"})
            continue
        st, j, _ = request(d, "DELETE", f"/projects/{pid}/repository/branches/{enc(br)}", tok)
        if st in (200, 202, 204):
            out["deleted"].append(br)
        elif st == 404:
            out["gone"].append(br)
        else:
            out["kept"].append({"branch": br, "why": f"GitLab refused ({st})"})
    return out


# ---------- triggers and project triggers (#158) ----------
# Read with the project's turtle token (Developer), as a turtle could read; notes on an issue are written with it too.
# The answers have the same shape as bt-github.py's, so central command's rules are the same for both providers:
# author_type "Bot"/"User" (GET /users/:id bot), author_association "MEMBER" for Developer or above (inherited
# memberships included) or "NONE", state "open"/"closed", state_reason "completed" (GitLab CE records no reason: a
# closed issue counts as done, owner's decision) or "moved"/"duplicate". Dependencies come from "Blocked by:" lines.
TRIG_PAGES = 10            # past this many pages without reaching the cursor, report "may have missed events"
TRIG_OVERLAP_S = 300       # also return what is up to 5 minutes older than the cursor (central skips what it has seen)
ISSUE_BODY_MAX = 8000
ISSUE_NOTE_MAX = 6000
BLOCKERS_MAX = 50
USER_TTL = 300
LABEL_RE = re.compile(r"^[^\x00-\x1f\x7f,]{1,50}$")
BLOCKED_RE = re.compile(r"^[ \t]*blocked by[ \t]*:(.*)$", re.I | re.M)
REF_RE = re.compile(r"^(?:(?P<path>[A-Za-z0-9_][A-Za-z0-9_.\-/]{0,254}[A-Za-z0-9_])?)#(?P<n>[0-9]{1,9})$")
_who_cache = {}            # (url, project id, user id) -> (at, bot, level)


def parse_blocked_by(text, path):
    """The issues a description's "Blocked by:" lines name: ([(project path, iid)], error or None). A reference is #12
    (this project) or group/sub/project#12. Anything else on such a line is an error: Box Turtle never guesses."""
    refs = []
    for m in BLOCKED_RE.finditer(text or ""):
        line = m.group(1).strip()
        if not line:
            continue
        for part in line.split(","):
            x = part.strip()
            rm = REF_RE.match(x)
            if not rm:
                return refs, f"can't read the Blocked by line: {x[:60]!r} isn't a reference like #12 or group/project#12"
            p = rm.group("path") or path
            n = int(rm.group("n"))
            if n < 1:
                return refs, f"can't read the Blocked by line: {x!r} isn't an issue number"
            if (p.lower(), n) not in {(a.lower(), b) for a, b in refs}:
                refs.append((p, n))
            if len(refs) > BLOCKERS_MAX:
                return refs, f"the Blocked by lines name more than {BLOCKERS_MAX} issues"
    return refs, None


def _trig_project(repo):
    """(conf, project entry, turtle token, path) or a failure answer for central command."""
    try:
        d, p, tok = _project(repo, "turtle")
    except GitLabError as e:
        return None, {"status": "auth", "error": str(e)}
    return (d, p, tok, _project_path(repo)), None


def _trig_failure(st, j, h, path):
    """A plain answer: auth (the person must act), rate (wait until reset_at), error (retry later)."""
    h = h or {}
    if st == 429 or h.get("ratelimit-remaining") == "0":
        try:
            reset = int(h.get("ratelimit-reset") or 0) or int(time.time()) + int(h.get("retry-after") or 60)
        except ValueError:
            reset = int(time.time()) + 60
        return {"status": "rate", "reset_at": reset, "error": "GitLab's rate limit was reached"}
    if st in (401, 403, 404):
        return {"status": "auth", "error": f"GitLab refused access to {path} ({st}). Box Turtle reads it with its turtle token: "
                                           "approve a profile that uses it, or check Connections → GitLab"}
    if 300 <= st < 400:
        return {"status": "error", "error": f"GitLab answered with a redirect ({st})"}
    return {"status": "error", "error": f"GitLab answered {st}"}


def _err(e):
    return {"status": "auth" if e.kind in ("not_connected", "no_tokens", "auth") else "error", "error": str(e)}


class _Fail(Exception):
    def __init__(self, answer):
        super().__init__(answer.get("error"))
        self.answer = answer


def _get(ctx, path, query=None, etag=None):
    d, _p, tok, ppath = ctx
    st, j, h = request(d, "GET", path, tok, query=query, headers={"if-none-match": etag} if etag else None)
    if st == 304:
        return 304, None, h
    if st != 200:
        raise _Fail(_trig_failure(st, j, h, ppath))
    return st, j, h


def _ts(s):
    try:
        return int(datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except (TypeError, ValueError):
        return 0


def _iso(ts):
    return datetime.datetime.fromtimestamp(max(int(ts), 0), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _who(ctx, user):
    """(author_type, author_association, role) for a GitLab user: Bot when GitLab says so; MEMBER at Developer or
    above. role names a membership below Developer (Guest, Planner, Reporter), else None (#168)."""
    d, p, tok, _ = ctx
    uid = (user or {}).get("id")
    if not isinstance(uid, int):
        return "Unknown", "NONE", None
    key = (d.get("url"), p["project_id"], uid)
    hit = _who_cache.get(key)
    if hit and time.time() - hit[0] < USER_TTL:
        bot, level = hit[1], hit[2]
    else:
        st, u, h = request(d, "GET", f"/users/{uid}", tok)
        if st != 200 or not isinstance(u, dict):
            raise _Fail(_trig_failure(st, u, h, f"user {uid}"))
        bot = bool(u.get("bot"))
        st, m, h = request(d, "GET", f"/projects/{p['project_id']}/members/all/{uid}", tok)
        if st == 404:
            level = 0
        elif st != 200 or not isinstance(m, dict):
            raise _Fail(_trig_failure(st, m, h, "the project's members"))
        else:
            level = int(m.get("access_level") or 0) if str(m.get("state") or "active") == "active" else 0
        _who_cache[key] = (time.time(), bot, level)
    return (("Bot" if bot else "User"), ("MEMBER" if level >= DEVELOPER else "NONE"),
            ROLE_NAME.get(level) if 0 < level < DEVELOPER else None)


def _state(i):
    if i.get("state") == "opened":
        return "open", None
    if i.get("moved_to_id"):
        return "closed", "moved"
    if (i.get("_links") or {}).get("closed_as_duplicate_of") or i.get("duplicated_to_id"):
        return "closed", "duplicate"
    return "closed", "completed"


def _issue_view(ctx, i, who=True):
    body = i.get("description") or ""
    state, reason = _state(i)
    user = i.get("author") or {}
    a_type, a_assoc, a_role = _who(ctx, user) if who else (None, None, None)
    return {"number": i.get("iid"), "title": (i.get("title") or "")[:300], "body": body[:ISSUE_BODY_MAX],
            "body_truncated": len(body) > ISSUE_BODY_MAX, "url": i.get("web_url"), "state": state, "state_reason": reason,
            "labels": [x if isinstance(x, str) else (x or {}).get("name") for x in i.get("labels") or []],
            "author": user.get("username"), "author_type": a_type, "author_association": a_assoc, "author_role": a_role,
            "is_pr": False, "created_at": i.get("created_at"), "milestone": (i.get("milestone") or {}).get("iid"),
            "sub_issues": 0, "blocked_by_total": 0}


TASKS_MAX = 50


def _children(ctx, iids, tasks=None):
    """{iid: number of child work items that aren't Tasks} for a project's issues: an issue with such children is a
    tracking issue. Tasks (CE's only children of an issue, its sub-tasks) don't make a tracking issue: the issue runs
    and Box Turtle closes its tasks with it (owner, 2026-12-24). tasks: a dict filled with {iid: [{number, title,
    state}]} when given. GraphQL only."""
    d, _p, tok, path = ctx
    out = {}
    iids = sorted({int(x) for x in iids})
    q = ("query($p: ID!, $i: [String!]) { project(fullPath: $p) { workItems(iids: $i, first: 100) { nodes { iid "
         "widgets { ... on WorkItemWidgetHierarchy { hasChildren children(first: %d) { count nodes { iid title state "
         "workItemType { name } } } } } } } } }" % TASKS_MAX)
    for k in range(0, len(iids), 100):
        part = iids[k:k + 100]
        st, j, h = request(d, "POST", "/api/graphql", tok, {"query": q, "variables": {"p": path, "i": [str(x) for x in part]}})
        if st != 200 or not isinstance(j, dict) or j.get("errors") or not ((j.get("data") or {}).get("project")):
            if st != 200:
                raise _Fail(_trig_failure(st, j, h, path))
            raise _Fail({"status": "error", "error": "GitLab couldn't say which issues have child items (GraphQL)"})
        for n in ((j["data"]["project"].get("workItems") or {}).get("nodes") or []):
            for w in n.get("widgets") or []:
                if isinstance(w, dict) and "hasChildren" in w:
                    ch = w.get("children") or {}
                    c = ch.get("count")
                    c = int(c) if isinstance(c, int) else (1 if w.get("hasChildren") else 0)
                    kids = [k for k in ch.get("nodes") or [] if isinstance(k, dict)]
                    task = [k for k in kids if ((k.get("workItemType") or {}).get("name") or "").lower() == "task"]
                    # every child not shown as a Task counts as a tracking child, so a partial answer fails closed
                    out[int(n["iid"])] = max(0, c - len(task))
                    if tasks is not None:
                        tasks[int(n["iid"])] = [{"number": int(k["iid"]), "title": str(k.get("title") or "")[:300],
                                                 "state": "open" if str(k.get("state") or "").upper() == "OPEN" else "closed"}
                                                for k in task if str(k.get("iid") or "").isdigit()]
    return out


def _blockers(ctx, view, known, text):
    """Fill blocked_by (each with repo, number, state, state_reason) from the issue's Blocked by lines, or
    blocked_by_error. known: {iid: issue view} already read; issues of this project are read when not known."""
    d, p, tok, path = ctx
    refs, err = parse_blocked_by(text, path)
    view["blocked_by_total"] = len(refs)
    if err:
        view["blocked_by"], view["blocked_by_error"] = None, err
        return
    out = []
    for rp, n in refs:
        b = {"repo": PREFIX + rp, "number": n, "state": None, "state_reason": None}
        if rp.lower() == path.lower():
            v = known.get(n)
            if v is None:
                st, j, h = request(d, "GET", f"/projects/{p['project_id']}/issues/{n}", tok)
                if st == 404:
                    v = {"state": "missing", "state_reason": None}
                elif st != 200 or not isinstance(j, dict):
                    f = _trig_failure(st, j, h, path)
                    if f["status"] == "rate":
                        raise _Fail(f)
                    view["blocked_by"], view["blocked_by_error"] = None, f"couldn't read #{n}: {f['error']}"
                    return
                else:
                    s_, r_ = _state(j)
                    v = {"state": s_, "state_reason": r_}
                known[n] = v
            b["state"], b["state_reason"] = v.get("state"), v.get("state_reason")
        out.append(b)
    view["blocked_by"] = out


def poll(repo, what, etag=None, since_id=None, since_time=None, labels=None):
    """What changed in a project since the cursor, for workflow triggers (bt-github.poll's answer).
    what "issues": new issues (tasks excluded), key = iid. what "labels": label-added events for the given labels,
    key = the event id (global, increasing); GitLab has no project-wide list of them, so the issues that have one of the
    labels and changed since the cursor are read, then each one's label events. since_id None: only the baseline."""
    if what not in ("issues", "labels"):
        return {"status": "error", "error": "what must be labels or issues"}
    if not (etag is None or (isinstance(etag, str) and len(etag) < 200)) or not all(
            v is None or (isinstance(v, int) and not isinstance(v, bool) and v >= 0) for v in (since_id, since_time)):
        return {"status": "error", "error": "bad cursor"}
    if what == "labels" and (not isinstance(labels, list) or not 0 < len(labels) <= 20
                             or not all(isinstance(x, str) and LABEL_RE.match(x) for x in labels)):
        return {"status": "error", "error": "labels: 1 to 20 label names"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    pid = ctx[1]["project_id"]
    try:
        if what == "issues":
            return _poll_issues(ctx, pid, etag, since_id, since_time)
        return _poll_labels(ctx, pid, labels, since_id, since_time)
    except _Fail as e:
        return e.answer
    except GitLabError as e:
        return _err(e)


def _poll_issues(ctx, pid, etag, since_id, since_time):
    items, top, top_time, new_etag, complete = [], None, None, None, False
    floor = (since_time or 0) - TRIG_OVERLAP_S
    for page in range(1, TRIG_PAGES + 1):
        st, data, h = _get(ctx, f"/projects/{pid}/issues", {"issue_type": "issue", "order_by": "created_at", "sort": "desc",
                                                            "per_page": 100, "page": page}, etag if page == 1 else None)
        if st == 304:
            return {"status": "unchanged", "etag": etag}
        if not isinstance(data, list):
            return {"status": "error", "error": "GitLab's issue list wasn't a list"}
        if page == 1:
            new_etag = h.get("etag")
            if data:
                top, top_time = data[0].get("iid"), _ts(data[0].get("created_at"))
        if since_id is None:
            complete = True
            break
        for x in data:
            key = x.get("iid")
            if not isinstance(key, int):
                continue
            if key <= since_id and _ts(x.get("created_at")) < floor:
                complete = True
                break
            items.append({"key": key, "issue": _issue_view(ctx, x)})
        if complete or len(data) < 100:
            complete = True
            break
    return {"status": "ok", "etag": new_etag, "top": top if top is not None else since_id, "top_time": top_time,
            "items": items, "complete": complete}


def _label_events(ctx, pid, iid):
    out = []
    for page in range(1, TRIG_PAGES + 1):
        _st, ev, _h = _get(ctx, f"/projects/{pid}/issues/{iid}/resource_label_events", {"per_page": 100, "page": page})
        ev = ev if isinstance(ev, list) else []
        out += [e for e in ev if isinstance(e, dict)]
        if len(ev) < 100:
            break
    return out


def _poll_labels(ctx, pid, labels, since_id, since_time):
    now = int(time.time())
    want = {x.lower() for x in labels}
    floor = (since_time or 0) - TRIG_OVERLAP_S
    items, top, complete, seen = [], since_id or 0, True, set()
    for lab in labels:
        q = {"issue_type": "issue", "labels": lab, "order_by": "updated_at", "sort": "desc", "per_page": 100}
        if since_id is not None:
            q["updated_after"] = _iso(floor)
        for page in range(1, TRIG_PAGES + 1):
            _st, data, _h = _get(ctx, f"/projects/{pid}/issues", {**q, "page": page})
            data = data if isinstance(data, list) else []
            for x in data:
                iid = x.get("iid")
                if not isinstance(iid, int) or iid in seen:
                    continue
                seen.add(iid)
                view = None
                for e in _label_events(ctx, pid, iid):
                    eid, name = e.get("id"), ((e.get("label") or {}).get("name") or "")
                    if not isinstance(eid, int) or e.get("action") != "add" or name.lower() not in want:
                        continue
                    top = max(top, eid)
                    if since_id is None or (eid <= since_id and _ts(e.get("created_at")) < floor):
                        continue
                    view = view or _issue_view(ctx, x)
                    a_type, a_assoc, a_role = _who(ctx, e.get("user"))
                    items.append({"key": eid, "label": name, "created_at": e.get("created_at"),
                                  "actor": (e.get("user") or {}).get("username"), "actor_type": a_type,
                                  "actor_association": a_assoc, "actor_role": a_role, "issue": view})
            if len(data) < 100:
                break
            if page == TRIG_PAGES:
                complete = False
    items.sort(key=lambda x: -x["key"])   # newest first, as GitHub's list
    return {"status": "ok", "etag": None, "top": top, "top_time": now, "items": items, "complete": complete}


def issue(repo, number, blockers=False):
    """One issue as it is now (the check when an automatic run reaches the front of the line). blockers: also its
    Blocked by issues and whether it has child items (a project's issue). Returns {status: ok|gone|auth|rate|error, issue}."""
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        return {"status": "error", "error": "bad issue number"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    d, p, tok, path = ctx
    try:
        st, j, h = request(d, "GET", f"/projects/{p['project_id']}/issues/{number}", tok)
        if st == 404:
            return {"status": "gone"}
        if st != 200 or not isinstance(j, dict):
            return _trig_failure(st, j, h, path)
        view = _issue_view(ctx, j)
        if j.get("issue_type") not in (None, "issue"):
            view["is_pr"] = True   # a task or another work item type: never a run (central skips it like a pull request)
        tasks = {}
        view["sub_issues"] = _children(ctx, [number], tasks).get(number, 0)
        view["tasks"] = tasks.get(number, [])
        if blockers:
            _blockers(ctx, view, {}, j.get("description") or "")
        return {"status": "ok", "issue": view}
    except _Fail as e:
        return e.answer
    except GitLabError as e:
        return _err(e)


def label_exists(repo, label):
    """Whether a label exists for a project (its own or its groups'). Returns {status: ok|auth|rate|error, exists}."""
    if not isinstance(label, str) or not LABEL_RE.match(label):
        return {"status": "error", "error": "bad label"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    d, p, tok, path = ctx
    try:
        st, j, h = request(d, "GET", f"/projects/{p['project_id']}/labels/{enc(label)}", tok, query={"include_ancestor_groups": "true"})
    except GitLabError as e:
        return _err(e)
    if st == 200:
        return {"status": "ok", "exists": True}
    if st == 404:
        return {"status": "ok", "exists": False}
    return _trig_failure(st, j, h, path)


def _milestone(ctx, iid):
    d, p, tok, path = ctx
    _st, j, _h = _get(ctx, f"/projects/{p['project_id']}/milestones", [("iids[]", iid)])
    m = next((x for x in j or [] if isinstance(x, dict) and x.get("iid") == iid), None)
    if not m:
        return {"exists": False}
    return {"exists": True, "title": str(m.get("title") or "")[:200], "state": "open" if m.get("state") == "active" else "closed"}


def milestone_find(repo, title):
    """A project milestone by its title, as people know it (#175): {status, milestone: {exists, number, title, state}}.
    Exact title, case ignored; read only, with the project's turtle token."""
    if not isinstance(title, str) or not title.strip() or len(title) > 255:
        return {"status": "error", "error": "give the milestone's title"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    d, p, tok, path = ctx
    want = title.strip().casefold()
    m = None
    # GitLab's title filter is exact and keeps case; its search filter ignores case but matches part of a title or
    # its description. Try the exact title, then search, and keep only a whole title (case ignored).
    for q in (("title", title.strip()), ("search", title.strip())):
        _st, j, _h = _get(ctx, f"/projects/{p['project_id']}/milestones", [q, ("per_page", "100")])
        m = next((x for x in j or [] if isinstance(x, dict) and str(x.get("title") or "").strip().casefold() == want), None)
        if m:
            break
    if not m:
        return {"status": "ok", "milestone": {"exists": False}}
    return {"status": "ok", "milestone": {"exists": True, "number": m.get("iid"), "title": str(m.get("title") or "")[:200],
                                          "state": "open" if m.get("state") == "active" else "closed"}}


def project_check(repo, milestone=None, label=None):
    """Before a project trigger is turned on: can the project be read, does its scope exist (a project milestone by its
    number, or a label), and can Box Turtle update its issues (its turtle bot is Developer or above)."""
    if (milestone is None) == (label is None):
        return {"status": "error", "error": "give a milestone or a label"}
    if milestone is not None and (not isinstance(milestone, int) or isinstance(milestone, bool) or not 1 <= milestone <= 1000000):
        return {"status": "error", "error": "bad milestone number"}
    out = {"status": "ok", "milestone": None, "label_exists": None}
    if label is not None:
        r = label_exists(repo, label)
        if r["status"] != "ok":
            return r
        out["label_exists"] = r["exists"]
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    d, p, tok, path = ctx
    try:
        if milestone is not None:
            out["milestone"] = _milestone(ctx, milestone)
        bot = (p.get("turtle") or {}).get("bot")
        level = _member_level(d, p["project_id"], bot, tok) if isinstance(bot, int) else DEVELOPER
        if (level or 0) >= DEVELOPER:
            out["can_update_issues"], out["update_error"] = True, None
        else:
            out["can_update_issues"], out["update_error"] = False, f"its turtle token is {_role_name(level or 0)[:-1]}, below Developer"
    except _Fail as e:
        return e.answer
    except GitLabError as e:
        return _err(e)
    return out


def project_read(repo, milestone=None, label=None, etags=None, full=False):
    """The issues of a project trigger's scope and what blocks each open one (bt-github.project_read's answer). Read with
    ETags page by page; every page unchanged and not full gives "unchanged". Each open issue gets its child count
    (GraphQL), its author's facts and its Blocked by issues. Never issue bodies, never tokens."""
    if (milestone is None) == (label is None):
        return {"status": "error", "error": "give a milestone or a label"}
    if milestone is not None and (not isinstance(milestone, int) or isinstance(milestone, bool) or not 1 <= milestone <= 1000000):
        return {"status": "error", "error": "bad milestone number"}
    if label is not None and (not isinstance(label, str) or not LABEL_RE.match(label)):
        return {"status": "error", "error": "bad label"}
    etags = etags or []
    if not isinstance(etags, list) or len(etags) > TRIG_PAGES or not all(e is None or (isinstance(e, str) and len(e) < 200) for e in etags):
        return {"status": "error", "error": "bad etags"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    pid = ctx[1]["project_id"]
    try:
        q = {"issue_type": "issue", "state": "all", "order_by": "created_at", "sort": "asc", "per_page": 100}
        if milestone is not None:
            m = _milestone(ctx, milestone)
            if not m["exists"]:
                return {"status": "auth", "error": f"the project has no milestone {milestone} any more"}
            q["milestone"] = m["title"]
        else:
            q["labels"] = label
        pages, new_etags, changed, complete = {}, [], bool(full), False
        for page in range(1, TRIG_PAGES + 1):
            old = etags[page - 1] if page - 1 < len(etags) and not full else None
            st, data, h = _get(ctx, f"/projects/{pid}/issues", {**q, "page": page}, old)
            if st == 304:
                pages[page] = None
                new_etags.append(old)
                if page == len(etags):
                    complete = True
                    break
                continue
            if not isinstance(data, list):
                return {"status": "error", "error": "GitLab's issue list wasn't a list"}
            changed = True
            pages[page] = data
            new_etags.append(h.get("etag"))
            if len(data) < 100:
                complete = True
                break
        if len(new_etags) != len(etags):
            changed = True
        if not changed:
            return {"status": "unchanged", "etags": new_etags}
        for page, data in list(pages.items()):
            if data is None:
                _st, data, h = _get(ctx, f"/projects/{pid}/issues", {**q, "page": page})
                pages[page] = data if isinstance(data, list) else []
                new_etags[page - 1] = h.get("etag")
        raw = [x for page in sorted(pages) for x in pages[page] if isinstance(x, dict) and isinstance(x.get("iid"), int)]
        known = {}
        for x in raw:
            s_, r_ = _state(x)
            known[x["iid"]] = {"state": s_, "state_reason": r_}
        open_ = [x["iid"] for x in raw if x.get("state") == "opened"]
        kids = _children(ctx, open_) if open_ else {}
        issues = []
        for x in raw:
            is_open = x.get("state") == "opened"
            v = _issue_view(ctx, x, who=is_open)
            i = {k: v[k] for k in ("number", "title", "url", "state", "state_reason", "author", "author_type",
                                   "author_association", "author_role", "is_pr")}
            i.update({"sub_issues": kids.get(x["iid"], 0), "blocked_by_total": 0, "blocked_by": []})
            if is_open:
                _blockers(ctx, v, known, x.get("description") or "")
                i["blocked_by_total"], i["blocked_by"] = v["blocked_by_total"], v["blocked_by"]
                if "blocked_by_error" in v:
                    i["blocked_by_error"] = v["blocked_by_error"]
            issues.append(i)
    except _Fail as e:
        return e.answer
    except GitLabError as e:
        return _err(e)
    return {"status": "ok", "etags": new_etags, "issues": issues, "complete": complete}


def issue_update(repo, number, comment=None, close=False, remove_label=None, close_tasks=None):
    """Keep the issue that started a run up to date: add a comment, remove the trigger's label, close it. Each part is
    tried on its own; the answer says which worked. Never reopens or edits anything else. Turtle token.
    close_tasks: task numbers the run's brief listed; with close, each one still an open Task child of this issue is
    closed too. Nothing else is closed."""
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        return {"status": "error", "error": "bad issue number"}
    if comment is not None and (not isinstance(comment, str) or not comment.strip()):
        return {"status": "error", "error": "bad comment"}
    if remove_label is not None and (not isinstance(remove_label, str) or not LABEL_RE.match(remove_label)):
        return {"status": "error", "error": "bad label"}
    if not isinstance(close, bool):
        return {"status": "error", "error": "close: true or false"}
    if close_tasks is not None and (not isinstance(close_tasks, list) or len(close_tasks) > TASKS_MAX or not all(
            isinstance(x, int) and not isinstance(x, bool) and x > 0 for x in close_tasks)):
        return {"status": "error", "error": "close_tasks: a list of task numbers"}
    ctx, fail = _trig_project(repo)
    if fail:
        return fail
    d, p, tok, path = ctx
    base = f"/projects/{p['project_id']}/issues/{number}"
    done, errors = [], []

    def call(part, method, sub, body):
        try:
            st, j, _h = request(d, method, base + sub, tok, body)
        except GitLabError as e:
            errors.append(f"{part}: {e}")
            return
        if 200 <= st < 300:
            done.append(part)
        else:
            msg = (j or {}).get("message") if isinstance(j, dict) else None
            errors.append(f"{part}: GitLab answered {st}{': ' + str(msg)[:200] if msg else ''}")

    if comment:
        call("comment", "POST", "/notes", {"body": comment[:ISSUE_NOTE_MAX]})
    if remove_label:
        call("label", "PUT", "", {"remove_labels": remove_label})
    closed_tasks = []
    if close:
        call("close", "PUT", "", {"state_event": "close"})
        if "close" in done and close_tasks:
            # its tasks (sub-tasks) are part of the issue's work: closed with it, after the merge (owner, 2026-12-24)
            try:
                tasks = {}
                _children(ctx, [number], tasks)
                for t in tasks.get(number, []):
                    if t["state"] != "open" or t["number"] not in close_tasks:
                        continue
                    try:
                        st, j, _h = request(d, "PUT", f"/projects/{p['project_id']}/issues/{t['number']}", tok, {"state_event": "close"})
                    except GitLabError as e:
                        errors.append(f"task #{t['number']}: {e}")
                        continue
                    if 200 <= st < 300:
                        closed_tasks.append(t["number"])
                    else:
                        errors.append(f"task #{t['number']}: GitLab answered {st}")
            except _Fail as e:
                errors.append(f"tasks: {e.answer.get('error') or e.answer.get('status')}")
    return {"status": "error" if errors and not done else "ok", "done": done,
            **({"tasks_closed": closed_tasks} if closed_tasks else {}),
            **({"error": "; ".join(errors)[:600]} if errors else {})}


# ---------- backups to a private GitLab project (#159, ADR 0025 and 0045) ----------
# The owner chooses one private project for backups only. Box Turtle makes its own backup token there (Maintainer, api:
# GitLab lets only Maintainers commit to a new project's default branch, and one commit per backup through the commits
# API needs api; owner's decision, 2026-12-24) from the setup token, rotates it with the others and revokes it when the
# project changes or GitLab is disconnected. Before every backup and every restore read the project is checked again
# (fail closed): the token works and is Maintainer, the project is private, and no turtle or merger token exists for it.
BACKUP_MAX_BYTES = 20 * 1024 * 1024
BACKUP_MAX_FILES = 2000
BACKUP_PATH_RE = re.compile(r"^(box-turtle-backup\.json|README\.md|turtles\.json|settings\.json|models\.json"
                            r"|profiles/[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.json|workflows/[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.json)$")
TREE_PAGES = 30


def _blob_sha(data):
    import hashlib
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _backup_public(d):
    b = d.get("backup") or {}
    if not b.get("repo"):
        return None
    t = b.get("token") or {}
    return {"repo": b["repo"], "path": b.get("path"), "url": f"{d.get('url')}/{b.get('path')}", "project_id": b.get("project_id"),
            "expires": t.get("expires"), "role": ROLE_NAME.get(t.get("access_level")), "bot": t.get("username"),
            "error": b.get("error")}


def _granted(d, repo):
    """The made turtle or merger tokens for a project (a profile gives turtles access to it)."""
    for r, p in (d.get("projects") or {}).items():
        if r.lower() == repo.lower() and any(p.get(x) for x in ROLES):
            return True
    return False


def backup_set(repo):
    """Choose the backup project: it must be private and no profile may give turtles access to it. Makes the backup
    token (or keeps a working one for the same project) and revokes the one of a project chosen before."""
    path = _project_path(repo)
    with _Lock():
        d = _load()
        setup = (d.get("setup") or {}).get("token")
        if not setup:
            raise GitLabError("GitLab isn't connected on this Box Turtle", "not_connected")
        if _granted(d, repo):
            raise GitLabError(f"a profile gives turtles access to {path}, so it can't hold your backups. Choose a "
                              "project for backups only", "refused")
        info = _ok(d, "GET", f"/projects/{enc(path)}", setup, what=f"Finding {path}")
        if not isinstance(info, dict) or not info.get("id"):
            raise GitLabError(f"Finding {path}: GitLab's answer had no project")
        if info.get("visibility") != "private":
            raise GitLabError(f"{path} is {info.get('visibility') or 'not private'}. Backups go only to a private project: "
                              "make it private in GitLab (Settings → General → Visibility), then save again", "refused")
        repo = PREFIX + (info.get("path_with_namespace") or path)
        old = d.get("backup") or {}
        notes = []
        if old.get("repo", "").lower() == repo.lower() and (old.get("token") or {}).get("token"):
            tok = old["token"]
        else:
            tok = _make_token(d, info["id"], "backup", setup, path)
            if (old.get("token") or {}).get("id"):
                try:
                    _revoke_token(d, old["project_id"], old["token"]["id"], setup)
                except (GitLabError, KeyError) as e:
                    notes.append(f"the old backup token for {old.get('path')}: {e}")
        d["backup"] = {"repo": repo, "project_id": info["id"], "path": info.get("path_with_namespace") or path, "token": tok,
                       "set": int(time.time())}
        _save(d)
    return {"ok": True, "backup": _backup_public(d), "not_revoked": notes}


def backup_clear():
    """Stop backing up to GitLab: revoke the backup token and forget the project. Its backups stay in GitLab."""
    with _Lock():
        d = _load()
        b = d.pop("backup", None) or {}
        notes = []
        setup = (d.get("setup") or {}).get("token")
        if (b.get("token") or {}).get("id"):
            try:
                if not setup:
                    raise GitLabError("no setup token")
                _revoke_token(d, b["project_id"], b["token"]["id"], setup)
            except (GitLabError, KeyError) as e:
                notes.append(f"the backup token for {b.get('path')}: {e}")
        if d.get("url"):
            _save(d)
    return {"ok": True, "not_revoked": notes}


def _backup_target():
    """(conf, backup entry, token, project info), after the checks. Fails closed with the reason."""
    d = _load()
    b = d.get("backup") or {}
    tok = (b.get("token") or {}).get("token")
    if not d.get("url") or not (d.get("setup") or {}).get("token"):
        raise GitLabError("GitLab isn't connected on this Box Turtle", "not_connected")
    if not b.get("repo") or not tok:
        raise GitLabError("no GitLab backup project is set: choose one in Connections → Backups", "not_set")
    path = b.get("path")
    st, info, _ = request(d, "GET", f"/projects/{b['project_id']}", tok)
    if st == 401:
        raise GitLabError(f"GitLab refused the backup token for {path} (revoked or expired): save the backup project "
                          "again to make a new one", "auth", st)
    if st != 200 or not isinstance(info, dict):
        raise GitLabError(f"couldn't check {path}: GitLab answered {st}", "refused", st)
    if info.get("visibility") != "private":
        raise GitLabError(f"{path} is not private any more ({info.get('visibility')}); backups stop until it is private "
                          "again (and check what was already pushed)", "refused")
    level = _member_level(d, b["project_id"], (b.get("token") or {}).get("bot"), tok) if (b.get("token") or {}).get("bot") else None
    if (level or 0) < MAINTAINER:
        raise GitLabError(f"the backup token for {path} is {_role_name(level or 0)[:-1] if level else 'not a member'}, "
                          "below Maintainer: save the backup project again to make a new one", "refused")
    if _granted(d, b["repo"]):
        raise GitLabError(f"a profile gives turtles access to {path}, so turtles could be given your backups; remove it "
                          "from that profile, or choose another backup project", "refused")
    return d, b, tok, info


def _tree(d, tok, pid, ref):
    """{path: blob sha} of a commit or branch, or None when the project is empty (404)."""
    out = {}
    for page in range(1, TREE_PAGES + 1):
        st, j, h = request(d, "GET", f"/projects/{pid}/repository/tree", tok,
                           query={"ref": ref, "recursive": "true", "per_page": 100, "page": page})
        if st == 404:
            return None if page == 1 else out
        if st != 200 or not isinstance(j, list):
            raise GitLabError(f"reading the backup project's files: GitLab answered {st}", "refused", st)
        for x in j:
            if isinstance(x, dict) and x.get("type") == "blob":
                out[x.get("path")] = x.get("id")
        if len(j) < 100:
            return out
    raise GitLabError("the backup project has too many files to read")


def backup_push(files, message):
    """Commit exactly these files (path -> bytes) as the new tip of the backup project's default branch: one commit
    with create, update and delete actions; unchanged files aren't sent, an unchanged backup makes no commit. Every
    file is read back and checked."""
    if not isinstance(files, dict) or "README.md" not in files or "box-turtle-backup.json" not in files:
        raise GitLabError("a backup needs its manifest and README")
    if len(files) > BACKUP_MAX_FILES or sum(len(v) for v in files.values()) > BACKUP_MAX_BYTES:
        raise GitLabError("the backup is larger than 20 MB")
    for path in files:
        if not BACKUP_PATH_RE.match(path):
            raise GitLabError(f"unexpected file in backup: {path[:100]}")
    d, b, tok, info = _backup_target()
    pid, branch = b["project_id"], info.get("default_branch") or "main"
    have = _tree(d, tok, pid, branch) if not info.get("empty_repo") else None
    want = {p: _blob_sha(v) for p, v in files.items()}
    actions = []
    for p in sorted(files):
        if have is None or p not in have:
            act = "create"
        elif have[p] != want[p]:
            act = "update"
        else:
            continue
        actions.append({"action": act, "file_path": p, "content": base64.b64encode(files[p]).decode(), "encoding": "base64"})
    for p in sorted(have or {}):
        if p not in files and BACKUP_PATH_RE.match(p):
            actions.append({"action": "delete", "file_path": p})
    if not actions:
        st, br, _ = request(d, "GET", f"/projects/{pid}/repository/branches/{enc(branch)}", tok)
        head = (br or {}).get("commit", {}).get("id") if st == 200 and isinstance(br, dict) else None
        return {"repo": b["repo"], "changed": False, "commit": head}
    c = _ok(d, "POST", f"/projects/{pid}/repository/commits", tok,
            {"branch": branch, "commit_message": message[:200], "actions": actions}, what="Committing the backup")
    sha = (c or {}).get("id") if isinstance(c, dict) else None
    if not isinstance(sha, str) or not SHA40.match(sha):
        raise GitLabError("Committing the backup: GitLab's answer had no commit")
    back = _tree(d, tok, pid, sha) or {}
    wrong = [p for p in files if back.get(p) != want[p]] + [p for p in back if BACKUP_PATH_RE.match(p) and p not in files]
    if wrong:
        raise GitLabError(f"GitLab stored the backup differently than sent ({wrong[0]}); check the backup project")
    return {"repo": b["repo"], "changed": True, "commit": sha, "url": f"{d['url']}/{b['path']}/-/commit/{sha}"}


def backup_versions(limit=50):
    """The latest backups (commits on the default branch), newest first."""
    d, b, tok, info = _backup_target()
    if info.get("empty_repo"):
        return {"repo": b["repo"], "versions": []}
    st, j, _ = request(d, "GET", f"/projects/{b['project_id']}/repository/commits", tok,
                       query={"ref_name": info.get("default_branch") or "main", "per_page": int(limit)})
    if st == 404:
        return {"repo": b["repo"], "versions": []}
    if st != 200 or not isinstance(j, list):
        raise GitLabError(f"reading the backups: GitLab answered {st}", "refused", st)
    return {"repo": b["repo"], "versions": [{"commit": c.get("id"), "time": c.get("committed_date") or c.get("created_at"),
                                             "message": str(c.get("title") or c.get("message") or "").split("\n")[0][:200]}
                                            for c in j if isinstance(c, dict) and SHA40.match(str(c.get("id") or ""))]}


def backup_fetch(sha):
    """The backup files of one version (path -> bytes), each checked against its git checksum. Known paths only; size
    limits as for a backup."""
    if not isinstance(sha, str) or not SHA40.match(sha):
        raise GitLabError("give the full 40-character commit SHA")
    d, b, tok, info = _backup_target()
    pid = b["project_id"]
    st, c, _ = request(d, "GET", f"/projects/{pid}/repository/commits/{sha}", tok)
    if st != 200 or not isinstance(c, dict) or c.get("id") != sha:
        raise GitLabError(f"this backup version isn't in {b['path']}", "refused", st)
    tree = _tree(d, tok, pid, sha) or {}
    paths = [p for p in sorted(tree) if BACKUP_PATH_RE.match(p)]
    if len(paths) > BACKUP_MAX_FILES:
        raise GitLabError("this backup has too many files to read")
    out, total = {}, 0
    for p in paths:
        st, data, _ = request(d, "GET", f"/projects/{pid}/repository/blobs/{tree[p]}/raw", tok, raw=True)
        if st != 200 or not isinstance(data, bytes):
            raise GitLabError(f"reading {p} from the backup: GitLab answered {st}", "refused", st)
        total += len(data)
        if total > BACKUP_MAX_BYTES:
            raise GitLabError("this backup is larger than 20 MB")
        if _blob_sha(data) != tree[p]:
            raise GitLabError(f"{p} in this backup doesn't match its checksum")
        out[p] = data
    return {"repo": b["repo"], "commit": sha, "time": c.get("committed_date") or c.get("created_at"), "files": out}


def backup_status():
    """state: not_connected | not_set | attention (error) | ready (the project checked: private, dedicated)."""
    try:
        d = _load()
    except GitLabError as e:
        return {"state": "attention", "error": str(e)}
    if not d.get("url") or not (d.get("setup") or {}).get("token"):
        return {"state": "not_connected"}
    pub = _backup_public(d)
    if not pub:
        return {"state": "not_set"}
    try:
        _backup_target()
        return {"state": "ready", "repo": pub["repo"], "repo_url": pub["url"], "backup": pub}
    except GitLabError as e:
        return {"state": "attention", "error": str(e), "repo": pub["repo"], "repo_url": pub["url"], "backup": pub}


# ---------- the proxy ----------
# Deny by default. Each rule: (method, route regex after /api/v4/projects/:p, needs write).
API_PROJECT_RULES = [
    ("GET", r"", False),
    ("GET", r"/issues", False),
    ("GET", r"/issues/\d+", False),
    ("GET", r"/issues/\d+/notes", False),
    ("POST", r"/issues/\d+/notes", True),
    ("GET", r"/merge_requests", False),
    ("POST", r"/merge_requests", True),
    ("GET", r"/merge_requests/\d+", False),
    ("PUT", r"/merge_requests/\d+", True),
    ("GET", r"/merge_requests/\d+/notes", False),
    ("POST", r"/merge_requests/\d+/notes", True),
    ("GET", r"/repository/branches", False),
    ("GET", r"/repository/branches/[^/]+", False),
]
API_PLAIN = {("GET", "/api/v4/user"), ("GET", "/api/v4/version")}
MR_EDIT_KEYS = {"title", "description", "labels", "add_labels", "remove_labels"}
REFUSED_NOTE = {
    "approve": "turtles can't approve merge requests: GitLab approvals aren't review in Box Turtle",
    "unapprove": "turtles can't approve merge requests: GitLab approvals aren't review in Box Turtle",
    "merge": "turtles can't merge: you approve and merge in the Box Turtle dashboard",
}
GIT_RE = re.compile(r"^/(?P<p>[A-Za-z0-9_.\-/]+?)(?:\.git)?/(?P<op>info/refs|git-upload-pack|git-receive-pack)$")
API_PROJ_RE = re.compile(r"^/api/v4/projects/(?P<p>[^/]+)(?P<rest>(/[^/]+)*)$")
DROP_IN = {"authorization", "private-token", "job-token", "cookie", "proxy-authorization", "host", "connection",
           "keep-alive", "te", "upgrade", "proxy-connection", "x-forwarded-for", "x-forwarded-host",
           "x-forwarded-proto", "forwarded", "expect"}
DROP_OUT = {"connection", "keep-alive", "set-cookie", "proxy-connection", "transfer-encoding", "content-length"}
IDLE_S, CONNECT_S, HEAD_MAX = 600, 30, 64 * 1024


class Refusal(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


def _reply(writer, status, msg):
    body = json.dumps({"message": f"Box Turtle: {msg}"}).encode()
    reason = {400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 502: "Bad Gateway",
              503: "Service Unavailable", 504: "Gateway Timeout"}.get(status, "Error")
    writer.write(f"HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                 "Connection: close\r\n\r\n".encode() + body)


async def _read_head(reader):
    head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 60)
    if len(head) > HEAD_MAX:
        raise ValueError("headers too large")
    lines = head.decode("latin-1").split("\r\n")
    first = lines[0].split(" ")
    if len(first) != 3 or not first[2].startswith("HTTP/1."):
        raise ValueError("not HTTP/1.x")
    hdrs = []
    for l in lines[1:]:
        if ":" in l:
            k, v = l.split(":", 1)
            hdrs.append((k.strip(), v.strip()))
    return first[0], first[1], hdrs


def _hget(hdrs, name):
    name = name.lower()
    return next((v for k, v in hdrs if k.lower() == name), None)


def _match_project(raw, grant, d):
    """The granted gitlab: identity a path or numeric id names, or None."""
    projects = d.get("projects") or {}
    name = urllib.parse.unquote(raw)
    for repo in grant:
        p = projects.get(repo) or {}
        if raw.isdigit() and str(p.get("project_id")) == raw:
            return repo
        if not raw.isdigit() and name.lower() in {_project_path(repo).lower(), str(p.get("path") or "").lower()}:
            return repo
    return None


def decide(method, target, grant, d, body=None):
    """What one turtle request may do. grant: {gitlab: identity: "read" | "write"}. Returns (repo, kind) with kind
    "git" or "api"; raises Refusal. body: the request body when the route needs it checked (PUT/POST on MRs)."""
    u = urllib.parse.urlsplit(target)
    path, query = u.path, urllib.parse.parse_qs(u.query, keep_blank_values=True)
    if ".." in path or "//" in path:
        raise Refusal(400, "bad path")
    m = GIT_RE.match(path)
    if m and not path.startswith("/api/"):
        repo = _match_project(m.group("p"), grant, d)
        if not repo:
            raise Refusal(403, f"this turtle has no access to {m.group('p')}")
        svc = (query.get("service") or [""])[0] if m.group("op") == "info/refs" else m.group("op")
        if (m.group("op") == "info/refs" and method != "GET") or (m.group("op") != "info/refs" and method != "POST"):
            raise Refusal(405, "only git's own requests reach the repository")
        if svc == "git-upload-pack":
            return repo, "git"
        if svc == "git-receive-pack":
            if grant[repo] != "write":
                raise Refusal(403, f"this turtle may only read {_project_path(repo)}, not push to it")
            return repo, "git"
        raise Refusal(403, "only git fetch and push reach the repository")
    if (method, path) in API_PLAIN:
        if not grant:
            raise Refusal(403, "this turtle has no GitLab projects")
        return next(iter(grant)), "api"
    m = API_PROJ_RE.match(path)
    if not m:
        if path.startswith("/api/v4/usage_data") or path == "/api/v4/metadata":
            raise Refusal(403, "glab telemetry is off for turtles")
        if path.startswith("/api/graphql"):
            raise Refusal(403, "turtles use GitLab's REST API through Box Turtle, not GraphQL")
        raise Refusal(403, f"turtles can't use {method} {path}")
    repo = _match_project(m.group("p"), grant, d)
    if not repo:
        raise Refusal(403, f"this turtle has no access to {urllib.parse.unquote(m.group('p'))}")
    rest = m.group("rest")
    last = rest.rsplit("/", 1)[-1] if rest else ""
    if re.match(r"^/merge_requests/\d+/(approve|unapprove|merge)$", rest):
        raise Refusal(403, REFUSED_NOTE[last])
    rule = next((r for r in API_PROJECT_RULES if r[0] == method and re.fullmatch(r[1], rest)), None)
    if not rule:
        raise Refusal(403, f"turtles can't use {method} {rest or '/'} on a project")
    if rule[2] and grant[repo] != "write":
        raise Refusal(403, f"this turtle may only read {_project_path(repo)}")
    if method in ("PUT", "POST") and "merge_requests" in rest and not rest.endswith("/notes"):
        keys = _body_keys(body) | set(query)
        if method == "PUT" and keys - MR_EDIT_KEYS:
            raise Refusal(403, "a turtle may change a merge request's title, description and labels only "
                               f"(not {', '.join(sorted(keys - MR_EDIT_KEYS))})")
        # glab always names the target project: allowed when it is the turtle's own project (#156), never another
        own = str(((d.get("projects") or {}).get(repo) or {}).get("project_id"))
        targets = _body_values(body, "target_project_id") + query.get("target_project_id", [])
        if method == "POST" and ({"merge_when_pipeline_succeeds", "auto_merge"} & keys or any(t != own for t in targets)):
            raise Refusal(403, "a turtle opens merge requests in its own project, without automatic merging")
    return repo, "api"


def _body_values(body, key):
    """Every value a JSON or form body gives for key (a turtle could repeat it), as text."""
    if not body:
        return []
    try:
        j = json.loads(body)
        if isinstance(j, dict):
            return [str(j[key])] if key in j else []
    except ValueError:
        pass
    try:
        return urllib.parse.parse_qs(body.decode("latin-1"), keep_blank_values=True).get(key, [])
    except Exception:
        return ["?"]


def _body_keys(body):
    if not body:
        return set()
    try:
        j = json.loads(body)
        if isinstance(j, dict):
            return set(j)
    except ValueError:
        pass
    try:
        return {k.split("[", 1)[0] for k in urllib.parse.parse_qs(body.decode("latin-1"), keep_blank_values=True)}
    except Exception:
        return {"?"}


async def _read_body(reader, hdrs):
    """The whole request body (only for routes that check it). Content-Length or chunked."""
    if "chunked" in (_hget(hdrs, "transfer-encoding") or "").lower():
        out = b""
        while True:
            line = await asyncio.wait_for(reader.readline(), IDLE_S)
            n = int(line.split(b";")[0].strip() or b"0", 16)
            if n == 0:
                await reader.readline()
                return out
            out += await asyncio.wait_for(reader.readexactly(n), IDLE_S)
            await reader.readline()
    n = int(_hget(hdrs, "content-length") or 0)
    return await asyncio.wait_for(reader.readexactly(n), IDLE_S) if n > 0 else b""


async def _pipe_body(reader, uw, hdrs):
    """Stream a request body to the upstream as it arrives, keeping its framing (git pushes are chunked)."""
    if "chunked" in (_hget(hdrs, "transfer-encoding") or "").lower():
        while True:
            line = await asyncio.wait_for(reader.readline(), IDLE_S)
            uw.write(line)
            n = int(line.split(b";")[0].strip() or b"0", 16)
            if n == 0:
                while True:   # trailers, then the blank line
                    t = await asyncio.wait_for(reader.readline(), IDLE_S)
                    uw.write(t)
                    if t in (b"\r\n", b"\n", b""):
                        break
                await uw.drain()
                return
            left = n + 2
            while left:
                chunk = await asyncio.wait_for(reader.read(min(left, 64 * 1024)), IDLE_S)
                if not chunk:
                    raise ConnectionError("body ended early")
                uw.write(chunk)
                left -= len(chunk)
                await uw.drain()
    else:
        left = int(_hget(hdrs, "content-length") or 0)
        while left > 0:
            chunk = await asyncio.wait_for(reader.read(min(left, 64 * 1024)), IDLE_S)
            if not chunk:
                raise ConnectionError("body ended early")
            uw.write(chunk)
            left -= len(chunk)
            await uw.drain()


async def _read_resp_head(ur):
    head = await asyncio.wait_for(ur.readuntil(b"\r\n\r\n"), IDLE_S)
    lines = head.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ", 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/1."):
        raise ValueError("not HTTP/1.x")
    hdrs = []
    for l in lines[1:]:
        if ":" in l:
            k, v = l.split(":", 1)
            hdrs.append((k.strip(), v.strip()))
    return int(parts[1]), parts[2] if len(parts) > 2 else "", hdrs


async def _read_resp_body(ur, hdrs):
    if "chunked" in (_hget(hdrs, "transfer-encoding") or "").lower():
        return await _read_body(ur, hdrs)
    n = _hget(hdrs, "content-length")
    if n is not None:
        return await asyncio.wait_for(ur.readexactly(int(n)), IDLE_S) if int(n) > 0 else b""
    out = b""
    while True:
        c = await asyncio.wait_for(ur.read(64 * 1024), IDLE_S)
        if not c:
            return out
        out += c


async def proxy(get_grant, base, reader, writer, log, tag):
    """Forward one turtle request to GitLab. get_grant() -> {gitlab: identity: "read"|"write"} or None, read fresh
    for this request (None: the turtle stopped). base: the URL the turtle uses for the proxy, written into responses
    in place of GitLab's own address. One request per connection."""
    t0, status, what = time.time(), None, "-"
    try:
        try:
            method, target, hdrs = await _read_head(reader)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ValueError, UnicodeError):
            _reply(writer, 400, "bad request")
            status = 400
            return
        what = f"{method} {urllib.parse.urlsplit(target).path[:200]}"
        grant = get_grant()
        if grant is None:
            _reply(writer, 403, "this turtle has stopped")
            status = 403
            return
        try:
            d = _load()
        except GitLabError:
            d = {}
        if not (d.get("setup") or {}).get("token"):
            _reply(writer, 503, "GitLab isn't connected on this Box Turtle")
            status = 503
            return
        needs_body = method in ("PUT", "POST") and "/merge_requests" in target and not target.split("?")[0].endswith("/notes")
        body = await _read_body(reader, hdrs) if needs_body else None
        try:
            repo, kind = decide(method, target, grant, d, body)
        except Refusal as e:
            _reply(writer, e.status, str(e))
            status = e.status
            return
        token = (((d.get("projects") or {}).get(repo) or {}).get("turtle") or {}).get("token")
        if not token:
            _reply(writer, 503, f"Box Turtle has no token for {_project_path(repo)} yet: approve the profile again "
                                "in the dashboard, or see Connections")
            status = 503
            return
        host, port, root, addr = _target(d)
        try:
            ur, uw = await asyncio.wait_for(asyncio.open_connection(
                addr, port, ssl=ssl_context(d.get("ca") or ""), server_hostname=host, limit=HEAD_MAX), CONNECT_S)
        except (OSError, asyncio.TimeoutError, ssl.SSLError) as e:
            err = _tls_error(e, host) if isinstance(e, ssl.SSLError) else GitLabError(f"can't reach GitLab ({e})")
            _reply(writer, 502, str(err))
            status = 502
            return
        try:
            out = [f"{method} {root}{target} HTTP/1.1", f"Host: {host}" + (f":{port}" if port != 443 else ""),
                   "Connection: close"]
            for k, v in hdrs:
                kl = k.lower()
                if kl in DROP_IN or (kind == "api" and kl == "accept-encoding"):
                    continue
                if body is not None and kl in ("content-length", "transfer-encoding"):
                    continue
                out.append(f"{k}: {v}")
            if kind == "git":
                out.append("Authorization: Basic " + base64.b64encode(f"oauth2:{token}".encode()).decode())
            else:
                out.append(f"PRIVATE-TOKEN: {token}")
            if body is not None:
                out.append(f"Content-Length: {len(body)}")
            uw.write(("\r\n".join(out) + "\r\n\r\n").encode("latin-1"))
            if body is not None:
                uw.write(body)
            else:
                await _pipe_body(reader, uw, hdrs)
            await uw.drain()
            try:
                status, reason, rh = await _read_resp_head(ur)
            except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ValueError):
                _reply(writer, 502, "GitLab sent no valid answer")
                status = 502
                return
            if 300 <= status < 400:
                _reply(writer, 502, f"GitLab answered with a redirect (HTTP {status}); Box Turtle doesn't follow redirects")
                return
            mine = d["url"]
            if kind == "api":
                rb = await _read_resp_body(ur, rh)
                rb = rb.replace(mine.encode(), base.encode()).replace(mine.replace("/", "\\/").encode(),
                                                                      base.replace("/", "\\/").encode())
                writer.write(f"HTTP/1.1 {status} {reason}\r\n".encode("latin-1"))
                for k, v in rh:
                    if k.lower() not in DROP_OUT:
                        writer.write(f"{k}: {v.replace(mine, base)}\r\n".encode("latin-1"))
                writer.write(f"Content-Length: {len(rb)}\r\nConnection: close\r\n\r\n".encode() + rb)
                await writer.drain()
            else:   # git: the pack stream passes through untouched, framing and all
                writer.write(f"HTTP/1.1 {status} {reason}\r\n".encode("latin-1"))
                for k, v in rh:
                    if k.lower() not in ("connection", "keep-alive", "set-cookie", "proxy-connection"):
                        writer.write(f"{k}: {v}\r\n".encode("latin-1"))
                writer.write(b"Connection: close\r\n\r\n")
                await writer.drain()
                while True:
                    chunk = await asyncio.wait_for(ur.read(64 * 1024), IDLE_S)
                    if not chunk:
                        break
                    writer.write(chunk)
                    await writer.drain()
        finally:
            uw.close()
    except asyncio.TimeoutError:
        if status is None:
            _reply(writer, 504, "GitLab took too long")
        status = status or 504
    except (ConnectionError, OSError):
        pass
    except Exception as e:
        log(f"{tag}: GitLab proxy error {e!r}")
    finally:
        try:
            await writer.drain()
        except Exception:
            pass
        writer.close()
        log(f"{tag}: GitLab {what} -> {status} in {time.time() - t0:.1f}s")


def main(argv):
    try:
        if argv[1:2] == ["status"]:
            print(json.dumps(status(), indent=1))
        else:
            print(__doc__)
            return 2
    except GitLabError as e:
        print(f"bt-gitlab: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
