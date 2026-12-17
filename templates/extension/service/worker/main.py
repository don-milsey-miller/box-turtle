"""Worker of the service template (docs/extension-format.md). Copy this folder, rename the id everywhere, and keep the
shape: it is a plain process the host starts as a systemd --user service. Python standard library only.

The example service keeps notes in $BT_EXT_DATA/notes.json (a list of {id, title, text, tags, flagged}; in a real
service this would be your synced data). It answers two read actions and writes a trigger event when a note is
flagged. What every worker must do is marked CONTRACT.
"""
import asyncio, base64, hashlib, json, os, secrets, sqlite3, sys, time, urllib.parse

SOCKET = os.environ["BT_EXT_SOCKET"]            # CONTRACT: create this socket (mode 600) and answer on it
DATA = os.environ["BT_EXT_DATA"]                # your data folder; nothing else of Box Turtle's is yours
CREDENTIALS = os.environ["BT_EXT_CREDENTIALS"]  # secrets go here, put by the Connections page; never in a manifest
NOTES = os.path.join(DATA, "notes.json")
OUTBOX = os.path.join(DATA, "outbox.sqlite")    # CONTRACT (triggers): the host reads events from here
PAGE = 20                                       # CONTRACT: large results come back in pages, never as one answer
OUTBOX_KEEP = 1000                              # events kept unread at most; older ones are dropped and reported
EXT = "my-service"
# Sign-in (ADR 0036). Replace these with your provider's addresses; extensions/gmail shows a real one.
AUTHORIZE_URL = "https://example.com/oauth/authorize"
SCOPE = "notes.read"
SETTINGS = os.path.join(CREDENTIALS, "settings.json")   # what the owner entered on the dashboard (the host writes it)
TOKENS = os.path.join(CREDENTIALS, "tokens.json")       # what the sign-in gave this worker: never leaves this folder
PENDING = os.path.join(CREDENTIALS, "pending.json")     # PKCE verifiers of sign-ins in progress, by the host's state


def log(text):   # CONTRACT: the journal gets what happened, never arguments, answers or anything private
    print(text, file=sys.stderr, flush=True)


def notes():
    try:
        with open(NOTES) as fh:
            return [n for n in json.load(fh) if isinstance(n, dict) and isinstance(n.get("id"), str)]
    except (OSError, ValueError):
        return []


def allowed(note, params):
    """CONTRACT: the grant's params only restrict. Apply them on every call: here, only notes with one of its tags."""
    tags = params.get("tags")
    return tags is None or any(t in tags for t in note.get("tags") or [])


def search(args, params):
    q = args["query"].lower()
    hits = [n for n in notes() if allowed(n, params) and (q in n.get("title", "").lower() or q in n.get("text", "").lower())]
    start = int(args["page"]) if args.get("page", "").isdigit() else 0
    out = {"items": [{"id": n["id"], "title": n.get("title", "")} for n in hits[start:start + PAGE]]}
    if start + PAGE < len(hits):
        out["next_page"] = str(start + PAGE)
    return out


def get(args, params):
    n = next((n for n in notes() if n["id"] == args["id"] and allowed(n, params)), None)
    if n is None:   # not there, or outside the grant: the same answer, so a turtle learns nothing it may not see
        raise LookupError("There is no such note.")
    return {"id": n["id"], "title": n.get("title", ""), "text": n.get("text", "")}


ACTIONS = {f"{EXT}.search": search, f"{EXT}.get": get}


# ---------- sign-in (CONTRACT, ADR 0036): the worker speaks the provider's protocol; the host does the round trip ----------
def read_json(path, default):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_private(path, value):   # credentials are mode 600, written whole
    tmp = path + ".tmp"
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
        json.dump(value, fh)
    os.replace(tmp, path)


def exchange(code, verifier, redirect_uri, cfg):
    """Turn the provider's one-time code into tokens. TEMPLATE STUB: a real worker POSTs to the provider's token
    address with urllib (client_id, client_secret, code, code_verifier, redirect_uri, grant_type=authorization_code)
    and reads the account from the answer. This stub makes up a token so the template can be tested offline."""
    return {"access_token": "demo-" + hashlib.sha256((code + verifier).encode()).hexdigest()[:24],
            "account": "demo@example.com", "obtained": int(time.time())}


def signin(req):
    step = req.get("signin")
    cfg = read_json(SETTINGS, {})
    if step == "start":   # build the provider's address with the host's state and redirect, and a PKCE challenge
        if not cfg.get("client_id"):
            return {"ok": False, "error": "failed", "message": "Set the client ID first."}
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        pending = read_json(PENDING, {})
        pending[req["state"]] = {"verifier": verifier, "redirect_uri": req["redirect_uri"], "at": int(time.time())}
        write_private(PENDING, {k: v for k, v in pending.items() if time.time() - v["at"] < 3600})
        q = {"response_type": "code", "client_id": cfg["client_id"], "redirect_uri": req["redirect_uri"], "scope": SCOPE,
             "state": req["state"], "code_challenge": challenge, "code_challenge_method": "S256"}
        return {"ok": True, "result": {"url": AUTHORIZE_URL + "?" + urllib.parse.urlencode(q)}}
    if step == "finish":   # the host checked the state; the verifier proves this worker started this sign-in
        pending = read_json(PENDING, {})
        p = pending.pop(req.get("state"), None)
        write_private(PENDING, pending)
        if not p:
            return {"ok": False, "error": "failed", "message": "This sign-in wasn't started here; start again."}
        try:
            tokens = exchange(req["code"], p["verifier"], p["redirect_uri"], cfg)
        except Exception as e:   # say what kind of failure, never the code or a token
            log(f"sign-in: {type(e).__name__}")
            return {"ok": False, "error": "failed", "message": "The provider refused the sign-in."}
        write_private(TOKENS, tokens)
        return {"ok": True, "result": {"account": tokens["account"]}}
    if step == "status":   # signed_in, signed_out, or expired (the provider refused the stored sign-in)
        t = read_json(TOKENS, None)
        if not t:
            return {"ok": True, "result": {"state": "signed_out"}}
        return {"ok": True, "result": {"state": "expired" if t.get("refused") else "signed_in", "account": t.get("account")}}
    if step == "sign_out":   # revoke at the provider if it can, then forget the tokens; data stays
        try:
            os.unlink(TOKENS)
        except FileNotFoundError:
            pass
        return {"ok": True, "result": {"state": "signed_out"}}
    return {"ok": False, "error": "invalid_args", "message": "Unknown sign-in step."}


def answer(req):
    """CONTRACT: one JSON line in, one JSON line out: {"ok": true, "result"} or {"ok": false, "error", "message"}.
    The host has already checked the grant and that args match the input schema exactly; check again anyway."""
    if "signin" in req:
        return signin(req)
    if "recheck" in req:   # CONTRACT (triggers): does a queued run's event still count?
        r = req["recheck"]
        n = next((n for n in notes() if n["id"] == r.get("ref")), None)
        return {"ok": True, "result": {"current": bool(n and n.get("flagged"))}}
    fn = ACTIONS.get(req.get("action"))
    args, grant = req.get("args"), req.get("grant") or {}
    if fn is None or not isinstance(args, dict):
        return {"ok": False, "error": "invalid_args", "message": "Unknown action or arguments."}
    try:
        return {"ok": True, "result": fn(args, grant.get("params") or {})}
    except LookupError as e:
        return {"ok": False, "error": "failed", "message": str(e)}
    except (KeyError, TypeError, ValueError):
        return {"ok": False, "error": "invalid_args", "message": "The arguments don't fit this action."}


async def serve(reader, writer):
    try:
        line = await reader.readline()
        try:
            ans = answer(json.loads(line))
        except ValueError:
            ans = {"ok": False, "error": "invalid_args", "message": "One JSON line per request."}
        writer.write(json.dumps(ans).encode() + b"\n")
        await writer.drain()
    finally:
        writer.close()


# ---------- triggers: the outbox (CONTRACT, see docs/extension-format.md) ----------
def outbox():
    db = sqlite3.connect(OUTBOX, timeout=5)
    db.executescript("""CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
      version INTEGER NOT NULL, occurred_at INTEGER NOT NULL, ref TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS outbox_state (k TEXT PRIMARY KEY, v INTEGER);
      CREATE TABLE IF NOT EXISTS emitted (note TEXT PRIMARY KEY);""")   # emitted: this worker's own bookkeeping
    return db


def emit_flagged():
    """Write one event per newly flagged note. ref is an id only this worker understands; meta holds only the
    trigger's declared filter fields (here: tag). Never a note's title or text."""
    db = outbox()
    with db:
        for n in notes():
            if n.get("flagged") and not db.execute("SELECT 1 FROM emitted WHERE note = ?", (n["id"],)).fetchone():
                tags = n.get("tags") or []
                db.execute("INSERT INTO events (type, version, occurred_at, ref, meta) VALUES (?, 1, ?, ?, ?)",
                           (f"{EXT}.note.flagged", int(time.time() * 1000), n["id"], json.dumps({"tag": tags[0]} if tags else {})))
                db.execute("INSERT INTO emitted (note) VALUES (?)", (n["id"],))
        # Keep the outbox small: drop the oldest unread events and say so, so a reader knows it may have missed some
        n = db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
        if n > OUTBOX_KEEP:
            cut = db.execute("SELECT id FROM events ORDER BY id LIMIT 1 OFFSET ?", (n - OUTBOX_KEEP - 1,)).fetchone()[0]
            db.execute("DELETE FROM events WHERE id <= ?", (cut,))
            db.execute("INSERT INTO outbox_state (k, v) VALUES ('dropped_through', ?) ON CONFLICT (k) DO UPDATE SET v = MAX(v, excluded.v)", (cut,))
    db.close()


async def watch():
    while True:
        try:
            emit_flagged()
        except Exception as e:   # keep going; log the kind of failure only
            log(f"outbox: {type(e).__name__}")
        await asyncio.sleep(2)


async def main():
    outbox().close()
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    old = os.umask(0o177)   # CONTRACT: the socket is private (600) from the moment it exists
    try:
        srv = await asyncio.start_unix_server(serve, path=SOCKET)
    finally:
        os.umask(old)
    log("ready")
    asyncio.create_task(watch())
    async with srv:
        await srv.serve_forever()


asyncio.run(main())
