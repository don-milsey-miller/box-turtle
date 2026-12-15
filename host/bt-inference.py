#!/usr/bin/env python3
"""bt-inference.py: OpenAI-compatible inference connections (Ollama, vLLM, llama.cpp, hosted). See dev ADR 0033.

The host keeps each connection: its name, base URL, optional API key and stream limit. A turtle never gets the
key or the address. It reaches its one connection through the supervisor's proxy (vsock port 1031). The proxy
forwards only the chat completions and model list paths, adds the key itself and never follows a redirect.

  python3 -I bt-inference.py list               # the connections (keys are never printed)
  python3 -I bt-inference.py discover ID        # the models the connection's server lists

Store: $XDG_CONFIG_HOME/box-turtle/credentials/inference.json (default ~/.config/...), mode 600.
"""
import asyncio, fcntl, json, os, re, secrets, ssl, sys, time, urllib.error, urllib.parse, urllib.request

STORE_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "box-turtle", "credentials")
STORE = os.path.join(STORE_DIR, "inference.json")
BUILTIN = "openai"                     # the ChatGPT sign-in (bt-cred.py); not stored here
CONN_ID_RE = re.compile(r"^c-[0-9a-f]{8}$")
# Model ids as servers name them: Ollama "qwen2.5-coder:7b", vLLM "Qwen/Qwen2.5-7B-Instruct", llama.cpp file names
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
KEY_RE = re.compile(r"^[\x21-\x7e]{1,4096}$")       # printable ASCII, no spaces
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
MAX_CONNS, MAX_STREAMS = 20, 16
DISCOVER_TIMEOUT_S, DISCOVER_MAX = 15, 2 * 1024 * 1024
GUEST_PORT = 11400                     # the guest's 127.0.0.1 port bridged to vsock 1031
PROVIDER_PREFIX = "bt-"

# What Pi's models.json may carry for a model (openai-completions). Values the person sets; never guessed.
COMPAT_BOOL = ("supportsStore", "supportsDeveloperRole", "supportsReasoningEffort", "supportsUsageInStreaming",
               "supportsFinishReason", "requiresToolResultName", "requiresAssistantAfterToolResult",
               "requiresNonNullAssistantContent", "requiresToolsWithToolHistory", "requiresThinkingAsText",
               "requiresReasoningContentOnAssistantMessages", "supportsStrictMode", "sendSessionAffinityHeaders")
COMPAT_ENUM = {
    "maxTokensField": ("max_completion_tokens", "max_tokens"),
    "thinkingFormat": ("openai", "openrouter", "deepseek", "together", "zai", "qwen", "chat-template",
                       "qwen-chat-template", "string-thinking"),
    "thinkingTokenBudgetField": ("thinking_token_budget", "thinking_budget", "thinking_budget_tokens"),
    "promptCacheKeyMode": ("auto", "enabled", "disabled"),
}


class InferenceError(Exception):
    """A problem the person can act on. kind: unreachable, auth, not_found, bad_response, invalid."""
    def __init__(self, msg, kind="invalid"):
        super().__init__(msg)
        self.kind = kind


# ---------- store ----------
def _load():
    try:
        with open(STORE) as f:
            d = json.load(f)
        return [c for c in d.get("connections", []) if isinstance(c, dict) and CONN_ID_RE.match(str(c.get("id")))]
    except FileNotFoundError:
        return []
    except (OSError, ValueError, AttributeError) as e:
        raise InferenceError(f"{STORE} can't be read ({e}); fix or remove it")


def _save(conns):
    os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
    tmp = STORE + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
        json.dump({"connections": conns}, fh, indent=1)
    os.replace(tmp, STORE)


class _Lock:
    def __enter__(self):
        os.makedirs(STORE_DIR, mode=0o700, exist_ok=True)
        self.fd = os.open(STORE + ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)

    def __exit__(self, *a):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def check_base_url(url):
    """The base URL as the person gave it, cleaned: http or https, a host, no user, query or fragment."""
    if not isinstance(url, str) or not 0 < len(url.strip()) <= 500 or CONTROL.search(url):
        raise InferenceError("Base URL: up to 500 characters, like http://127.0.0.1:11434 or https://host/v1")
    u = urllib.parse.urlsplit(url.strip())
    if u.scheme not in ("http", "https") or not u.hostname:
        raise InferenceError("Base URL: must start with http:// or https:// and name a host")
    if u.username or u.password or u.query or u.fragment:
        raise InferenceError("Base URL: no user name, password, ? or # (put a key in the API key field)")
    try:
        u.port
    except ValueError:
        raise InferenceError("Base URL: bad port")
    return urllib.parse.urlunsplit((u.scheme, u.netloc.lower(), u.path.rstrip("/"), "", ""))


def api_base(url):
    """Where /chat/completions and /models live: the URL itself when it ends in a version (/v1, /v1beta,
    /openai/v1), else the service root plus /v1."""
    return url if re.search(r"/v\d+[a-z0-9]*$", urllib.parse.urlsplit(url).path) else url + "/v1"


def is_local(url):
    h = urllib.parse.urlsplit(url).hostname or ""
    return h in ("localhost",) or h.startswith("127.") or h == "::1" or re.match(r"^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)", h) is not None


def public(c):
    """A connection as central command may see it: never the key."""
    return {"id": c["id"], "name": c["name"], "base_url": c["base_url"], "api_base": api_base(c["base_url"]),
            "key_set": bool(c.get("key")), "max_streams": c.get("max_streams", 0), "local": is_local(c["base_url"])}


def list_public():
    return [public(c) for c in _load()]


def get(cid):
    return next((c for c in _load() if c["id"] == cid), None)


def put(req):
    """Add (no id) or change a connection. key: absent keeps the stored key, "" removes it, text sets it."""
    cid = req.get("id")
    name = req.get("name")
    if not isinstance(name, str) or not 0 < len(name.strip()) <= 60 or CONTROL.search(name):
        raise InferenceError("Name: 1 to 60 characters")
    name = name.strip()
    if name.lower() in ("openai", "chatgpt"):
        raise InferenceError(f'Name: "{name}" is the built-in ChatGPT connection; choose another name')
    base = check_base_url(req.get("base_url"))
    ms = req.get("max_streams")
    if ms is None:
        ms = 1 if is_local(base) else 0
    if not isinstance(ms, int) or isinstance(ms, bool) or not 0 <= ms <= MAX_STREAMS:
        raise InferenceError(f"Streams at once: 0 (no limit) to {MAX_STREAMS}")
    key = req.get("key")
    if key is not None and key != "" and (not isinstance(key, str) or not KEY_RE.match(key)):
        raise InferenceError("API key: printable characters without spaces, up to 4096")
    with _Lock():
        conns = _load()
        if any(c["name"].lower() == name.lower() and c["id"] != cid for c in conns):
            raise InferenceError(f'Another connection is already called "{name}"')
        if cid is None:
            if len(conns) >= MAX_CONNS:
                raise InferenceError(f"At most {MAX_CONNS} connections")
            c = {"id": "c-" + secrets.token_hex(4), "created": int(time.time())}
            conns.append(c)
        else:
            c = next((x for x in conns if x["id"] == cid), None)
            if c is None:
                raise InferenceError("No such connection", "not_found")
            if c["base_url"] != base and key is None and c.get("key"):
                # a key goes only to the server it was given for
                raise InferenceError("The base URL changed: enter the API key again (or leave it empty for none)")
        c.update(name=name, base_url=base, max_streams=ms)
        if key == "":
            c.pop("key", None)
        elif key is not None:
            c["key"] = key
        _save(conns)
    return public(c)


def delete(cid):
    with _Lock():
        conns = _load()
        left = [c for c in conns if c["id"] != cid]
        if len(left) == len(conns):
            return False
        _save(left)
    return True


def keys():
    """Every stored key (for the backup secret scan). Never logged."""
    try:
        return [c["key"] for c in _load() if isinstance(c.get("key"), str)]
    except InferenceError:
        return []


# ---------- discovery ----------
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _get_json(url, key, timeout=DISCOVER_TIMEOUT_S):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "box-turtle"})
    if key:
        req.add_header("Authorization", f"Bearer {key}")
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=timeout) as r:
            body = r.read(DISCOVER_MAX + 1)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise InferenceError(f"the server refused the API key (HTTP {e.code})", "auth")
        if 300 <= e.code < 400:
            raise InferenceError(f"the server redirects (HTTP {e.code}); Box Turtle doesn't follow redirects: "
                                 "use the address it redirects to", "bad_response")
        if e.code == 404:
            raise InferenceError("no model list here (HTTP 404); check the base URL", "not_found")
        raise InferenceError(f"HTTP {e.code} from the server", "bad_response")
    except (urllib.error.URLError, OSError, ssl.SSLError) as e:
        why = getattr(e, "reason", e)
        raise InferenceError(f"can't reach the server ({why})", "unreachable")
    if len(body) > DISCOVER_MAX:
        raise InferenceError("the model list is too large", "bad_response")
    try:
        return json.loads(body)
    except ValueError:
        raise InferenceError("the server didn't answer with JSON; check the base URL", "bad_response")


def discover(cid):
    """[{id, context}] from GET <api base>/models. context: the server's reported context length (vLLM
    max_model_len), or None. Nothing else is inferred."""
    c = get(cid)
    if c is None:
        raise InferenceError("No such connection", "not_found")
    d = _get_json(api_base(c["base_url"]) + "/models", c.get("key"))
    data = d.get("data") if isinstance(d, dict) else None
    if not isinstance(data, list):
        raise InferenceError('the answer has no "data" list of models; is this an OpenAI-compatible server?', "bad_response")
    out, seen = [], set()
    for m in data[:500]:
        mid = m.get("id") if isinstance(m, dict) else None
        if not isinstance(mid, str) or not MODEL_ID_RE.match(mid) or mid in seen:
            continue
        seen.add(mid)
        ctx = m.get("max_model_len")
        out.append({"id": mid, "context": ctx if isinstance(ctx, int) and not isinstance(ctx, bool) and 0 < ctx <= 100_000_000 else None})
    return out


# ---------- Pi configuration ----------
def check_meta(meta):
    """A model's metadata as the person set it: contextWindow, maxTokens, reasoning, compat. Clean copy."""
    if meta is None:
        return {}
    if not isinstance(meta, dict):
        raise InferenceError("model settings must be an object")
    out = {}
    for k, lo, hi in (("contextWindow", 1024, 100_000_000), ("maxTokens", 256, 10_000_000)):
        v = meta.get(k)
        if v is not None:
            if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
                raise InferenceError(f"{k}: a whole number from {lo} to {hi}")
            out[k] = v
    if meta.get("reasoning") is not None:
        if not isinstance(meta["reasoning"], bool):
            raise InferenceError("reasoning: true or false")
        out["reasoning"] = meta["reasoning"]
    compat = meta.get("compat")
    if compat is not None:
        if not isinstance(compat, dict):
            raise InferenceError("compat must be an object")
        cc = {}
        for k, v in compat.items():
            if k in COMPAT_BOOL and isinstance(v, bool):
                cc[k] = v
            elif k in COMPAT_ENUM and v in COMPAT_ENUM[k]:
                cc[k] = v
            elif k == "chatTemplateKwargs" and isinstance(v, dict) and len(json.dumps(v)) <= 2000:
                cc[k] = v
            elif k == "vllmPriority" and isinstance(v, int) and not isinstance(v, bool) and -1000 <= v <= 1000:
                cc[k] = v
            else:
                raise InferenceError(f"compat: {k!r} isn't a setting Box Turtle passes to Pi, or its value is wrong")
        if cc:
            out["compat"] = cc
    extra = set(meta) - {"contextWindow", "maxTokens", "reasoning", "compat"}
    if extra:
        raise InferenceError(f"model settings: unknown field {sorted(extra)[0]!r}")
    return out


def provider_id(cid):
    return PROVIDER_PREFIX + cid


def pi_models_json(c, model, meta):
    """Pi's models.json for a turtle: one provider (this connection, through the proxy), one model. The key
    is a placeholder: the proxy replaces it."""
    m = {"id": model, "name": f"{model} ({c['name']})", "input": ["text"]}
    m.update(check_meta(meta))
    return {"providers": {provider_id(c["id"]): {
        "name": c["name"], "baseUrl": f"http://127.0.0.1:{GUEST_PORT}/v1", "api": "openai-completions",
        "apiKey": "box-turtle-proxy", "models": [m]}}}


# ---------- the proxy (one request per connection from the guest) ----------
PROXY = dict(head_max=32 * 1024, body_max=16 * 1024 * 1024, connect_s=20, idle_s=600, queue_s=600)


class Streams:
    """Streams at once per connection, first come first served."""
    def __init__(self):
        self.active, self.waiting = {}, {}

    async def acquire(self, cid, limit, timeout):
        if not limit:
            return True
        q = self.waiting.setdefault(cid, [])
        fut = asyncio.get_running_loop().create_future()
        q.append(fut)
        self._wake(cid, limit)
        try:
            await asyncio.wait_for(asyncio.shield(fut), timeout)
            return True
        except asyncio.TimeoutError:
            if fut.done() and not fut.cancelled():   # granted at the last moment: give it back
                self.release(cid, limit)
            return False
        finally:
            if fut in q:
                q.remove(fut)

    def _wake(self, cid, limit):
        q = self.waiting.get(cid, [])
        while q and self.active.get(cid, 0) < limit:
            fut = q.pop(0)
            if not fut.done():
                self.active[cid] = self.active.get(cid, 0) + 1
                fut.set_result(True)

    def release(self, cid, limit):
        if not limit:
            return
        self.active[cid] = max(0, self.active.get(cid, 0) - 1)
        self._wake(cid, limit)

    def busy(self, cid):
        return self.active.get(cid, 0), len(self.waiting.get(cid, []))


def _reply(writer, status, msg):
    body = json.dumps({"error": {"message": f"Box Turtle: {msg}", "type": "box_turtle_proxy", "code": status}}).encode()
    reason = {400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 411: "Length Required",
              413: "Payload Too Large", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout"}.get(status, "Error")
    writer.write(f"HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                 "Connection: close\r\n\r\n".encode() + body)


async def _read_head(reader):
    head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 60)
    if len(head) > PROXY["head_max"]:
        raise ValueError("headers too large")
    lines = head.decode("latin-1").split("\r\n")
    method, target, _ = lines[0].split(" ", 2)
    hdrs = {}
    for l in lines[1:]:
        if ":" in l:
            k, v = l.split(":", 1)
            hdrs[k.strip().lower()] = v.strip()
    return method, target, hdrs


USAGE_RE = re.compile(rb'"usage"\s*:\s*\{[^{}]*?"prompt_tokens"\s*:\s*(\d+)[^{}]*?"completion_tokens"\s*:\s*(\d+)')


async def proxy(c, model, streams, reader, writer, log, tag, on_wait=None):
    """Forward one guest request to connection c. Only POST /v1/chat/completions for `model`, and GET /v1/models.
    on_wait(True/False): called when this request has to wait for a free stream, and when it stops waiting."""
    t0, status, usage, sent_model = time.time(), None, None, None
    held = False
    limit = c.get("max_streams") or 0
    try:
        try:
            method, target, hdrs = await _read_head(reader)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ValueError, UnicodeError):
            _reply(writer, 400, "bad request")
            status = 400
            return
        path = urllib.parse.urlsplit(target).path
        if (method, path) not in (("POST", "/v1/chat/completions"), ("GET", "/v1/models")):
            _reply(writer, 404 if method in ("GET", "POST") else 405,
                   "only POST /v1/chat/completions and GET /v1/models reach the model connection")
            status = 404
            return
        body = b""
        if method == "POST":
            if "chunked" in hdrs.get("transfer-encoding", "").lower():
                _reply(writer, 411, "send a Content-Length")
                status = 411
                return
            try:
                n = int(hdrs.get("content-length", "-1"))
            except ValueError:
                n = -1
            if not 0 <= n <= PROXY["body_max"]:
                _reply(writer, 413 if n > 0 else 411, f"request body must have a length up to {PROXY['body_max'] // (1024 * 1024)} MB")
                status = 413
                return
            body = await asyncio.wait_for(reader.readexactly(n), 120)
            try:
                sent_model = json.loads(body).get("model")
            except (ValueError, AttributeError):
                _reply(writer, 400, "the request body isn't JSON")
                status = 400
                return
            if sent_model != model:
                _reply(writer, 403, f"this turtle may use only the model {model!r} on {c['name']}")
                status = 403
                return
            if limit:
                waits = streams.busy(c["id"])[0] >= limit
                if waits and on_wait:
                    on_wait(True)
                try:
                    got = await streams.acquire(c["id"], limit, PROXY["queue_s"])
                finally:
                    if waits and on_wait:
                        on_wait(False)
                if not got:
                    _reply(writer, 503, f"{c['name']} is busy: other turtles are using all of its {limit} stream(s); "
                                        f"waited {PROXY['queue_s'] // 60} minutes")
                    status = 503
                    return
                held = True
        up = urllib.parse.urlsplit(api_base(c["base_url"]))
        port = up.port or (443 if up.scheme == "https" else 80)
        upath = up.path + path[len("/v1"):]
        try:
            ur, uw = await asyncio.wait_for(asyncio.open_connection(
                up.hostname, port, ssl=ssl.create_default_context() if up.scheme == "https" else None,
                server_hostname=up.hostname if up.scheme == "https" else None, limit=PROXY["head_max"]), PROXY["connect_s"])
        except (OSError, asyncio.TimeoutError, ssl.SSLError) as e:
            _reply(writer, 502, f"can't reach {c['name']} ({type(e).__name__}: {e})")
            status = 502
            return
        try:
            host = up.netloc.split("@")[-1]
            out = [f"{method} {upath} HTTP/1.1", f"Host: {host}", "User-Agent: box-turtle", "Connection: close",
                   f"Accept: {hdrs.get('accept', 'application/json')}"]
            if method == "POST":
                out += ["Content-Type: application/json", f"Content-Length: {len(body)}"]
            if c.get("key"):
                out.append(f"Authorization: Bearer {c['key']}")
            uw.write(("\r\n".join(out) + "\r\n\r\n").encode("latin-1") + body)
            await uw.drain()
            try:
                st_line, rest = await _read_upstream_head(ur)
            except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ValueError):
                _reply(writer, 502, f"{c['name']} sent no valid answer")
                status = 502
                return
            status = st_line[0]
            if 300 <= status < 400:
                _reply(writer, 502, f"{c['name']} answered with a redirect (HTTP {status}); Box Turtle doesn't follow "
                                    "redirects: set the connection's base URL to the final address")
                return
            writer.write(f"HTTP/1.1 {status} {st_line[1]}\r\n".encode("latin-1"))
            for k, v in rest:   # the upstream's own headers, minus connection handling and cookies
                if k.lower() not in ("connection", "keep-alive", "set-cookie", "proxy-connection"):
                    writer.write(f"{k}: {v}\r\n".encode("latin-1"))
            writer.write(b"Connection: close\r\n\r\n")
            await writer.drain()
            tail = b""
            while True:
                chunk = await asyncio.wait_for(ur.read(64 * 1024), PROXY["idle_s"])
                if not chunk:
                    break
                writer.write(chunk)
                await writer.drain()
                tail = (tail + chunk)[-8192:]
                m = USAGE_RE.findall(tail)
                if m:
                    usage = m[-1]
        finally:
            uw.close()
    except asyncio.TimeoutError:
        if status is None:
            _reply(writer, 504, f"{c['name']} took too long")
        status = status or 504
    except (ConnectionError, OSError):
        pass
    except Exception as e:
        log(f"{tag}: proxy error {e!r}")
    finally:
        if held:
            streams.release(c["id"], limit)
        try:
            await writer.drain()
        except Exception:
            pass
        writer.close()
        u = f" tokens in={int(usage[0])} out={int(usage[1])}" if usage else ""
        log(f"{tag}: model {c['name']} ({c['id']}) {sent_model or '-'} -> {status} in {time.time() - t0:.1f}s{u}")


async def _read_upstream_head(ur):
    head = await asyncio.wait_for(ur.readuntil(b"\r\n\r\n"), PROXY["idle_s"])
    lines = head.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ", 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/1."):
        raise ValueError("not HTTP/1.x")
    code = int(parts[1])
    rest = []
    for l in lines[1:]:
        if ":" in l:
            k, v = l.split(":", 1)
            rest.append((k.strip(), v.strip()))
    return (code, parts[2] if len(parts) > 2 else ""), rest


# ---------- Check model (ADR 0033): what a probe turtle's Pi did, step by step ----------
PROBE_STEPS = ("reach", "stream", "tool_call", "round_trip")
PROBE_NAMES = {"reach": "Reaches the server and the model", "stream": "Streams its answer",
               "tool_call": "Calls a tool the way Pi expects", "round_trip": "Uses the tool's result"}
STATUS_RE = re.compile(r"^\s*(\d{3})\b")


def _reach_problem(err, c_name, model):
    """A model call's error as a reach problem (key, missing model, can't connect), or None for anything else."""
    m = STATUS_RE.match(err or "")
    code = int(m.group(1)) if m else None
    low = (err or "").lower()
    if code in (401, 403) and "may use only the model" not in low:
        return f"{c_name} refused the API key ({err[:200]})"
    if code == 404 or re.search(r"model .{0,120}(not found|does not exist)|no such model|unknown model", low):
        return f"{c_name} has no model {model!r} ({err[:200]})"
    if "can't reach" in low or code in (502, 504) or "econnrefused" in low or "fetch failed" in low:
        return err[:300]
    return None


def probe_verdict(summary, token, c_name, model):
    """summary: the one line the probe turtle printed (see init-turtle.sh), or None if it never finished.
    Returns {"ok", "steps": [{"step", "name", "pass": True/False/None, "detail"}], "failed": step or None}."""
    res = {k: (None, "") for k in PROBE_STEPS}

    def done():
        steps, failed = [], None
        for k in PROBE_STEPS:
            ok, detail = res[k]
            if failed:
                ok, detail = None, "not checked: an earlier step failed"
            elif ok is False:
                failed = k
            elif ok is None:
                failed, ok = k, False
                detail = detail or "no answer within the time limit"
            steps.append({"step": k, "name": PROBE_NAMES[k], "pass": ok, "detail": re.sub(r"\s+", " ", detail).strip()})
        return {"ok": failed is None, "steps": steps, "failed": failed}

    if not isinstance(summary, dict):
        res["reach"] = (False, "the check didn't finish: no answer from the model within the time limit")
        return done()
    msgs = [m for m in summary.get("assistant") or [] if isinstance(m, dict)]
    errors = [str(m.get("error") or "") for m in msgs if m.get("error")]
    good = [m for m in msgs if not m.get("error")]
    deltas = summary.get("deltas") or {}
    nd = sum(int(deltas.get(k) or 0) for k in ("text", "toolcall", "thinking"))
    # 1. reach: any answer without an error; otherwise the first error, said in plain words
    if not good:
        err = errors[0] if errors else "no answer"
        why = _reach_problem(err, c_name, model)
        if why or not errors:
            res["reach"] = (False, why or "no answer from the model")
            return done()
        res["reach"] = (True, "the server answered")
        res["stream"] = (False, f"the answer didn't arrive as a stream ({err[:300]})")
        return done()
    res["reach"] = (True, "the server answered")
    # 2. streaming: Pi saw the answer arrive in pieces
    if nd < 2:
        res["stream"] = (False, "the answer arrived in one piece, not as a stream")
        return done()
    res["stream"] = (True, f"{nd} pieces")
    # 3. a structured tool call to read
    calls = [c for m in good for c in (m.get("calls") or []) if isinstance(c, dict)]
    if not calls:
        text = " ".join(str(m.get("text") or "") for m in good).strip()
        res["tool_call"] = (False, "it answered without calling a tool" + (f": {text[:200]!r}" if text else ""))
        return done()
    bad = next((c for c in calls if c.get("argsError")), None)
    if bad and not any(c.get("name") == "read" and not c.get("argsError") for c in calls):
        res["tool_call"] = (False, f"its tool call's arguments weren't valid JSON ({str(bad.get('argsError'))[:200]})")
        return done()
    if not any(c.get("name") == "read" for c in calls):
        res["tool_call"] = (False, f"it called {calls[0].get('name')!r} instead of read")
        return done()
    res["tool_call"] = (True, "called read")
    # 4. the tool's result came back to the model, and it used it
    tools = [x for x in summary.get("tools") or [] if isinstance(x, dict)]
    if not any(x.get("name") == "read" and not x.get("isError") for x in tools):
        res["round_trip"] = (False, "Pi couldn't run the tool call: " + (str(tools[0].get("text"))[:200] if tools else "no tool result"))
        return done()
    final = str(good[-1].get("text") or "")
    if token in final:
        res["round_trip"] = (True, "repeated what the file says")
    elif errors and msgs[-1].get("error"):
        res["round_trip"] = (False, f"the answer after the tool's result failed ({errors[-1][:200]})")
    else:
        res["round_trip"] = (False, "it didn't use the tool's result" + (f": {final.strip()[:200]!r}" if final.strip() else ""))
    return done()


def main(argv):
    try:
        if argv[1:2] == ["list"]:
            print(json.dumps(list_public(), indent=1))
        elif argv[1:2] == ["discover"] and len(argv) == 3:
            print(json.dumps(discover(argv[2]), indent=1))
        else:
            print(__doc__)
            return 2
    except InferenceError as e:
        print(f"bt-inference: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
