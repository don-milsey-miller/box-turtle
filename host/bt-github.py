#!/usr/bin/env python3
"""bt-github.py: GitHub App access for Box Turtle turtles. Python stdlib + openssl CLI.

Three GitHub Apps (ADR 0024, 0025). The host keeps all private keys.
  * turtle app: turtles get installation tokens that expire after 1 hour, limited to their profile's repositories
    and access level. Never allowed to update a locked main branch.
  * merger app: merges a pull request only after the owner pressed Approve and merge, and locks main (a ruleset that
    lets only the merger app and repository admins update it). Its tokens never leave the host.
  * backup app (optional, ADR 0025): contents write on one private repository, for the owner's opt-in backups.
    Its tokens never leave the host; turtles can never be given that repository.
See docs/architecture.md and docs/backup.md.

  python3 -I bt-github.py setup --app-id N --key FILE.pem   # manual alternative to the dashboard: store the key
  python3 -I bt-github.py setup-merger --app-id N --key FILE.pem   # the same for the merger app
  python3 -I bt-github.py disconnect                        # forget the app (key and settings) on this computer
  python3 -I bt-github.py status                            # app, account, installed repositories (no secrets)
  python3 -I bt-github.py check OWNER/REPO [read|write]      # mint a token for one repo and test it (prints no token)

Files (mode 600, folder 700): ~/.config/box-turtle/credentials/github-app.pem, github-app.json (turtle app),
github-merger.pem, github-merger.json (merger app), github-backup.pem, github-backup.json (backup app)
"""
import base64, calendar, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request

CRED_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "box-turtle", "credentials")
KEY = os.path.join(CRED_DIR, "github-app.pem")
CONF = os.path.join(CRED_DIR, "github-app.json")
MERGER_KEY = os.path.join(CRED_DIR, "github-merger.pem")
MERGER_CONF = os.path.join(CRED_DIR, "github-merger.json")
BACKUP_KEY = os.path.join(CRED_DIR, "github-backup.pem")
BACKUP_CONF = os.path.join(CRED_DIR, "github-backup.json")
APPS = {"turtle": (KEY, CONF), "merger": (MERGER_KEY, MERGER_CONF), "backup": (BACKUP_KEY, BACKUP_CONF)}
RULESET_NAME = "Box Turtle: only approved merges update main"
ADMIN_ROLE = 5   # GitHub's built-in repository role id for "admin" (ruleset bypass actor)
API = "https://api.github.com"
REPO_RE = re.compile(r"^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$")
PERMISSIONS = {
    "read": {"contents": "read", "metadata": "read"},
    "write": {"contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read"},
    # host-side lookups of pull requests (the approval gate), never given to a turtle
    "prread": {"contents": "read", "pull_requests": "read", "metadata": "read"},
    # merger app only, never given to a turtle
    "merge": {"contents": "write", "pull_requests": "write", "metadata": "read"},
    "admin": {"administration": "write", "metadata": "read"},
    # backup app only (ADR 0025), never given to a turtle
    "backup": {"contents": "write", "metadata": "read"},
    # host-side polling for workflow triggers (ADR 0030): reads issues and their events, never given to a turtle
    "issues": {"issues": "read", "metadata": "read"},
    # host-side notes on the issue that started a run (#113): comment, close, remove the trigger label; never given to a turtle
    "issuenote": {"issues": "write", "metadata": "read"},
}
MERGER_PERMISSIONS = {"contents": "write", "pull_requests": "write", "administration": "write", "metadata": "read"}
BACKUP_PERMISSIONS = {"contents": "write", "metadata": "read"}
REUSE_MIN_SECONDS = 15 * 60
_cache = {}
# Whether main is locked, per (repo, branch), remembered briefly (#58): the approval gate asks about every pull request
# every 20 seconds, and each check mints and revokes an admin token and reads every ruleset. Box Turtle's own Lock
# main clears it; a change made on GitHub shows within LOCK_TTL. Connections always asks GitHub afresh.
LOCK_TTL = 120
_lock_cache = {}


class GitHubError(Exception):
    """A GitHub App problem; .code: 3 = not set up, 5 = not installed, 6 = merger app not set up, 7 = backup app not
    set up."""
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def _b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _jwt(conf):
    """App JWT (RS256), valid 9 minutes, backdated 60 s for clock skew. Signed with the openssl CLI, with the key of
    the app the settings belong to (conf["_app"]: turtle or merger)."""
    key = APPS[conf.get("_app", "turtle")][0]
    now = int(time.time())
    head = _b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    body = _b64url(json.dumps({"iat": now - 60, "exp": now + 540, "iss": str(conf["app_id"])}).encode())
    signing_input = f"{head}.{body}".encode()
    r = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key], input=signing_input, capture_output=True)
    if r.returncode != 0:
        raise GitHubError(f"openssl could not sign with {key}: {r.stderr.decode(errors='replace')[:200]}")
    return f"{head}.{body}.{_b64url(r.stdout)}"


def _api(method, path, auth, body=None):
    req = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(),
        headers={"accept": "application/vnd.github+json", "x-github-api-version": "2022-11-28",
                 "user-agent": "box-turtle-bt-github", **({"authorization": auth} if auth else {}),
                 **({"content-type": "application/json"} if body is not None else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return json.loads(raw) if raw.strip() else {}   # 204 No Content (DELETE) has no body
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        err = GitHubError(f"GitHub {method} {path.split('?')[0]} failed ({e.code}): {detail}")
        err.http = e.code
        raise err
    except (urllib.error.URLError, TimeoutError) as e:
        err = GitHubError(f"could not reach GitHub: {e}")
        err.network = True
        raise err


def load_conf(need_installation=True, app="turtle"):
    """The stored app settings. need_installation: also make sure the app is installed (finding the installation the
    first time after the app was created); raises code 5 if it isn't."""
    key, path = APPS[app]
    if not (os.path.exists(path) and os.path.exists(key)):
        if app == "merger":
            raise GitHubError("The merging app isn't set up. On the dashboard: Connections, GitHub, Approved merges, Set up.", 6)
        if app == "backup":
            raise GitHubError("The backup app isn't set up. On the dashboard: Connections, GitHub, Backups, Set up.", 7)
        raise GitHubError("GitHub is not connected. Connect it on the dashboard's Connections page.", 3)
    with open(path) as f:
        conf = {**json.load(f), "_app": app}
    if need_installation and not conf.get("installation_id"):
        conf = _find_installation(conf)
    return conf


def _save_conf(conf):
    _write_private(APPS[conf.get("_app", "turtle")][1], json.dumps({k: v for k, v in conf.items() if k != "_app"}))


def _find_installation(conf):
    merger = conf.get("_app") == "merger"
    backup = conf.get("_app") == "backup"
    insts = _api("GET", "/app/installations", f"Bearer {_jwt(conf)}")
    if not insts:
        raise GitHubError("the Box Turtle backup app is not installed yet: install it on your private backup repository only" if backup
                          else "the Box Turtle merging app is not installed yet: install it on the repositories you approve merges for"
                          if merger else "the Box Turtle GitHub App is not installed yet: install it on the repositories turtles may use", 5)
    if len(insts) > 1:
        raise GitHubError("the app has several installations; Box Turtle expects one (your personal account)")
    inst = insts[0]
    if (merger or backup) and os.path.exists(CONF):
        with open(CONF) as f:
            account = json.load(f).get("account")
        if account and account.lower() != inst["account"]["login"].lower():
            what = "backup" if backup else "merging"
            raise GitHubError(f"the {what} app is installed on {inst['account']['login']}, but turtles work on {account}; install it on {account}")
    conf = {**conf, "installation_id": inst["id"], "account": inst["account"]["login"]}
    _save_conf(conf)
    if merger or backup:
        return conf
    tok = mint_raw(conf, None, "read")
    bot = _api("GET", f"/users/{conf['slug']}%5Bbot%5D", f"token {tok['token']}")
    conf["bot_name"] = f"{conf['slug']}[bot]"
    conf["bot_email"] = f"{bot['id']}+{conf['slug']}[bot]@users.noreply.github.com"
    _save_conf(conf)
    return conf


# GitHub App manifest (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
# the dashboard posts this to github.com; GitHub sends the browser back with a one-time code that only this host
# exchanges for the app's private key. Webhooks off; the permissions turtles may ever be given.
def manifest(redirect_url, setup_url, suffix, app="turtle"):
    if app == "backup":   # optional; one private repository; never given to a turtle (ADR 0025)
        return {
            "name": f"Box Turtle backup {suffix}",
            "url": "https://github.com/don-milsey-miller/box-turtle",
            "description": "Saves your Box Turtle backups (profiles, turtles, workflows, settings) to one private repository you choose.",
            "hook_attributes": {"url": "https://example.com/box-turtle-webhooks-off", "active": False},
            "redirect_url": redirect_url,
            "setup_url": setup_url,
            "setup_on_update": True,
            "public": False,
            "default_permissions": BACKUP_PERMISSIONS,
            "default_events": [],
        }
    if app == "merger":   # never given to a turtle; the only app allowed to update a locked main
        return {
            "name": f"Box Turtle merger {suffix}",
            "url": "https://github.com/don-milsey-miller/box-turtle",
            "description": "Merges the pull requests you approve in Box Turtle, and locks main so only those merges update it.",
            "hook_attributes": {"url": "https://example.com/box-turtle-webhooks-off", "active": False},
            "redirect_url": redirect_url,
            "setup_url": setup_url,
            "setup_on_update": True,
            "public": False,
            "default_permissions": MERGER_PERMISSIONS,
            "default_events": [],
        }
    return {
        "name": f"Box Turtle {suffix}",
        "url": "https://github.com/don-milsey-miller/box-turtle",
        "description": "Lets Box Turtle agents work on the repositories you choose, with 1-hour tokens.",
        "hook_attributes": {"url": "https://example.com/box-turtle-webhooks-off", "active": False},
        "redirect_url": redirect_url,
        "setup_url": setup_url,
        "setup_on_update": True,
        "public": False,
        "default_permissions": {"contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read"},
        "default_events": [],
    }


def convert(code, app="turtle"):
    """Exchange the one-time manifest code for the new app's credentials; store the key on this host only."""
    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", code):
        raise GitHubError("bad code from GitHub")
    r = _api("POST", f"/app-manifests/{code}/conversions", None)
    pem = r.get("pem") or ""
    if "PRIVATE KEY" not in pem or not r.get("id") or not r.get("slug"):
        raise GitHubError("GitHub's reply did not contain the app's key")
    os.makedirs(CRED_DIR, mode=0o700, exist_ok=True)
    os.chmod(CRED_DIR, 0o700)
    _write_private(APPS[app][0], pem.encode(), "wb")
    conf = {"app_id": int(r["id"]), "slug": r["slug"], "account": (r.get("owner") or {}).get("login"), "installation_id": None,
            "_app": app}
    _save_conf(conf)
    _cache.clear()
    return {"app": r["slug"], "install_url": f"https://github.com/apps/{r['slug']}/installations/new"}


def disconnect(app="turtle"):
    """Forget the app on this host. The app itself stays on GitHub until the owner deletes it there."""
    slug = None
    try:
        with open(APPS[app][1]) as f:
            slug = json.load(f).get("slug")
    except (OSError, ValueError):
        pass
    for p in APPS[app]:
        try:
            os.unlink(p)
        except FileNotFoundError:
            pass
    _cache.clear()
    _lock_cache.clear()   # the merger app's answers no longer hold
    return {"app": slug, "delete_url": f"https://github.com/settings/apps/{slug}/advanced" if slug else None}


def _write_private(path, data, mode="w"):
    fd, tmp = tempfile.mkstemp(dir=CRED_DIR, prefix=".tmp-")
    with os.fdopen(fd, mode) as f:
        f.write(data)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def setup(app_id, key_file, app="turtle"):
    os.makedirs(CRED_DIR, mode=0o700, exist_ok=True)
    os.chmod(CRED_DIR, 0o700)
    with open(key_file, "rb") as f:
        pem = f.read()
    if b"PRIVATE KEY" not in pem:
        raise GitHubError(f"{key_file} does not look like a private key (.pem)")
    _write_private(APPS[app][0], pem, "wb")
    jwt = _jwt({"app_id": int(app_id), "_app": app})
    info = _api("GET", "/app", f"Bearer {jwt}")
    insts = _api("GET", "/app/installations", f"Bearer {jwt}")
    if not insts:
        raise GitHubError("the app is not installed anywhere yet: install it on your account (Only select repositories)")
    if len(insts) > 1:
        raise GitHubError("the app has several installations; Box Turtle expects one (your personal account)")
    conf = {"app_id": int(app_id), "slug": info["slug"], "installation_id": None, "_app": app}
    _save_conf(conf)
    _cache.clear()
    return _find_installation(conf)


def mint_raw(conf, repos, access):
    body = {"permissions": PERMISSIONS[access]}
    if repos is not None:
        body["repositories"] = [r.split("/", 1)[1] for r in repos]
    t = _api("POST", f"/app/installations/{conf['installation_id']}/access_tokens", f"Bearer {_jwt(conf)}", body)
    exp = calendar.timegm(time.strptime(t["expires_at"], "%Y-%m-%dT%H:%M:%SZ"))  # UTC
    return {"token": t["token"], "expires": exp}


def check_repos(repos, conf=None):
    """Validate a profile's repository list against the installation account. Returns a clean, sorted list."""
    conf = conf or load_conf()
    if not isinstance(repos, list) or not 1 <= len(repos) <= 20:
        raise GitHubError("give 1 to 20 repositories")
    out = set()
    for r in repos:
        if not isinstance(r, str) or not REPO_RE.match(r.strip()):
            raise GitHubError(f"bad repository name {r!r} (use owner/name)")
        owner = r.strip().split("/")[0]
        if owner.lower() != conf["account"].lower():
            raise GitHubError(f"{r}: only repositories of {conf['account']} are allowed")
        out.add(r.strip())
    return sorted(out)


def _refuse_backup_repo(repos):
    """Turtles may never get a token for the backup repository (ADR 0025)."""
    b = backup_repo_name()
    if b and any(r.lower() == b.lower() for r in repos):
        raise GitHubError(f"{b} is your Box Turtle backup repository; turtles can't be given access to it")


def mint(repos, access):
    """Installation token for exactly these repositories, cached while more than 15 minutes remain."""
    if access not in PERMISSIONS:
        raise GitHubError("access must be read or write")
    conf = load_conf()
    repos = check_repos(repos, conf)
    _refuse_backup_repo(repos)
    key = (tuple(repos), access)
    hit = _cache.get(key)
    if hit and hit["expires"] - time.time() > REUSE_MIN_SECONDS:
        return hit
    tok = mint_raw(conf, repos, access)
    _cache[key] = tok
    return tok


def mint_fresh(repos, access):
    """A new installation token for one VM (never shared with another VM or assignment), so it can be revoked when
    that VM stops without affecting anything else (ADR 0022)."""
    if access not in PERMISSIONS:
        raise GitHubError("access must be read or write")
    conf = load_conf()
    repos = check_repos(repos, conf)
    _refuse_backup_repo(repos)
    return mint_raw(conf, repos, access)


def revoke(token):
    """Revoke an installation token at once (GitHub: DELETE /installation/token, authenticated with the token itself).
    A token that already expired or was revoked counts as done."""
    try:
        _api("DELETE", "/installation/token", f"token {token}")
    except GitHubError as e:
        if getattr(e, "http", None) != 401:
            raise
    except json.JSONDecodeError:
        pass   # 204 No Content


def commit_exists(repo, sha, branch=None):
    """Whether this exact commit exists in the repository (and, with branch, whether the branch contains it).
    Returns (ok, reason)."""
    conf = load_conf()
    repos = check_repos([repo], conf)
    tok = mint_raw(conf, repos, "read")["token"]
    try:
        try:
            c = _api("GET", f"/repos/{repo}/commits/{sha}", f"token {tok}")
        except GitHubError as e:
            if getattr(e, "http", None) in (404, 422):
                return False, f"commit {sha[:12]} is not in {repo} (was it pushed?)"
            raise
        if c.get("sha") != sha:
            return False, "give the full 40-character commit SHA"
        if branch:
            try:
                cmp = _api("GET", f"/repos/{repo}/compare/{urllib.parse.quote(sha, safe='')}...{urllib.parse.quote(branch, safe='')}", f"token {tok}")
            except GitHubError as e:
                if getattr(e, "http", None) == 404:
                    return False, f"branch {branch} is not in {repo} (was it pushed?)"
                raise
            if cmp.get("status") not in ("identical", "ahead"):
                return False, f"branch {branch} does not contain commit {sha[:12]}"
        return True, ""
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def _pr_view(repo, p, info):
    return {"repo": repo, "number": p["number"], "url": p["html_url"], "title": p.get("title") or "",
            "state": "merged" if p.get("merged_at") else p.get("state"), "draft": bool(p.get("draft")),
            "head_branch": p["head"]["ref"], "head_sha": p["head"]["sha"], "base": p["base"]["ref"],
            "default_branch": info.get("default_branch") or "main", "mergeable": p.get("mergeable"),
            "mergeable_state": p.get("mergeable_state")}


def pull_request(repo, branch):
    """The newest pull request from this branch (open first), with what the approval gate shows. None if there is none.
    Asked as the merger app when it can see the repository: GitHub's merge state is worked out for the asker, and on a
    locked main only the merger app may merge (ADR 0024)."""
    try:
        tok = _merger_token(repo, "prread")
    except GitHubError:
        conf = load_conf()
        tok = mint_raw(conf, check_repos([repo], conf), "prread")["token"]
    try:
        info = _api("GET", f"/repos/{repo}", f"token {tok}")
        owner = repo.split("/")[0]
        found = _api("GET", f"/repos/{repo}/pulls?state=all&per_page=10&head={urllib.parse.quote(owner + ':' + branch, safe='')}", f"token {tok}")
        if not found:
            return None
        found.sort(key=lambda p: (p.get("state") != "open", -p["number"]))
        p = _api("GET", f"/repos/{repo}/pulls/{found[0]['number']}", f"token {tok}")   # the single view has mergeable
        v = _pr_view(repo, p, info)
        # A locked main makes GitHub say "blocked" for every pull request, even to the merging app that may merge it
        if v["mergeable_state"] == "blocked" and v["state"] == "open" and lock_status(repo, v["base"]):
            v["mergeable_state"] = "locked"
        return v
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def _merger_token(repo, access):
    """A merger app token for one repository (never handed to a turtle)."""
    conf = load_conf(app="merger")
    repos = check_repos([repo], conf)
    try:
        return mint_raw(conf, repos, access)["token"]
    except GitHubError as e:
        if getattr(e, "http", None) in (404, 422):
            raise GitHubError(f"the merging app isn't installed on {repo}: add {repo} to it on GitHub (Connections, GitHub, Approved merges, Manage)")
        raise


def merge(repo, number, sha):
    """Merge a pull request the owner approved: only an open PR into the default branch, from another branch, whose head is
    still exactly the tested commit (GitHub refuses the merge if the head moved: the sha parameter). Done by the merger
    app, the only app a locked main accepts (ADR 0024)."""
    tok = _merger_token(repo, "merge")
    try:
        info = _api("GET", f"/repos/{repo}", f"token {tok}")
        p = _api("GET", f"/repos/{repo}/pulls/{int(number)}", f"token {tok}")
        v = _pr_view(repo, p, info)
        if v["state"] != "open":
            raise GitHubError(f"pull request #{number} is {v['state']}")
        if v["base"] != v["default_branch"] or v["head_branch"] == v["default_branch"]:
            raise GitHubError(f"pull request #{number} is not a change into {v['default_branch']}")
        if v["head_sha"] != sha:
            raise GitHubError(f"pull request #{number} changed after it was tested (now at {v['head_sha'][:12]}, tested {sha[:12]})")
        method = "squash" if info.get("allow_squash_merge", True) else "merge" if info.get("allow_merge_commit", True) else "rebase"
        r = _api("PUT", f"/repos/{repo}/pulls/{int(number)}/merge", f"token {tok}", {"sha": sha, "merge_method": method})
        return {"merged": bool(r.get("merged")), "sha": r.get("sha"), "method": method, "url": v["url"], "number": v["number"]}
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def _is_lock(rs, branch, merger_id, turtle_id):
    """Whether a ruleset locks the default branch so that only the merger app (and admins) can update it."""
    if rs.get("enforcement") != "active" or rs.get("target") != "branch":
        return False
    inc = ((rs.get("conditions") or {}).get("ref_name") or {}).get("include") or []
    if not ({"~DEFAULT_BRANCH", "~ALL", f"refs/heads/{branch}"} & set(inc)):
        return False
    if "update" not in {x.get("type") for x in rs.get("rules") or []}:
        return False
    apps = {a.get("actor_id") for a in rs.get("bypass_actors") or [] if a.get("actor_type") == "Integration"}
    return merger_id in apps and turtle_id not in apps


def lock_status(repo, branch, fresh=False):
    """locked: a ruleset lets only the merger app (and admins) update main. None if the merger app can't tell.
    Remembered for LOCK_TTL seconds unless fresh; "can't tell" is never remembered."""
    key = (repo.lower(), branch)
    hit = _lock_cache.get(key)
    if hit and not fresh and time.monotonic() - hit[0] < LOCK_TTL:
        return hit[1]
    v = _lock_status(repo, branch)
    if v is None:
        _lock_cache.pop(key, None)
    else:
        _lock_cache[key] = (time.monotonic(), v)
    return v


def _forget_lock(repo):
    for k in [k for k in _lock_cache if k[0] == repo.lower()]:
        _lock_cache.pop(k, None)


def _lock_status(repo, branch):
    try:
        mconf = load_conf(app="merger")
        tok = _merger_token(repo, "admin")
    except GitHubError:
        return None
    try:
        tconf = load_conf()
        found = _api("GET", f"/repos/{repo}/rulesets?per_page=100", f"token {tok}")
        for x in found or []:
            rs = _api("GET", f"/repos/{repo}/rulesets/{x['id']}", f"token {tok}")
            if _is_lock(rs, branch, mconf["app_id"], tconf["app_id"]):
                return True
        return False
    except GitHubError as e:
        if getattr(e, "http", None) in (403, 404):
            return False
        raise
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def lock_main(repo):
    """Create (or repair) the ruleset that lets only the merger app and repository admins update the default branch:
    no direct pushes, no merges by turtles, no deletion or force-push (ADR 0024). The owner asked for it."""
    mconf = load_conf(app="merger")
    tok = _merger_token(repo, "admin")
    _forget_lock(repo)
    try:
        info = _api("GET", f"/repos/{repo}", f"token {tok}")
        body = {"name": RULESET_NAME, "target": "branch", "enforcement": "active",
                "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
                "rules": [{"type": "update"}, {"type": "deletion"}, {"type": "non_fast_forward"}],
                "bypass_actors": [{"actor_id": int(mconf["app_id"]), "actor_type": "Integration", "bypass_mode": "always"},
                                  {"actor_id": ADMIN_ROLE, "actor_type": "RepositoryRole", "bypass_mode": "always"}]}
        try:
            existing = [x for x in _api("GET", f"/repos/{repo}/rulesets?per_page=100", f"token {tok}") or [] if x.get("name") == RULESET_NAME]
            if existing:
                _api("PUT", f"/repos/{repo}/rulesets/{existing[0]['id']}", f"token {tok}", body)
            else:
                _api("POST", f"/repos/{repo}/rulesets", f"token {tok}", body)
        except GitHubError as e:
            if getattr(e, "http", None) in (403, 404) and info.get("private"):
                raise GitHubError(f"GitHub can't lock main of private repositories on your plan ({repo}); "
                                  "the guard inside each turtle is the only protection there")
            raise
        return {"repo": repo, "branch": info.get("default_branch") or "main", "locked": True}
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def protection(repos):
    """For each repository: its default branch, whether GitHub protects it (classic branch protection or a ruleset
    that requires pull requests or restricts updates) and whether it is locked so only the merger app updates it
    (locked: None when the merger app isn't set up or installed there). The push guard is only a guard (ADR 0019)."""
    conf = load_conf()
    repos = check_repos(repos, conf)
    tok = mint_raw(conf, repos, "read")["token"]
    out = []
    for r in repos:
        info = _api("GET", f"/repos/{r}", f"token {tok}")
        branch = info.get("default_branch") or "main"
        b = _api("GET", f"/repos/{r}/branches/{urllib.parse.quote(branch, safe='')}", f"token {tok}")
        protectable, kinds = True, set()
        try:
            rules = _api("GET", f"/repos/{r}/rules/branches/{urllib.parse.quote(branch, safe='')}", f"token {tok}")
            kinds = {x.get("type") for x in rules if isinstance(x, dict)}
        except GitHubError as e:
            # GitHub Free: private repositories can't have branch protection or rulesets ("Upgrade to GitHub Pro")
            if getattr(e, "http", None) not in (403, 404):
                raise
            protectable = bool(b.get("protected"))
        protected = bool(b.get("protected")) or bool(kinds & {"pull_request", "update", "non_fast_forward"})
        out.append({"repo": r, "branch": branch, "protected": protected, "private": bool(info.get("private")),
                    "protectable": protected or protectable, "locked": lock_status(r, branch, fresh=True),
                    "settings_url": f"https://github.com/{r}/settings/rules"})
    return out


# ---------- workflow triggers (ADR 0030): poll issues and label events, read only ----------
POLL_PAGES = 10          # past this many pages without reaching the cursor, report "may have missed events"
POLL_OVERLAP_S = 300     # also return events up to 5 minutes older than the cursor (GitHub can list them late)
ISSUE_BODY_MAX = 8000
POLL_WHAT = {"labels": "/issues/events?per_page=100", "issues": "/issues?state=all&sort=created&direction=desc&per_page=100"}


def _get(path, tok, etag=None):
    """GET with headers. Returns (status, data, headers); 304 gives data None."""
    req = urllib.request.Request(API + path, headers={"accept": "application/vnd.github+json", "x-github-api-version": "2022-11-28",
        "user-agent": "box-turtle-bt-github", "authorization": f"token {tok}", **({"if-none-match": etag} if etag else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"null"), r.headers
    except urllib.error.HTTPError as e:
        if e.code == 304:
            return 304, None, e.headers
        return e.code, e.read().decode(errors="replace")[:300], e.headers
    except (urllib.error.URLError, TimeoutError) as e:
        err = GitHubError(f"could not reach GitHub: {e}")
        err.network = True
        raise err


def _failure(code, body, headers):
    """A plain answer for central command: auth (the person must act), rate (wait until reset_at), error (retry later)."""
    h = headers or {}
    if code in (403, 429) and (h.get("x-ratelimit-remaining") == "0" or h.get("retry-after") or "rate limit" in str(body).lower()):
        if h.get("retry-after"):
            reset = time.time() + int(h.get("retry-after"))
        elif h.get("x-ratelimit-reset"):
            reset = int(h.get("x-ratelimit-reset"))
        else:
            reset = time.time() + 60
        return {"status": "rate", "reset_at": int(reset), "error": "GitHub's rate limit was reached"}
    if code in (401, 403, 404, 410, 422):
        return {"status": "auth", "error": f"GitHub refused access ({code}). Is the Box Turtle GitHub App installed on this repository?"}
    return {"status": "error", "error": f"GitHub answered {code}"}


def _poll_token(repo):
    """A read-only issues token for one repository (cached; never leaves the host)."""
    if not isinstance(repo, str) or not REPO_RE.match(repo):
        raise GitHubError("bad repository name")
    return mint([repo], "issues")["token"]


def _token_failure(e):
    if getattr(e, "network", False):
        return {"status": "error", "error": str(e)}
    return {"status": "auth", "error": str(e)}


def _issue_view(i):
    body = i.get("body") or ""
    return {"number": i.get("number"), "title": (i.get("title") or "")[:300], "body": body[:ISSUE_BODY_MAX],
            "body_truncated": len(body) > ISSUE_BODY_MAX, "url": i.get("html_url"), "state": i.get("state"),
            "labels": [x.get("name") for x in i.get("labels") or [] if isinstance(x, dict)],
            "author": (i.get("user") or {}).get("login"), "author_type": (i.get("user") or {}).get("type"),
            "author_association": i.get("author_association"), "is_pr": "pull_request" in i, "created_at": i.get("created_at"),
            # project triggers (ADR 0043): its milestone, state reason, sub-issues and blocker count
            "milestone": (i.get("milestone") or {}).get("number"), "state_reason": i.get("state_reason"),
            "sub_issues": int((i.get("sub_issues_summary") or {}).get("total") or 0),
            "blocked_by_total": int((i.get("issue_dependencies_summary") or {}).get("total_blocked_by") or 0)}


def _ts(s):
    try:
        return calendar.timegm(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ"))
    except (TypeError, ValueError):
        return 0


def poll(repo, what, etag=None, since_id=None, since_time=None):
    """What changed in a repository since the cursor, for workflow triggers.
    what: "labels": label-added events (key = event id); "issues": issues and pull requests by creation (key = number).
    since_id None: only the baseline (newest key), no items. Otherwise items newer than the cursor, plus those up to
    5 minutes older than since_time (central command skips the ones it has seen). Pages newest first; complete is False
    when POLL_PAGES pages didn't reach the cursor.
    Returns {status: ok|unchanged|auth|rate|error, etag, top, top_time, items, complete, error, reset_at}."""
    if what not in POLL_WHAT:
        return {"status": "error", "error": "what must be labels or issues"}
    if not (etag is None or (isinstance(etag, str) and len(etag) < 200)) or not all(
            v is None or (isinstance(v, int) and not isinstance(v, bool) and v >= 0) for v in (since_id, since_time)):
        return {"status": "error", "error": "bad cursor"}
    try:
        tok = _poll_token(repo)
    except GitHubError as e:
        return _token_failure(e)
    base = f"/repos/{repo}{POLL_WHAT[what]}"
    items, top, top_time, new_etag, complete = [], None, None, None, False
    floor = (since_time or 0) - POLL_OVERLAP_S
    try:
        for page in range(1, POLL_PAGES + 1):
            code, data, h = _get(f"{base}&page={page}", tok, etag if page == 1 else None)
            if code == 304:
                return {"status": "unchanged", "etag": etag}
            if code != 200 or not isinstance(data, list):
                return _failure(code, data, h)
            if page == 1:
                new_etag = h.get("etag")
                if data:
                    top = data[0]["id"] if what == "labels" else data[0]["number"]
                    top_time = _ts(data[0].get("created_at"))
            if since_id is None:
                complete = True
                break
            for x in data:
                key = x["id"] if what == "labels" else x["number"]
                if key <= since_id and _ts(x.get("created_at")) < floor:
                    complete = True
                    break
                if what == "issues":
                    items.append({"key": key, "issue": _issue_view(x)})
                elif x.get("event") == "labeled" and isinstance(x.get("issue"), dict):
                    items.append({"key": key, "label": (x.get("label") or {}).get("name"), "created_at": x.get("created_at"),
                                  "actor": (x.get("actor") or {}).get("login"), "actor_type": (x.get("actor") or {}).get("type"),
                                  "issue": _issue_view(x["issue"])})
            if complete or len(data) < 100:
                complete = True
                break
    except GitHubError as e:
        return _token_failure(e)
    return {"status": "ok", "etag": new_etag, "top": top if top is not None else since_id, "top_time": top_time,
            "items": items, "complete": complete}


def issue(repo, number, blockers=False):
    """One issue as it is now (the check when an automatic run reaches the front of the line). blockers: also its
    blocked_by list (a project's issue, ADR 0043 #130), each blocker with repository, state and reason, or
    blocked_by_error when it can't be read.
    Returns {status: ok|gone|auth|rate|error, issue}."""
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        return {"status": "error", "error": "bad issue number"}
    try:
        tok = _poll_token(repo)
        code, data, h = _get(f"/repos/{repo}/issues/{number}", tok)
    except GitHubError as e:
        return _token_failure(e)
    if code in (404, 410):
        return {"status": "gone"}
    if code != 200 or not isinstance(data, dict):
        return _failure(code, data, h)
    view = _issue_view(data)
    if blockers:
        view["blocked_by"] = []
        if view["blocked_by_total"] > 0:
            try:
                code, bl, h = _get(f"/repos/{repo}/issues/{number}/dependencies/blocked_by?per_page=100", tok)
            except GitHubError as e:
                return _token_failure(e)
            if code == 200 and isinstance(bl, list):
                view["blocked_by"] = [{"repo": _repo_of(b.get("repository_url")), "number": b.get("number"), "state": b.get("state"),
                                       "state_reason": b.get("state_reason")} for b in bl if isinstance(b, dict) and isinstance(b.get("number"), int)]
            else:
                f = _failure(code, bl, h)
                if f["status"] == "rate":
                    return f
                view["blocked_by"], view["blocked_by_error"] = None, f["error"]
    return {"status": "ok", "issue": view}


def label_exists(repo, label):
    """Whether a label exists in a repository (#102: a trigger on a label nobody can add would wait forever).
    Returns {status: ok|auth|rate|error, exists}."""
    if not isinstance(label, str) or not 1 <= len(label) <= 50:
        return {"status": "error", "error": "bad label"}
    try:
        tok = _poll_token(repo)
        code, data, h = _get(f"/repos/{repo}/labels/{urllib.parse.quote(label, safe='')}", tok)
    except GitHubError as e:
        return _token_failure(e)
    if code == 200:
        return {"status": "ok", "exists": True}
    if code == 404:
        return {"status": "ok", "exists": False}
    return _failure(code, data, h)


def milestone_find(repo, title):
    """A milestone by its title, as people know it (#175): {status, milestone: {exists, number, title, state}}.
    Exact title, case ignored, open or closed (the first 100 of each); read only."""
    if not isinstance(title, str) or not title.strip() or len(title) > 255:
        return {"status": "error", "error": "give the milestone's title"}
    want = title.strip().casefold()
    try:
        tok = _poll_token(repo)
        code, data, h = _get(f"/repos/{repo}/milestones?state=all&per_page=100", tok)
    except GitHubError as e:
        return _token_failure(e)
    if code != 200 or not isinstance(data, list):
        return _failure(code, data, h)
    m = next((x for x in data if isinstance(x, dict) and str(x.get("title") or "").strip().casefold() == want), None)
    if not m:
        return {"status": "ok", "milestone": {"exists": False}}
    return {"status": "ok", "milestone": {"exists": True, "number": m.get("number"), "title": str(m.get("title") or "")[:200],
                                          "state": m.get("state")}}


def project_check(repo, milestone=None, label=None):
    """Before a project trigger is turned on (ADR 0043): can the repository be read, does its scope exist (a milestone
    by number, or a label), and can Box Turtle update its issues (the closing note is how dependents learn an issue is
    done). Read only: the issue-update token is minted, never used.
    Returns {status: ok|auth|rate|error, milestone: {exists, title, state} | None, label_exists, can_update_issues,
    update_error}."""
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
    else:
        try:
            tok = _poll_token(repo)
            code, data, h = _get(f"/repos/{repo}/milestones/{milestone}", tok)
        except GitHubError as e:
            return _token_failure(e)
        if code == 404:
            out["milestone"] = {"exists": False}
        elif code == 200 and isinstance(data, dict):
            out["milestone"] = {"exists": True, "title": str(data.get("title") or "")[:200], "state": data.get("state")}
        else:
            return _failure(code, data, h)
    try:
        mint([repo], "issuenote")
        out["can_update_issues"], out["update_error"] = True, None
    except GitHubError as e:
        if getattr(e, "network", False):
            return {"status": "error", "error": str(e)}
        out["can_update_issues"], out["update_error"] = False, str(e)[:300]
    return out


PROJECT_PAGES = 10       # 1,000 issues in one project at most per read; past it the read is incomplete
_REPO_URL_RE = re.compile(r"/repos/([A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100})$")


def _repo_of(url):
    m = _REPO_URL_RE.search(url or "")
    return m.group(1) if m else None


def project_read(repo, milestone=None, label=None, etags=None, full=False):
    """The issues of a project trigger's scope and what blocks each open one (ADR 0043, #129). Read only, facts only:
    central command decides what is ready. The list is read page by page with the ETags of the last read; when every
    page is unchanged (304, free) and full is False the answer is "unchanged" and nothing else is read. Otherwise each
    open issue that has blockers (total_blocked_by > 0) gets its blocked_by list, with each blocker's repository, state
    and state reason (GitHub's own blocked_by count treats a blocker closed as not planned as done: never used).
    Returns {status: ok|unchanged|auth|rate|error, etags, issues, complete, error, reset_at}. An issue: number, title,
    url, state, state_reason, author, author_type, author_association, is_pr, sub_issues, blocked_by_total and
    blocked_by (list of {repo, number, state, state_reason}) or blocked_by_error. Never issue bodies, never tokens."""
    if (milestone is None) == (label is None):
        return {"status": "error", "error": "give a milestone or a label"}
    if milestone is not None and (not isinstance(milestone, int) or isinstance(milestone, bool) or not 1 <= milestone <= 1000000):
        return {"status": "error", "error": "bad milestone number"}
    if label is not None and (not isinstance(label, str) or not 1 <= len(label) <= 50 or "," in label):
        return {"status": "error", "error": "bad label"}
    etags = etags or []
    if not isinstance(etags, list) or len(etags) > PROJECT_PAGES or not all(e is None or (isinstance(e, str) and len(e) < 200) for e in etags):
        return {"status": "error", "error": "bad etags"}
    try:
        tok = _poll_token(repo)
    except GitHubError as e:
        return _token_failure(e)
    scope = f"milestone={milestone}" if milestone is not None else "labels=" + urllib.parse.quote(label, safe="")
    base = f"/repos/{repo}/issues?{scope}&state=all&sort=created&direction=asc&per_page=100"
    pages, new_etags, changed, complete = {}, [], bool(full), False
    try:
        for page in range(1, PROJECT_PAGES + 1):
            old = etags[page - 1] if page - 1 < len(etags) and not full else None
            code, data, h = _get(f"{base}&page={page}", tok, old)
            if code == 304:
                pages[page] = None
                new_etags.append(old)
                if page == len(etags):   # the last page last time was unchanged, so it was short then and still is
                    complete = True
                    break
                continue
            if code != 200 or not isinstance(data, list):
                return _failure(code, data, h)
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
        for page, data in list(pages.items()):   # something changed: the pages that were unchanged are read again
            if data is None:
                code, data, h = _get(f"{base}&page={page}", tok)
                if code != 200 or not isinstance(data, list):
                    return _failure(code, data, h)
                pages[page] = data
                new_etags[page - 1] = h.get("etag")
        issues = []
        for page in sorted(pages):
            for x in pages[page]:
                if not isinstance(x, dict) or not isinstance(x.get("number"), int):
                    continue
                deps = x.get("issue_dependencies_summary") or {}
                i = {"number": x["number"], "title": (x.get("title") or "")[:300], "url": x.get("html_url"),
                     "state": x.get("state"), "state_reason": x.get("state_reason"),
                     "author": (x.get("user") or {}).get("login"), "author_type": (x.get("user") or {}).get("type"),
                     "author_association": x.get("author_association"), "is_pr": "pull_request" in x,
                     "sub_issues": int((x.get("sub_issues_summary") or {}).get("total") or 0),
                     "blocked_by_total": int(deps.get("total_blocked_by") or 0), "blocked_by": []}
                if i["state"] == "open" and not i["is_pr"] and i["blocked_by_total"] > 0:
                    code, data, h = _get(f"/repos/{repo}/issues/{i['number']}/dependencies/blocked_by?per_page=100", tok)
                    if code == 200 and isinstance(data, list):
                        i["blocked_by"] = [{"repo": _repo_of(b.get("repository_url")), "number": b.get("number"),
                                            "state": b.get("state"), "state_reason": b.get("state_reason")}
                                           for b in data if isinstance(b, dict) and isinstance(b.get("number"), int)]
                    else:
                        f = _failure(code, data, h)
                        if f["status"] == "rate":
                            return f
                        i["blocked_by"], i["blocked_by_error"] = None, f["error"]
                issues.append(i)
    except GitHubError as e:
        return _token_failure(e)
    return {"status": "ok", "etags": new_etags, "issues": issues, "complete": complete}


ISSUE_NOTE_MAX = 6000


BRANCHES_MAX = 20


def branches_cleanup(repo, merged_sha, branches):
    """After the owner approved and merged a run's pull request (#120): delete the run's branches whose every commit is
    part of what was merged (compare merged...branch is identical or behind), never the default branch. A branch with
    commits that weren't merged is kept. Done by the merger app, which can already write to the repository.
    Returns {"deleted": [...], "kept": [{"branch", "why"}], "gone": [...]}."""
    if not isinstance(merged_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", merged_sha):
        raise GitHubError("give the full 40-character commit SHA that was merged")
    if not isinstance(branches, list) or not all(isinstance(b, str) for b in branches) or len(branches) > BRANCHES_MAX:
        raise GitHubError(f"give at most {BRANCHES_MAX} branch names")
    tok = _merger_token(repo, "merge")
    out = {"deleted": [], "kept": [], "gone": []}
    try:
        default = _api("GET", f"/repos/{repo}", f"token {tok}").get("default_branch")
        for br in dict.fromkeys(branches):
            if br == default:
                continue
            q = urllib.parse.quote(br, safe="")
            try:
                cmp = _api("GET", f"/repos/{repo}/compare/{merged_sha}...{q}", f"token {tok}")
            except GitHubError as e:
                if getattr(e, "http", None) == 404:
                    out["gone"].append(br)
                    continue
                out["kept"].append({"branch": br, "why": f"GitHub: {e}"})
                continue
            if cmp.get("status") not in ("identical", "behind"):
                out["kept"].append({"branch": br, "why": f"has {cmp.get('ahead_by', 'some')} commit(s) that weren't merged"})
                continue
            try:
                _api("DELETE", f"/repos/{repo}/git/refs/heads/{q}", f"token {tok}")
                out["deleted"].append(br)
            except GitHubError as e:
                if getattr(e, "http", None) in (404, 422) and "not exist" in str(e).lower():
                    out["gone"].append(br)
                else:
                    out["kept"].append({"branch": br, "why": f"GitHub refused: {e}"})
        return out
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def issue_update(repo, number, comment=None, close=False, remove_label=None):
    """Keep the issue that started a run up to date (#113): add a comment, remove the trigger's label, close it as
    completed. Each part is tried on its own; the answer says which worked. Never reopens or edits anything else."""
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        return {"status": "error", "error": "bad issue number"}
    if comment is not None and (not isinstance(comment, str) or not comment.strip()):
        return {"status": "error", "error": "bad comment"}
    if remove_label is not None and (not isinstance(remove_label, str) or not 1 <= len(remove_label) <= 50):
        return {"status": "error", "error": "bad label"}
    if not isinstance(close, bool):
        return {"status": "error", "error": "close: true or false"}
    try:
        if not isinstance(repo, str) or not REPO_RE.match(repo):
            raise GitHubError("bad repository name")
        auth = f"token {mint([repo], 'issuenote')['token']}"
    except GitHubError as e:
        return _token_failure(e)
    done, errors = [], []
    path = f"/repos/{repo}/issues/{number}"
    if comment:
        try:
            _api("POST", f"{path}/comments", auth, {"body": comment[:ISSUE_NOTE_MAX]})
            done.append("comment")
        except GitHubError as e:
            errors.append(f"comment: {e}")
    if remove_label:
        try:
            _api("DELETE", f"{path}/labels/{urllib.parse.quote(remove_label, safe='')}", auth)
            done.append("label")
        except GitHubError as e:
            if getattr(e, "http", None) == 404:
                done.append("label")   # already gone
            else:
                errors.append(f"label: {e}")
    if close:
        try:
            _api("PATCH", path, auth, {"state": "closed", "state_reason": "completed"})
            done.append("close")
        except GitHubError as e:
            errors.append(f"close: {e}")
    return {"status": "error" if errors and not done else "ok", "done": done, **({"error": "; ".join(errors)} if errors else {})}


def identity():
    conf = load_conf()
    return {"name": conf["bot_name"], "email": conf["bot_email"]}


def installed_repos(app="turtle"):
    conf = load_conf(app=app)
    tok = mint_raw(conf, None, "read")
    names, page = [], 1
    while True:
        r = _api("GET", f"/installation/repositories?per_page=100&page={page}", f"token {tok['token']}")
        names += [x["full_name"] for x in r.get("repositories", [])]
        if len(names) >= r.get("total_count", 0) or not r.get("repositories"):
            return sorted(names)
        page += 1


def _app_status(app):
    """state: not_connected | not_installed | connected (errors raise GitHubError: shown as needs attention)."""
    try:
        conf = load_conf(need_installation=False, app=app)
    except GitHubError as e:
        if e.code in (3, 6, 7):
            return {"configured": False, "state": "not_connected"}
        raise
    base = {"configured": True, "app": conf["slug"], "install_url": f"https://github.com/apps/{conf['slug']}/installations/new",
            "app_settings_url": f"https://github.com/settings/apps/{conf['slug']}"}
    if conf.get("installation_id"):
        try:
            inst = _api("GET", f"/app/installations/{conf['installation_id']}", f"Bearer {_jwt(conf)}")
        except GitHubError as e:
            if getattr(e, "http", None) != 404:
                raise
            conf["installation_id"] = None   # uninstalled on GitHub: look for a new installation below
            _save_conf(conf)
    if not conf.get("installation_id"):
        try:
            conf = _find_installation(conf)
        except GitHubError as e:
            if e.code == 5:
                return {**base, "state": "not_installed"}
            raise
        inst = _api("GET", f"/app/installations/{conf['installation_id']}", f"Bearer {_jwt(conf)}")
    return {**base, "state": "connected", "account": conf["account"], "bot": conf.get("bot_name"),
            "selection": inst.get("repository_selection"),  # "all" or "selected"
            "settings_url": f"https://github.com/settings/installations/{conf['installation_id']}",
            "repositories": installed_repos(app)}


def status_info():
    """The turtle app's status, with the merger app's under "merger" (ADR 0024). A merger problem never hides the
    turtle app's state: it is reported as merger.state = "attention". The backup app is reported by backup_status."""
    out = _app_status("turtle")
    if out["state"] == "connected":
        try:
            out["merger"] = _app_status("merger")
        except GitHubError as e:
            out["merger"] = {"configured": True, "state": "attention", "error": str(e)}
    return out

# ---------- backups (ADR 0025): one private repository, contents only, tokens never leave the host ----------
BACKUP_MAX_BYTES = 20 * 1024 * 1024
BACKUP_MAX_FILES = 2000
BACKUP_PATH_RE = re.compile(r"^(box-turtle-backup\.json|README\.md|turtles\.json|settings\.json|models\.json"
                            r"|profiles/[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.json|workflows/[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.json)$")
NEW_REPO_URL = "https://github.com/new?name=box-turtle-backup&visibility=private&description=Box+Turtle+backups"


def backup_repo_name():
    """The backup repository last verified on this host (no network), or None."""
    try:
        with open(BACKUP_CONF) as f:
            return json.load(f).get("repo")
    except (OSError, ValueError):
        return None


def _backup_target():
    """Check the destination before every backup or restore read and return (conf, repo info, token). Fails closed:
    exactly one selected repository, private, the turtle app's account, and the turtle app not installed on it."""
    conf = load_conf(app="backup")
    inst = _api("GET", f"/app/installations/{conf['installation_id']}", f"Bearer {_jwt(conf)}")
    if inst.get("repository_selection") != "selected":
        raise GitHubError("the backup app is installed on all your repositories; on GitHub choose 'Only select repositories' "
                          "and select just your backup repository")
    tok = mint_raw(conf, None, "backup")["token"]
    try:
        repos = _api("GET", "/installation/repositories?per_page=5", f"token {tok}")
        names = [x["full_name"] for x in repos.get("repositories", [])]
        if repos.get("total_count", len(names)) != 1 or len(names) != 1:
            raise GitHubError(f"the backup app must be installed on exactly one repository (it has {repos.get('total_count', len(names))}); "
                              "on GitHub select just your backup repository")
        info = _api("GET", f"/repos/{names[0]}", f"token {tok}")
        if info.get("private") is not True or info.get("visibility", "private") != "private":
            raise GitHubError(f"{names[0]} is not private; backups stop until it is private again (and check what was already pushed)")
        if os.path.exists(CONF):
            with open(CONF) as f:
                account = json.load(f).get("account")
            if account and account.lower() != info["owner"]["login"].lower():
                raise GitHubError(f"{names[0]} isn't owned by {account}, the account turtles work on")
            try:
                turtle_repos = installed_repos("turtle")
            except GitHubError as e:
                if e.code not in (3, 5):   # not connected or not installed: no turtle can get any token
                    raise GitHubError(f"couldn't check that turtles have no access to {names[0]}: {e}")
                turtle_repos = []
            if any(r.lower() == names[0].lower() for r in turtle_repos):
                raise GitHubError(f"the turtle app is installed on {names[0]}, so turtles could be given your backups; "
                                  "remove that repository from the turtle app on GitHub")
        if conf.get("repo") != info["full_name"]:
            conf["repo"] = info["full_name"]
            _save_conf(conf)
        return conf, info, tok
    except BaseException:
        try:
            revoke(tok)
        except GitHubError:
            pass
        raise


def _blob_sha(data):
    import hashlib
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _empty(e):
    return getattr(e, "http", None) in (404, 409)


def backup_push(files, message):
    """Commit exactly these files (path -> bytes) as the new tip of the backup repository's default branch.
    Unchanged blobs are not uploaded again; an unchanged tree makes no commit. Never forced."""
    if not isinstance(files, dict) or "README.md" not in files or "box-turtle-backup.json" not in files:
        raise GitHubError("a backup needs its manifest and README")
    if len(files) > BACKUP_MAX_FILES or sum(len(v) for v in files.values()) > BACKUP_MAX_BYTES:
        raise GitHubError("the backup is larger than 20 MB")
    for path in files:
        if not BACKUP_PATH_RE.match(path):
            raise GitHubError(f"unexpected file in backup: {path[:100]}")
    conf, info, tok = _backup_target()
    auth = f"token {tok}"
    repo, branch = info["full_name"], info.get("default_branch") or "main"
    try:
        try:
            ref = _api("GET", f"/repos/{repo}/git/ref/heads/{urllib.parse.quote(branch, safe='')}", auth)
        except GitHubError as e:
            if not _empty(e):
                raise
            _api("PUT", f"/repos/{repo}/contents/README.md", auth, {"message": "Start Box Turtle backups",
                 "content": base64.b64encode(files["README.md"]).decode(), "branch": branch})
            ref = _api("GET", f"/repos/{repo}/git/ref/heads/{urllib.parse.quote(branch, safe='')}", auth)
        parent = ref["object"]["sha"]
        base_tree = _api("GET", f"/repos/{repo}/git/commits/{parent}", auth)["tree"]["sha"]
        tree = _api("GET", f"/repos/{repo}/git/trees/{base_tree}?recursive=1", auth)
        have = {} if tree.get("truncated") else {x["path"]: x["sha"] for x in tree.get("tree", []) if x.get("type") == "blob"}
        entries = []
        for path in sorted(files):
            data = files[path]
            sha = _blob_sha(data)
            if have.get(path) != sha:
                got = _api("POST", f"/repos/{repo}/git/blobs", auth, {"content": base64.b64encode(data).decode(), "encoding": "base64"})
                if got.get("sha") != sha:
                    raise GitHubError(f"GitHub stored {path} with an unexpected checksum")
            entries.append({"path": path, "mode": "100644", "type": "blob", "sha": sha})
        new_tree = _api("POST", f"/repos/{repo}/git/trees", auth, {"tree": entries})["sha"]
        if new_tree == base_tree:
            return {"repo": repo, "changed": False, "commit": parent}
        commit = _api("POST", f"/repos/{repo}/git/commits", auth, {"message": message[:200], "tree": new_tree, "parents": [parent]})
        _api("PATCH", f"/repos/{repo}/git/refs/heads/{urllib.parse.quote(branch, safe='')}", auth, {"sha": commit["sha"], "force": False})
        return {"repo": repo, "changed": True, "commit": commit["sha"], "url": f"https://github.com/{repo}/commit/{commit['sha']}"}
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def backup_versions(limit=50):
    """The latest backups (commits on the default branch), newest first."""
    conf, info, tok = _backup_target()
    repo, branch = info["full_name"], info.get("default_branch") or "main"
    try:
        try:
            got = _api("GET", f"/repos/{repo}/commits?sha={urllib.parse.quote(branch, safe='')}&per_page={int(limit)}", f"token {tok}")
        except GitHubError as e:
            if _empty(e):
                return {"repo": repo, "versions": []}
            raise
        return {"repo": repo, "versions": [{"commit": c["sha"], "time": (c.get("commit") or {}).get("committer", {}).get("date"),
                 "message": ((c.get("commit") or {}).get("message") or "").split("\n")[0][:200]} for c in got]}
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def backup_fetch(sha):
    """The backup files of one version (path -> bytes). Only known paths; size limits as for a backup."""
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise GitHubError("give the full 40-character commit SHA")
    conf, info, tok = _backup_target()
    repo, auth = info["full_name"], f"token {tok}"
    try:
        c = _api("GET", f"/repos/{repo}/git/commits/{sha}", auth)
        tree = _api("GET", f"/repos/{repo}/git/trees/{c['tree']['sha']}?recursive=1", auth)
        if tree.get("truncated"):
            raise GitHubError("this backup has too many files to read")
        blobs = [x for x in tree.get("tree", []) if x.get("type") == "blob" and BACKUP_PATH_RE.match(x.get("path", ""))]
        if len(blobs) > BACKUP_MAX_FILES or sum(int(x.get("size") or 0) for x in blobs) > BACKUP_MAX_BYTES:
            raise GitHubError("this backup is larger than 20 MB")
        out = {}
        for x in blobs:
            b = _api("GET", f"/repos/{repo}/git/blobs/{x['sha']}", auth)
            data = base64.b64decode(b.get("content") or "") if b.get("encoding") == "base64" else (b.get("content") or "").encode()
            if _blob_sha(data) != x["sha"]:
                raise GitHubError(f"{x['path']} in this backup doesn't match its checksum")
            out[x["path"]] = data
        return {"repo": repo, "commit": sha, "time": (c.get("committer") or {}).get("date"), "files": out}
    finally:
        try:
            revoke(tok)
        except GitHubError:
            pass


def backup_status():
    """state: not_connected | not_installed | attention (error) | ready (repo checked: private, dedicated)."""
    try:
        st = _app_status("backup")
    except GitHubError as e:
        return {"configured": True, "state": "attention", "error": str(e)}
    st = {k: v for k, v in st.items() if k != "repositories"}
    st["new_repo_url"] = NEW_REPO_URL
    if st["state"] != "connected":
        return st
    try:
        conf, info, tok = _backup_target()
        try:
            revoke(tok)
        except GitHubError:
            pass
        return {**st, "state": "ready", "repo": info["full_name"], "repo_url": info.get("html_url")}
    except GitHubError as e:
        return {**st, "state": "attention", "error": str(e), "repo": backup_repo_name()}


def main(argv):
    os.umask(0o077)
    if argv[:1] == ["setup"] and len(argv) == 5 and argv[1] == "--app-id" and argv[3] == "--key":
        conf = setup(argv[2], argv[4])
        print(f"GitHub App '{conf['slug']}' set up for {conf['account']} (installation {conf['installation_id']}).")
        print(f"Commits will be made as {conf['bot_name']}. You can now delete {argv[4]}.")
    elif argv[:1] == ["setup-merger"] and len(argv) == 5 and argv[1] == "--app-id" and argv[3] == "--key":
        conf = setup(argv[2], argv[4], app="merger")
        print(f"Merging app '{conf['slug']}' set up for {conf['account']} (installation {conf['installation_id']}).")
        print(f"You can now delete {argv[4]}.")
    elif argv == ["disconnect"]:
        r = disconnect()
        print(f"Forgot the GitHub App{' ' + r['app'] if r['app'] else ''} on this computer."
              + (f" Delete it on GitHub: {r['delete_url']}" if r["delete_url"] else ""))
    elif argv == ["status"]:
        s = status_info()
        if not s["configured"]:
            print("GitHub is not connected.")
        elif s["state"] == "not_installed":
            print(f"App {s['app']} exists but is not installed yet: {s['install_url']}")
        else:
            print(f"App {s['app']} on {s['account']}; installed on {len(s['repositories'])} repositories:")
            for r in s["repositories"]:
                print(f"  {r}")
    elif argv[:1] == ["check"] and len(argv) in (2, 3):
        access = argv[2] if len(argv) == 3 else "read"
        tok = mint([argv[1]], access)
        repo = _api("GET", f"/repos/{argv[1]}", f"token {tok['token']}")
        print(f"token for {argv[1]} ({access}) works; repo default branch: {repo['default_branch']}; "
              f"expires in {(tok['expires'] - time.time()) / 60:.0f} min")
    else:
        raise GitHubError(__doc__.strip().split("\n\n")[2], 2)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except GitHubError as e:
        print(f"bt-github: {e}", file=sys.stderr)
        sys.exit(e.code)
