"""Worker of the service template (docs/extension-format.md). Copy this folder, rename the id everywhere, and keep the
shape: it is a plain process the host starts as a systemd --user service. Python standard library only.

The example service keeps notes in $BT_EXT_DATA/notes.json (a list of {id, title, text, tags, flagged}; in a real
service this would be your synced data). It answers two read actions and writes a trigger event when a note is
flagged. What every worker must do is marked CONTRACT.
"""
import asyncio, json, os, sqlite3, sys, time

SOCKET = os.environ["BT_EXT_SOCKET"]            # CONTRACT: create this socket (mode 600) and answer on it
DATA = os.environ["BT_EXT_DATA"]                # your data folder; nothing else of Box Turtle's is yours
CREDENTIALS = os.environ["BT_EXT_CREDENTIALS"]  # secrets go here, put by the Connections page; never in a manifest
NOTES = os.path.join(DATA, "notes.json")
OUTBOX = os.path.join(DATA, "outbox.sqlite")    # CONTRACT (triggers): the host reads events from here
PAGE = 20                                       # CONTRACT: large results come back in pages, never as one answer
OUTBOX_KEEP = 1000                              # events kept unread at most; older ones are dropped and reported
EXT = "my-service"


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


def answer(req):
    """CONTRACT: one JSON line in, one JSON line out: {"ok": true, "result"} or {"ok": false, "error", "message"}.
    The host has already checked the grant and that args match the input schema exactly; check again anyway."""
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
