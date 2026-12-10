#!/usr/bin/env python3
"""bt-github.py: GitHub App access for Box Turtle turtles. Python stdlib + openssl CLI.

The host keeps the GitHub App's private key. Turtles get installation tokens that expire after 1 hour and are
limited to their profile's repositories and access level. See docs/architecture.md.

  python3 -I bt-github.py setup --app-id N --key FILE.pem   # once: store the key, find the installation
  python3 -I bt-github.py status                            # app, account, installed repositories (no secrets)
  python3 -I bt-github.py check OWNER/REPO [read|write]      # mint a token for one repo and test it (prints no token)

Files (mode 600, folder 700): ~/.config/box-turtle/credentials/github-app.pem, github-app.json
"""
import base64, calendar, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.request

CRED_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "box-turtle", "credentials")
KEY = os.path.join(CRED_DIR, "github-app.pem")
CONF = os.path.join(CRED_DIR, "github-app.json")
API = "https://api.github.com"
REPO_RE = re.compile(r"^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$")
PERMISSIONS = {
    "read": {"contents": "read", "metadata": "read"},
    "write": {"contents": "write", "pull_requests": "write", "issues": "write", "metadata": "read"},
}
REUSE_MIN_SECONDS = 15 * 60
_cache = {}


class GitHubError(Exception):
    """A GitHub App problem; .code: 3 = not set up."""
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def _b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _jwt(app_id):
    """App JWT (RS256), valid 9 minutes, backdated 60 s for clock skew. Signed with the openssl CLI."""
    now = int(time.time())
    head = _b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    body = _b64url(json.dumps({"iat": now - 60, "exp": now + 540, "iss": str(app_id)}).encode())
    signing_input = f"{head}.{body}".encode()
    r = subprocess.run(["openssl", "dgst", "-sha256", "-sign", KEY], input=signing_input, capture_output=True)
    if r.returncode != 0:
        raise GitHubError(f"openssl could not sign with {KEY}: {r.stderr.decode(errors='replace')[:200]}")
    return f"{head}.{body}.{_b64url(r.stdout)}"


def _api(method, path, auth, body=None):
    req = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(),
        headers={"accept": "application/vnd.github+json", "x-github-api-version": "2022-11-28",
                 "user-agent": "box-turtle-bt-github", "authorization": auth,
                 **({"content-type": "application/json"} if body is not None else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        raise GitHubError(f"GitHub {method} {path.split('?')[0]} failed ({e.code}): {detail}")
    except (urllib.error.URLError, TimeoutError) as e:
        raise GitHubError(f"could not reach GitHub: {e}")


def load_conf():
    if not (os.path.exists(CONF) and os.path.exists(KEY)):
        raise GitHubError("GitHub App not set up. Run: bt-github.py setup --app-id N --key FILE.pem", 3)
    with open(CONF) as f:
        return json.load(f)


def _write_private(path, data, mode="w"):
    fd, tmp = tempfile.mkstemp(dir=CRED_DIR, prefix=".tmp-")
    with os.fdopen(fd, mode) as f:
        f.write(data)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def setup(app_id, key_file):
    os.makedirs(CRED_DIR, mode=0o700, exist_ok=True)
    os.chmod(CRED_DIR, 0o700)
    with open(key_file, "rb") as f:
        pem = f.read()
    if b"PRIVATE KEY" not in pem:
        raise GitHubError(f"{key_file} does not look like a private key (.pem)")
    _write_private(KEY, pem, "wb")
    jwt = _jwt(app_id)
    app = _api("GET", "/app", f"Bearer {jwt}")
    insts = _api("GET", "/app/installations", f"Bearer {jwt}")
    if not insts:
        raise GitHubError("the app is not installed anywhere yet: install it on your account (Only select repositories)")
    if len(insts) > 1:
        raise GitHubError("the app has several installations; Box Turtle expects one (your personal account)")
    inst = insts[0]
    slug = app["slug"]
    conf = {"app_id": int(app_id), "slug": slug, "installation_id": inst["id"], "account": inst["account"]["login"]}
    _write_private(CONF, json.dumps(conf))
    tok = mint_raw(conf, None, "read")
    bot = _api("GET", f"/users/{slug}%5Bbot%5D", f"token {tok['token']}")
    conf["bot_name"] = f"{slug}[bot]"
    conf["bot_email"] = f"{bot['id']}+{slug}[bot]@users.noreply.github.com"
    _write_private(CONF, json.dumps(conf))
    return conf


def mint_raw(conf, repos, access):
    body = {"permissions": PERMISSIONS[access]}
    if repos is not None:
        body["repositories"] = [r.split("/", 1)[1] for r in repos]
    t = _api("POST", f"/app/installations/{conf['installation_id']}/access_tokens", f"Bearer {_jwt(conf['app_id'])}", body)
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


def mint(repos, access):
    """Installation token for exactly these repositories, cached while more than 15 minutes remain."""
    if access not in PERMISSIONS:
        raise GitHubError("access must be read or write")
    conf = load_conf()
    repos = check_repos(repos, conf)
    key = (tuple(repos), access)
    hit = _cache.get(key)
    if hit and hit["expires"] - time.time() > REUSE_MIN_SECONDS:
        return hit
    tok = mint_raw(conf, repos, access)
    _cache[key] = tok
    return tok


def identity():
    conf = load_conf()
    return {"name": conf["bot_name"], "email": conf["bot_email"]}


def installed_repos():
    conf = load_conf()
    tok = mint_raw(conf, None, "read")
    names, page = [], 1
    while True:
        r = _api("GET", f"/installation/repositories?per_page=100&page={page}", f"token {tok['token']}")
        names += [x["full_name"] for x in r.get("repositories", [])]
        if len(names) >= r.get("total_count", 0) or not r.get("repositories"):
            return sorted(names)
        page += 1


def status_info():
    try:
        conf = load_conf()
    except GitHubError as e:
        if e.code == 3:
            return {"configured": False}
        raise
    inst = _api("GET", f"/app/installations/{conf['installation_id']}", f"Bearer {_jwt(conf['app_id'])}")
    return {"configured": True, "app": conf["slug"], "account": conf["account"], "bot": conf.get("bot_name"),
            "selection": inst.get("repository_selection"),  # "all" or "selected"
            "settings_url": f"https://github.com/settings/installations/{conf['installation_id']}",
            "repositories": installed_repos()}


def main(argv):
    os.umask(0o077)
    if argv[:1] == ["setup"] and len(argv) == 5 and argv[1] == "--app-id" and argv[3] == "--key":
        conf = setup(argv[2], argv[4])
        print(f"GitHub App '{conf['slug']}' set up for {conf['account']} (installation {conf['installation_id']}).")
        print(f"Commits will be made as {conf['bot_name']}. You can now delete {argv[4]}.")
    elif argv == ["status"]:
        s = status_info()
        if not s["configured"]:
            print("GitHub App not set up.")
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
