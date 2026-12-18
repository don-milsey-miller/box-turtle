"""A stand-in for Google's token, revoke and Gmail profile addresses, for tests only (never shipped to a turtle and
never run by Box Turtle itself). Listens on 127.0.0.1:$BT_TEST_PORT. Point the worker at it with
BT_GMAIL_GOOGLE=http://127.0.0.1:<port>.

It behaves like Google where the worker depends on it: a code works once; PKCE is checked when the test registered
the code's challenge (POST /fake/code); refresh tokens can be revoked (by the worker's sign out, or POST
/fake/revoke_all, as when the owner removes access in their Google account), after which refreshing fails with
invalid_grant and the profile with 401. GET /fake/state says what happened, without any token or secret.
"""
import base64, hashlib, json, os, secrets, threading, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ACCOUNT = "owner@example.com"
SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
lock = threading.Lock()
codes = {}        # code -> challenge (registered by a test) or None
used = set()
refresh = {}      # refresh token -> {"revoked": bool, "client": id}
access = {}       # access token -> refresh token
seen = {"token_code": 0, "token_refresh": 0, "revoke": 0, "profile": 0, "pkce_checked": 0, "last_fields": [], "clients": []}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, status, body):
        b = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def form(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n).decode()
        if self.headers.get("content-type", "").startswith("application/json"):
            return json.loads(raw or "{}")
        return {k: v[0] for k, v in urllib.parse.parse_qs(raw).items()}

    def do_POST(self):
        f = self.form()
        with lock:
            if self.path == "/token":
                seen["last_fields"] = sorted(f)
                seen["clients"].append(f.get("client_id"))
                if not f.get("client_id") or not f.get("client_secret"):
                    return self.reply(401, {"error": "invalid_client"})
                if f.get("grant_type") == "authorization_code":
                    seen["token_code"] += 1
                    code, ver = f.get("code", ""), f.get("code_verifier", "")
                    if code in used or code.startswith("bad") or not 43 <= len(ver) <= 128 or not f.get("redirect_uri"):
                        return self.reply(400, {"error": "invalid_grant"})
                    ch = codes.get(code)
                    if ch is not None:
                        want = base64.urlsafe_b64encode(hashlib.sha256(ver.encode()).digest()).rstrip(b"=").decode()
                        if want != ch:
                            return self.reply(400, {"error": "invalid_grant"})
                        seen["pkce_checked"] += 1
                    used.add(code)
                    rt, at = "1//fake-refresh-" + secrets.token_urlsafe(24), "ya29.fake-access-" + secrets.token_urlsafe(24)
                    refresh[rt] = {"revoked": False, "client": f["client_id"]}
                    access[at] = rt
                    return self.reply(200, {"access_token": at, "refresh_token": rt, "expires_in": 3599, "scope": SCOPE, "token_type": "Bearer"})
                if f.get("grant_type") == "refresh_token":
                    seen["token_refresh"] += 1
                    r = refresh.get(f.get("refresh_token"))
                    if not r or r["revoked"]:
                        return self.reply(400, {"error": "invalid_grant", "error_description": "Token has been expired or revoked."})
                    at = "ya29.fake-access-" + secrets.token_urlsafe(24)
                    access[at] = f["refresh_token"]
                    return self.reply(200, {"access_token": at, "expires_in": 3599, "scope": SCOPE, "token_type": "Bearer"})
                return self.reply(400, {"error": "unsupported_grant_type"})
            if self.path == "/revoke":
                seen["revoke"] += 1
                tok = f.get("token")
                rt = access.get(tok, tok)
                if rt in refresh:
                    refresh[rt]["revoked"] = True
                    return self.reply(200, {})
                return self.reply(400, {"error": "invalid_token"})
            if self.path == "/fake/code":
                codes[f["code"]] = f.get("challenge")
                return self.reply(200, {})
            if self.path == "/fake/revoke_all":
                for r in refresh.values():
                    r["revoked"] = True
                return self.reply(200, {})
            if self.path == "/fake/expire_access":
                access.clear()
                return self.reply(200, {})
        self.reply(404, {"error": "not_found"})

    def do_GET(self):
        with lock:
            if self.path == "/gmail/v1/users/me/profile":
                seen["profile"] += 1
                tok = self.headers.get("authorization", "").removeprefix("Bearer ")
                rt = access.get(tok)
                if not rt or refresh[rt]["revoked"]:
                    return self.reply(401, {"error": {"code": 401, "status": "UNAUTHENTICATED"}})
                return self.reply(200, {"emailAddress": ACCOUNT, "messagesTotal": 3, "threadsTotal": 2, "historyId": "1"})
            if self.path == "/fake/state":
                return self.reply(200, {**seen, "refresh_tokens": len(refresh), "revoked": sum(r["revoked"] for r in refresh.values())})
        self.reply(404, {"error": "not_found"})


ThreadingHTTPServer(("127.0.0.1", int(os.environ["BT_TEST_PORT"])), H).serve_forever()
