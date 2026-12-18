"""Gmail: a connected service that signs in to one Google account with read-only access (#48, ADR 0036).

This release only connects the account: no actions or triggers yet. How turtles read mail is #55's design, the
email-driven trigger #72's. Python standard library only. Everything Google gives it stays in its credentials folder
($BT_EXT_CREDENTIALS, mode 600) and is never logged or put in an answer.
"""
import asyncio, base64, hashlib, json, os, secrets, sys, time, urllib.error, urllib.parse, urllib.request

SOCKET = os.environ["BT_EXT_SOCKET"]
DATA = os.environ["BT_EXT_DATA"]                # the mail archive will live here (#49); kept on sign out
CREDENTIALS = os.environ["BT_EXT_CREDENTIALS"]
SETTINGS = os.path.join(CREDENTIALS, "settings.json")   # the owner's OAuth client, written by the host
TOKENS = os.path.join(CREDENTIALS, "tokens.json")       # refresh and access tokens, the account
PENDING = os.path.join(CREDENTIALS, "pending.json")     # PKCE verifiers of sign-ins in progress, by the host's state

SCOPE = "https://www.googleapis.com/auth/gmail.readonly"   # read-only: no sending, changing or deleting mail
AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
# Google's token, revoke and Gmail addresses. BT_GMAIL_GOOGLE points them at a stand-in on this computer for tests
# (tests/fake_google.py); only a loopback address is accepted, so a setting can never send tokens elsewhere.
_fake = os.environ.get("BT_GMAIL_GOOGLE", "")
if _fake and not _fake.startswith("http://127.0.0.1:"):
    _fake = ""
TOKEN_URL = (_fake + "/token") if _fake else "https://oauth2.googleapis.com/token"
REVOKE_URL = (_fake + "/revoke") if _fake else "https://oauth2.googleapis.com/revoke"
PROFILE_URL = (_fake or "https://gmail.googleapis.com") + "/gmail/v1/users/me/profile"
TIMEOUT = 30
STATE_TTL = 3600


def log(text):   # what happened, never a code, token, secret or address
    print(text, file=sys.stderr, flush=True)


def read_json(path, default):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_private(path, value):
    tmp = path + ".tmp"
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
        json.dump(value, fh)
    os.replace(tmp, path)


class Refused(Exception):
    """Google refused the stored sign-in (revoked, expired, or the client changed): sign in again."""


def post_form(url, fields):
    req = urllib.request.Request(url, data=urllib.parse.urlencode(fields).encode(), method="POST",
                                 headers={"content-type": "application/x-www-form-urlencoded", "accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}


def profile(access):
    """The signed-in address, from Gmail itself (no extra scope needed). Raises Refused on 401."""
    req = urllib.request.Request(PROFILE_URL, headers={"authorization": f"Bearer {access}", "accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            addr = json.loads(r.read()).get("emailAddress")
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise Refused()
        raise
    if not isinstance(addr, str) or "@" not in addr or len(addr) > 200:
        raise ValueError("no address")
    return addr


def refresh(t, cfg):
    """A new access token from the refresh token. Raises Refused when Google says invalid_grant."""
    st, body = post_form(TOKEN_URL, {"grant_type": "refresh_token", "refresh_token": t["refresh_token"],
                                      "client_id": cfg.get("client_id", ""), "client_secret": cfg.get("client_secret", "")})
    if st == 200 and isinstance(body.get("access_token"), str):
        t["access_token"] = body["access_token"]
        t["expires_at"] = int(time.time()) + int(body.get("expires_in") or 3600)
        if isinstance(body.get("refresh_token"), str):   # Google may rotate it
            t["refresh_token"] = body["refresh_token"]
        write_private(TOKENS, t)
        return t
    if body.get("error") in ("invalid_grant", "invalid_client", "unauthorized_client"):
        raise Refused()
    raise OSError(f"token refresh answered {st}")


def check_signed_in():
    """signed_out, signed_in (the token works) or expired (Google refused it). A network failure keeps signed_in:
    Box Turtle can't tell, and asking the owner to sign in again wouldn't help."""
    t = read_json(TOKENS, None)
    if not isinstance(t, dict) or not t.get("refresh_token"):
        return {"state": "signed_out"}
    if t.get("refused"):
        return {"state": "expired", "account": t.get("account")}
    cfg = read_json(SETTINGS, {})
    try:
        if not t.get("access_token") or t.get("expires_at", 0) < time.time() + 60:
            t = refresh(t, cfg)
        try:
            t["account"] = profile(t["access_token"])
        except Refused:   # the access token was revoked early: try one refresh
            t = refresh(t, cfg)
            t["account"] = profile(t["access_token"])
        write_private(TOKENS, t)
    except Refused:
        t["refused"] = True
        write_private(TOKENS, t)
        log("sign-in: Google refused the stored sign-in")
        return {"state": "expired", "account": t.get("account")}
    except (OSError, ValueError) as e:
        log(f"sign-in: couldn't check with Google ({type(e).__name__})")
    return {"state": "signed_in", "account": t.get("account")}


def start(req):
    cfg = read_json(SETTINGS, {})
    if not cfg.get("client_id") or not cfg.get("client_secret"):
        return {"ok": False, "error": "failed", "message": "Enter your Google OAuth client's ID and secret first."}
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    pending = {k: v for k, v in read_json(PENDING, {}).items() if time.time() - v.get("at", 0) < STATE_TTL}
    pending[req["state"]] = {"verifier": verifier, "redirect_uri": req["redirect_uri"], "at": int(time.time())}
    write_private(PENDING, pending)
    q = {"client_id": cfg["client_id"], "redirect_uri": req["redirect_uri"], "response_type": "code", "scope": SCOPE,
         "access_type": "offline", "prompt": "consent", "state": req["state"],
         "code_challenge": challenge, "code_challenge_method": "S256"}
    return {"ok": True, "result": {"url": AUTHORIZE_URL + "?" + urllib.parse.urlencode(q)}}


def finish(req):
    pending = read_json(PENDING, {})
    p = pending.pop(req.get("state"), None)
    write_private(PENDING, pending)
    if not p or time.time() - p.get("at", 0) > STATE_TTL:
        return {"ok": False, "error": "failed", "message": "This sign-in wasn't started here, or is too old; start again."}
    cfg = read_json(SETTINGS, {})
    try:
        st, body = post_form(TOKEN_URL, {"grant_type": "authorization_code", "code": req["code"], "code_verifier": p["verifier"],
                                         "redirect_uri": p["redirect_uri"], "client_id": cfg.get("client_id", ""),
                                         "client_secret": cfg.get("client_secret", "")})
    except (OSError, ValueError) as e:
        log(f"sign-in: couldn't reach Google ({type(e).__name__})")
        return {"ok": False, "error": "failed", "message": "Couldn't reach Google; check the network and sign in again."}
    if st != 200 or not isinstance(body.get("access_token"), str):
        log(f"sign-in: Google refused the code ({body.get('error', st)})")
        why = {"invalid_client": "Google doesn't accept the client ID or secret.",
               "invalid_grant": "Google refused the sign-in code (it may have expired); sign in again.",
               "redirect_uri_mismatch": "Google doesn't accept Box Turtle's callback address for this client."}
        return {"ok": False, "error": "failed", "message": why.get(body.get("error"), "Google refused the sign-in.")}
    granted = set(str(body.get("scope", SCOPE)).split())
    if SCOPE not in granted:
        return {"ok": False, "error": "failed", "message": "Google didn't grant read access to Gmail; sign in again and allow it."}
    if not isinstance(body.get("refresh_token"), str):
        return {"ok": False, "error": "failed", "message": "Google gave no lasting sign-in. Remove Box Turtle's access in your "
                "Google account (Security, Third-party access), then sign in again."}
    t = {"refresh_token": body["refresh_token"], "access_token": body["access_token"],
         "expires_at": int(time.time()) + int(body.get("expires_in") or 3600), "scope": " ".join(sorted(granted))}
    try:
        t["account"] = profile(t["access_token"])
    except (Refused, OSError, ValueError) as e:
        log(f"sign-in: couldn't read the account's address ({type(e).__name__})")
        return {"ok": False, "error": "failed", "message": "Signed in, but Gmail didn't say which account; sign in again."}
    write_private(TOKENS, t)
    log("sign-in: signed in")
    return {"ok": True, "result": {"account": t["account"]}}


def sign_out():
    """Revoke at Google (best effort), then forget the tokens. The data folder (the archive) stays."""
    t = read_json(TOKENS, None)
    if isinstance(t, dict) and t.get("refresh_token"):
        try:
            st, _ = post_form(REVOKE_URL, {"token": t["refresh_token"]})
            log("sign-out: revoked at Google" if st == 200 else f"sign-out: Google answered {st} to the revoke")
        except (OSError, ValueError) as e:
            log(f"sign-out: couldn't reach Google to revoke ({type(e).__name__}); forgetting the tokens anyway")
    try:
        os.unlink(TOKENS)
    except FileNotFoundError:
        pass
    return {"ok": True, "result": {"state": "signed_out"}}


def answer(req):
    step = req.get("signin")
    if step == "start" and isinstance(req.get("state"), str) and isinstance(req.get("redirect_uri"), str):
        return start(req)
    if step == "finish" and isinstance(req.get("code"), str):
        return finish(req)
    if step == "status":
        return {"ok": True, "result": check_signed_in()}
    if step == "sign_out":
        return sign_out()
    if "signin" in req:
        return {"ok": False, "error": "invalid_args", "message": "Unknown sign-in step."}
    return {"ok": False, "error": "invalid_args", "message": "Gmail has no actions yet."}


async def serve(reader, writer):
    try:
        line = await reader.readline()
        try:
            req = json.loads(line)
            ans = await asyncio.to_thread(answer, req) if isinstance(req, dict) else None
        except ValueError:
            ans = None
        if ans is None:
            ans = {"ok": False, "error": "invalid_args", "message": "One JSON object per line."}
        writer.write(json.dumps(ans).encode() + b"\n")
        await writer.drain()
    except Exception as e:   # one bad request never stops the worker
        log(f"request failed ({type(e).__name__})")
    finally:
        writer.close()


async def main():
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    old = os.umask(0o177)   # the socket is private (600) from the moment it exists
    try:
        srv = await asyncio.start_unix_server(serve, path=SOCKET)
    finally:
        os.umask(old)
    log("ready" + (" (talking to a stand-in for Google on this computer)" if _fake else ""))
    async with srv:
        await srv.serve_forever()


asyncio.run(main())
