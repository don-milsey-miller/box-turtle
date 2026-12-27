#!/usr/bin/env python3
"""bt-supervisor.py: Box Turtle host supervisor. Python standard library only, no root.

Runs on the host as the user (systemd --user). It:
  * keeps the persistent central command microVM running (no network device; vsock only);
  * relays the browser:  http://127.0.0.1:8770  ->  central command vsock port 8080  (web app);
  * serves a fixed control API to central command on vsock port 1024 (host side: <uds_path>_1024),
    one JSON line in, one JSON line out (attach then switches to a raw terminal byte stream);
  * starts turtle microVMs on demand: admission against slots, memory and disk; per-VM cgroup limits;
    clean stop; stop after 30 minutes without terminal activity; boot timeout;
  * keeps turtle instances (durable workspace disks) and the shared artifact store, per group;
  * never gives a refresh token to any VM, and gives central command no credentials at all;
  * never mounts or parses a disk a guest could have written.

  python3 -I bt-supervisor.py run                 # run in the foreground (what the systemd unit does)
  python3 -I bt-supervisor.py call '{"op":"list"}' # talk to the control API from the host
  python3 -I bt-supervisor.py selftest            # boot a turtle, check the model answers and the network rules
  python3 -I bt-supervisor.py ext install FOLDER [--approve]   # install or update an extension (ADR 0034)
  python3 -I bt-supervisor.py ext list|enable ID|disable ID|remove ID

Installed and started by onboard.sh. See docs/host-interface.md and dev ADR 0016.
"""
import asyncio, base64, collections, glob, hashlib, importlib.util, json, os, pty, re, secrets, shutil, signal, \
    socket, subprocess, sys, tempfile, threading, time, tty, fcntl

API_VERSION = 3   # 3: extensions and capabilities (ADR 0034): port 1032, cap_grants, ext_list/ext_set/ext_remove/ext_events/ext_recheck

HERE = os.path.dirname(os.path.abspath(__file__))
BT_HOME = os.environ.get("BT_HOME") or os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "box-turtle")
RT = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "box-turtle")
FIRECRACKER = os.path.join(BT_HOME, "runtime/firecracker/firecracker")
KERNEL = os.path.join(BT_HOME, "runtime/kernel/vmlinux")  # symlink to the pinned kernel (onboard.sh)
TURTLES = os.path.join(BT_HOME, "turtles")
INSTANCES = os.path.join(BT_HOME, "instances")
ARTIFACTS = os.path.join(BT_HOME, "artifacts")
JOBS = os.path.join(BT_HOME, "jobs")                  # job work disks (on disk, not in RAM); deleted after each job
LIMITS_FILE = os.path.join(BT_HOME, "limits.json")
CAPACITY_FILE = os.path.join(BT_HOME, "capacity.json")
MGMT = os.path.join(BT_HOME, "mgmt")
MGMT_ROOTFS, MGMT_DATA = os.path.join(MGMT, "rootfs.ext4"), os.path.join(MGMT, "data.ext4")
MGMT_VSOCK, MGMT_API = os.path.join(RT, "mgmt.vsock"), os.path.join(RT, "mgmt.api")
CONTROL = MGMT_VSOCK + "_1024"
RELAY = ("127.0.0.1", int(os.environ.get("BT_PORT", "8770")))
BT_CRED = os.environ.get("BT_CRED") or os.path.join(HERE, "bt-cred.py")
BT_GITHUB = os.environ.get("BT_GITHUB") or os.path.join(HERE, "bt-github.py")
BT_INFERENCE = os.environ.get("BT_INFERENCE") or os.path.join(HERE, "bt-inference.py")
BT_EXT = os.environ.get("BT_EXT") or os.path.join(HERE, "bt-ext.py")
BT_GITLAB = os.environ.get("BT_GITLAB") or os.path.join(HERE, "bt-gitlab.py")

MB, GB = 1024 * 1024, 1024 * 1024 * 1024
MGMT_MEM_MB, MGMT_VCPUS = 384, 2
VMM_OVERHEAD_MB = 64            # Firecracker's own memory on top of guest memory (cgroup limit and admission)
SUPERVISOR_MB = 64
IDLE_STOP_S = 30 * 60           # absolute (owner, ADR 0016): no terminal activity for 30 minutes -> clean stop
JOB_MAX_S = 4 * 3600           # jobs print nothing until they finish, so they get a time cap instead of the idle rule
BOOT_TIMEOUT_S = 30
STOP_GRACE_S = 15
MIN_FREE_MEM_MB = 1024          # MemAvailable must stay above this after a launch
MIN_FREE_DISK_LAUNCH = 2 * GB
MIN_FREE_DISK_RESERVE = 5 * GB
JOB_WORK_SIZE = "4G"
LIMITS = dict(mem_min=128, task_max=20000, files_max=50, files_bytes=10 * MB,
              console_max=1024 * 1024, ring_max=128 * 1024, tar_max=20 * MB, keep_unfetched_s=24 * 3600,
              prompt_max=100_000, profile_name_max=60, token_min_interval_s=30, token_min_minutes=20,
              ws_min_gb=1, ws_max_gb=50, ws_default_gb=10, artifact_req_interval_s=1.0, artifact_fetch_ctl_max=20 * MB)
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
FILE_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$")
ID_RE = re.compile(r"^[a-z0-9-]{1,40}$")
INST_RE = re.compile(r"^i-[0-9a-f]{8}$")
MODEL_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")   # ChatGPT model ids (Pi's openai provider)
THINKING = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
PI_TOOLS = ("read", "bash", "edit", "write", "grep", "find", "ls")   # Pi's built-in tools a profile may choose
TASK_RE = re.compile(r"^t-[0-9a-f]{12}$")
TASK_STATES = ("done", "blocked", "failed", "rework")   # what a turtle may report about its task (bt-task); rework: runs only
# Reported by the turtle's model-watch extension, not by bt-task (ADR 0028): the model service failed and Pi stopped
# retrying, or Pi is working again; or Pi stopped without a task report (#65: central command reminds it, then asks
# the person). Like "blocked", they only change this turtle's own task.
MODEL_STATES = ("model_failed", "resumed", "settled")
MODEL_KINDS = ("service", "signin", "limit", "model_missing", "other")
MSG = dict(text_max=8000, min_interval_s=3, window_s=600, window_max=30, inbox_max=200, peers_max=12)   # ADR 0022
BRANCH_RE = re.compile(r"^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$")

# Repository providers (ADR 0045). A repository identity is a bare "owner/name" (GitHub, handled by bt-github.py, as
# it always was) or "gitlab:group/sub/project" (bt-gitlab.py: the connection and the turtle proxy). A github_* request
# that names a GitLab project is refused here, before any provider code runs; a launch carries GitLab projects in its
# own profile.gitlab (#156).
GITLAB_PREFIX = "gitlab:"
GITLAB_OFF = "That is a GitLab project: GitHub requests can't use it."
GITLAB_ID_RE = re.compile(r"^gitlab:(?!.*\.\.)(?!.*//)[A-Za-z0-9_][A-Za-z0-9_.\-/]{0,254}(?<![./])$")


def repo_provider(repo):
    """'gitlab' for a gitlab: identity, else 'github' (bt-github.py validates GitHub names itself)."""
    return "gitlab" if isinstance(repo, str) and repo.startswith(GITLAB_PREFIX) else "github"


def gitlab_named(req):
    """Does a request name a GitLab project (repo, repos, or a launch's grant)?"""
    names = [req.get("repo")]
    if isinstance(req.get("repos"), list):
        names += req["repos"]
    prof = req.get("profile")
    if isinstance(prof, dict) and isinstance(prof.get("github"), dict) and isinstance(prof["github"].get("repos"), list):
        names += prof["github"]["repos"]
    return any(repo_provider(n) == "gitlab" for n in names)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
MSG_ID_RE = re.compile(r"^m-[0-9a-f]{12}$")
CALL_RE = re.compile(r"^[0-9a-f]{12}$")
# Capability calls (port 1032, ADR 0034 §6): the fixed set of error codes a turtle can get back
CAP_ERRORS = ("not_granted", "disabled", "invalid_args", "approval_denied", "unavailable", "failed")
CAP_CALL_WAIT = 60       # seconds the host waits for a worker's answer, as for a recheck (#182)
CAP_LINE_MAX = 64 * MB   # the socket's read buffer: sized never to get in the way of a real request or answer, not a policy limit


LOG_RING = collections.deque(maxlen=3000)   # recent log lines for the dashboard's diagnostics export


def log(*a):
    line = " ".join(str(x) for x in a)
    LOG_RING.append(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line}")
    print(time.strftime("%H:%M:%S"), line, flush=True)


def versions():
    """Software versions for the dashboard's About section (no secrets)."""
    out = {"api": API_VERSION}
    try:
        out["firecracker"] = subprocess.run([FIRECRACKER, "--version"], capture_output=True, text=True, timeout=5).stdout.split("\n")[0].strip()
    except Exception:
        pass
    try:
        out["kernel"] = os.path.basename(os.path.realpath(KERNEL))
    except OSError:
        pass
    try:
        with open(os.path.join(TURTLES, "pi-base", "openai-models.json")) as fh:
            out["pi"] = json.load(fh).get("pi")
    except (OSError, ValueError):
        pass
    return out


NOTIFY_ICON = os.path.join(HERE, "icon.png")
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def desktop_notify(title, body, sound):
    """Show a GNOME notification (and play its sound) on the owner's desktop. Text is plain and bounded."""
    args = ["notify-send", "--app-name=Box Turtle", "--urgency=normal"]
    if os.path.exists(NOTIFY_ICON):
        args.append(f"--icon={NOTIFY_ICON}")
    subprocess.run(args + ["--", title, body], timeout=10, capture_output=True)
    if sound:
        for cmd in (["canberra-gtk-play", "-i", "message-new-instant", "-d", "Box Turtle"],
                    ["pw-play", "/usr/share/sounds/freedesktop/stereo/message-new-instant.oga"]):
            try:
                if subprocess.run(cmd, timeout=10, capture_output=True).returncode == 0:
                    break
            except (FileNotFoundError, subprocess.TimeoutExpired):
                continue


APP_LABEL = {"turtle": "App", "merger": "merging app", "backup": "backup app"}
# Secret scan before a backup leaves the host (ADR 0025): kinds of secret by pattern, plus this host's own secrets
SECRET_PATTERNS = [
    ("private key", re.compile(rb"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("GitHub token", re.compile(rb"\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})")),
    ("OpenAI key", re.compile(rb"\bsk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}")),
    ("JSON web token", re.compile(rb"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("AWS access key", re.compile(rb"\b(AKIA|ASIA)[A-Z0-9]{16}\b")),
    ("Slack token", re.compile(rb"\bxox[abposr]-[A-Za-z0-9-]{10,}")),
]


def host_secrets():
    """The secrets this host holds, as byte strings to look for (model tokens, GitHub App keys). Never logged."""
    out = []
    cred_dir = os.path.dirname(btcred.STORE)
    try:
        with open(btcred.STORE) as f:
            for c in json.load(f).values():
                if isinstance(c, dict):
                    out += [str(c[k]).encode() for k in ("access", "refresh", "key") if isinstance(c.get(k), str) and len(c[k]) >= 16]
    except (OSError, ValueError):
        pass
    out += [k.encode() for k in btinf.keys() if len(k) >= 16]   # model connection API keys (ADR 0033)
    out += [k.encode() for k in btgitlab.secrets() if len(k) >= 16]   # GitLab setup and made tokens (ADR 0045)
    for name in ("github-app.pem", "github-merger.pem", "github-backup.pem"):
        try:
            with open(os.path.join(cred_dir, name), "rb") as f:
                body = b"".join(l.strip() for l in f if not l.startswith(b"-----"))
            out += [body[i:i + 64] for i in range(0, len(body) - 63, 64)]   # any line of the key
        except OSError:
            pass
    return out


def secret_scan(files):
    """[(file, kind)] for every file that looks like it contains a secret. Base64 profile files are decoded first."""
    mine = host_secrets()
    found = []
    for path, data in sorted(files.items()):
        views = [data]
        if path.startswith("profiles/"):
            try:
                for f in (json.loads(data).get("profile") or {}).get("files") or []:
                    views.append(base64.b64decode(f.get("b64") or ""))
            except (ValueError, AttributeError):
                pass
        for v in views:
            kind = next((k for k, rx in SECRET_PATTERNS if rx.search(v)), None) or ("a secret from this computer" if any(m in v for m in mine) else None)
            if kind:
                found.append((path, kind))
                break
    return found


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


btcred = load_module("btcred", BT_CRED)
btgithub = load_module("btgithub", BT_GITHUB)
btinf = load_module("btinf", BT_INFERENCE)
btext = load_module("btext", BT_EXT)
btgitlab = load_module("btgitlab", BT_GITLAB)
btgitlab.log = lambda m: log(f"GitLab: {m}")
SECRET_PATTERNS.append(("GitLab token", re.compile(btgitlab.TOKEN_FORMAT.encode())))


class Refused(Exception):
    """A request refused for a reason central command can act on (queue and retry, or show the user)."""
    def __init__(self, reason, msg):
        super().__init__(msg)
        self.reason = reason


def run(*cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def make_disk(path, label, src_dir, size):
    open(path, "w").close()
    run("mkfs.ext4", "-q", "-F", "-L", label, "-d", src_dir, path, size)


def write_private(path, data):
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
        fh.write(data)


def write_json_atomic(path, obj):
    tmp = path + ".tmp"
    write_private(tmp, json.dumps(obj, indent=1))
    os.replace(tmp, path)


def disk_used(path):
    """Bytes actually allocated (sparse files count only written blocks)."""
    total = 0
    if os.path.isfile(path):
        return os.stat(path).st_blocks * 512
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_blocks * 512
            except FileNotFoundError:
                pass
    return total


def disk_free(path=BT_HOME):
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


def tap_slots():
    return sorted(int(n[6:]) for n in os.listdir("/sys/class/net") if re.fullmatch(r"bt-tap\d+", n))


def turtle_names():
    if not os.path.isdir(TURTLES):
        return []
    return sorted(n for n in os.listdir(TURTLES) if NAME_RE.match(n) and os.path.isfile(os.path.join(TURTLES, n, "rootfs.ext4")))


def turtle_models(turtle="pi-base"):
    """Model ids Pi knows for OpenAI in this image (written by onboard.sh), for the profile editor's suggestions."""
    try:
        with open(os.path.join(TURTLES, turtle, "openai-models.json")) as fh:
            ids = json.load(fh).get("models", [])
        return [m for m in ids if isinstance(m, str) and MODEL_RE.match(m)][:200]
    except (OSError, ValueError, AttributeError):
        return []


def pi_settings(raw):
    """Validate a profile's Pi settings; returns (settings.json content or None, model connection or None).
    connection: "openai" (or absent) is the ChatGPT sign-in; any other id is a connection from bt-inference, which
    then needs a model, and model_meta (contextWindow, maxTokens, reasoning, compat) goes into Pi's models.json."""
    if raw is None:
        return None, None
    if not isinstance(raw, dict):
        raise ValueError("settings must be an object")
    model, thinking, tools = raw.get("model"), raw.get("thinking"), raw.get("tools")
    conn_id = raw.get("connection") or btinf.BUILTIN
    conn = None
    if conn_id == btinf.BUILTIN:
        out = {"defaultProvider": "openai"}
        if model:
            if not isinstance(model, str) or not MODEL_RE.match(model):
                raise ValueError("model: letters, digits, . _ - (up to 80)")
            out["defaultModel"] = model
    else:
        if not isinstance(conn_id, str) or not btinf.CONN_ID_RE.match(conn_id):
            raise ValueError("bad model connection")
        c = btinf.get(conn_id)
        if c is None:
            raise ValueError("model connection: it no longer exists on this computer. Choose another model for this turtle")
        if not isinstance(model, str) or not btinf.MODEL_ID_RE.match(model):
            raise ValueError(f"model: {c['name']} needs a model id")
        try:
            models_json = btinf.pi_models_json(c, model, raw.get("model_meta"))
        except btinf.InferenceError as e:
            raise ValueError(f"model {model}: {e}")
        out = {"defaultProvider": btinf.provider_id(conn_id), "defaultModel": model}
        conn = {"conn": c, "model": model, "models_json": models_json}
    if thinking:
        if thinking not in THINKING:
            raise ValueError(f"thinking must be one of {', '.join(THINKING)}")
        out["defaultThinkingLevel"] = thinking
    if tools is not None:
        if not isinstance(tools, list) or any(t not in PI_TOOLS for t in tools) or len(set(tools)) != len(tools):
            raise ValueError(f"tools must be a list of {', '.join(PI_TOOLS)}")
        out["defaultTools"] = [t for t in PI_TOOLS if t in tools]
    return out, conn


def copy_bundle(src, dest):
    """Copy an installed guest bundle (read-only snapshot) into a launch's staging folder, as plain writable files so
    the staging folder can be removed afterwards."""
    for root, _, files in os.walk(src):
        rel = os.path.relpath(root, src)
        os.makedirs(os.path.join(dest, rel), exist_ok=True)
        for f in files:
            shutil.copyfile(os.path.join(root, f), os.path.join(dest, rel, f))


def dir_bytes(path):
    """Total size of the files under path (0 if it doesn't exist)."""
    return sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(path) for f in fs)


def host_memory():
    """MemTotal and MemAvailable in MB."""
    info = {}
    with open("/proc/meminfo") as fh:
        for line in fh:
            k, v = line.split(":", 1)
            info[k] = int(v.split()[0]) // 1024
    return {"mem_total_mb": info.get("MemTotal"), "mem_available_mb": info.get("MemAvailable")}


def rss_mb(pid):
    try:
        with open(f"/proc/{pid}/status") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 0


def sweep_stale():
    """Remove per-run files left by a supervisor that stopped without cleaning up."""
    n = 0
    for pat in ("work-*.ext4", "secrets-*.ext4", "vm-*.json", "tv-*.sock*", "api-*.sock", "token-*", "signin-*"):
        for p in glob.glob(os.path.join(RT, pat)):
            os.unlink(p)
            n += 1
    for pat in ("stage-*", "tmp*"):
        for p in glob.glob(os.path.join(RT, pat)):
            shutil.rmtree(p, ignore_errors=True)
            n += 1
    for p in glob.glob(os.path.join(JOBS, "*")):
        os.unlink(p)
        n += 1
    for p in glob.glob(os.path.join(ARTIFACTS, "job-*")):
        shutil.rmtree(p, ignore_errors=True)
        n += 1
    if n:
        log(f"removed {n} leftover runtime files")


def default_gateway():
    out = subprocess.run(["ip", "-4", "route", "show", "default"], capture_output=True, text=True).stdout.split()
    return out[out.index("via") + 1] if "via" in out else None


def tcp_open(host, port, timeout=2):
    try:
        with socket.create_connection((host, port), timeout):
            return True
    except OSError:
        return False


# ---------------------------------------------------------------- limits (D10 overrides, clamped)
def limit_bounds(total_mb):
    """Safe bounds for every adjustable limit. A request outside them is clamped, never applied as is."""
    return {
        "reserve_mb": (max(1024, total_mb * 15 // 100), total_mb // 2),
        "vm_mem_max_mb": (256, 4096),
        "artifact_max_mb": (1, 1024),
        "artifact_group_mb": (10, 20 * 1024),
        "artifact_total_mb": (100, 100 * 1024),
    }


def default_limits(total_mb):
    return {"reserve_mb": max(1536, total_mb * 25 // 100), "vm_mem_max_mb": 2048,
            "artifact_max_mb": 100, "artifact_group_mb": 1024, "artifact_total_mb": 5 * 1024}


def clamp_limits(req, total_mb):
    out = default_limits(total_mb)
    bounds = limit_bounds(total_mb)
    for k, v in (req or {}).items():
        if k in bounds and isinstance(v, int) and not isinstance(v, bool):
            lo, hi = bounds[k]
            out[k] = min(max(v, lo), hi)
    return out


# ---------------------------------------------------------------- cgroups (one child per VM)
class Cgroups:
    """Per-VM cgroup limits inside the supervisor's own (delegated) service cgroup. No root needed; if the service
    isn't delegated, VMs run without per-VM limits and a warning is logged."""
    def __init__(self):
        self.base = None
        try:
            rel = open("/proc/self/cgroup").read().strip().split("::", 1)[1]
            base = "/sys/fs/cgroup" + rel
            if os.path.basename(base) == "supervisor":   # already moved (restart within the same cgroup)
                base = os.path.dirname(base)
            if not os.access(os.path.join(base, "cgroup.subtree_control"), os.W_OK):
                raise PermissionError("service cgroup not delegated")
            os.makedirs(os.path.join(base, "supervisor"), exist_ok=True)
            with open(os.path.join(base, "supervisor", "cgroup.procs"), "w") as fh:
                fh.write(str(os.getpid()))
            with open(os.path.join(base, "cgroup.subtree_control"), "w") as fh:
                fh.write("+cpu +memory +pids")
            for d in glob.glob(os.path.join(base, "vm-*")) + glob.glob(os.path.join(base, "central")):
                try:
                    os.rmdir(d)
                except OSError:
                    pass
            self.base = base
            log(f"per-VM limits: {base}")
        except Exception as e:
            log(f"warning: no per-VM cgroup limits ({e}); install with onboard.sh (Delegate=yes)")

    def create(self, name, mem_mb, vcpus):
        if not self.base:
            return None
        d = os.path.join(self.base, name)
        os.makedirs(d, exist_ok=True)
        for f, v in (("memory.max", str((mem_mb + VMM_OVERHEAD_MB) * MB)), ("cpu.max", f"{vcpus * 100000} 100000"),
                     ("pids.max", "64")):
            with open(os.path.join(d, f), "w") as fh:
                fh.write(v)
        return d

    @staticmethod
    def wrap(cgdir, argv):
        """Start argv inside cgdir: a tiny shell joins the cgroup, then execs (same pid, no preexec_fn)."""
        if not cgdir:
            return argv
        return ["/bin/sh", "-c", 'echo $$ > "$0/cgroup.procs" && exec "$@"', cgdir] + argv

    @staticmethod
    def remove(cgdir):
        if cgdir:
            try:
                os.rmdir(cgdir)
            except OSError:
                pass


# ---------------------------------------------------------------- instances (durable workspaces, D5/D7)
def inst_dir(iid):
    return os.path.join(INSTANCES, iid)


def inst_load(iid):
    if not isinstance(iid, str) or not INST_RE.match(iid):
        return None
    try:
        with open(os.path.join(inst_dir(iid), "meta.json")) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def inst_all():
    out = []
    for iid in sorted(os.listdir(INSTANCES)) if os.path.isdir(INSTANCES) else []:
        m = inst_load(iid)
        if m:
            out.append(m)
    return out


# ---------------------------------------------------------------- artifact store (D5)
def group_dir(group):
    return os.path.join(ARTIFACTS, group)


def artifact_list(group):
    gd = group_dir(group)
    out = []
    for name in sorted(os.listdir(gd)) if os.path.isdir(gd) else []:
        if not FILE_RE.match(name):
            continue
        versions = []
        for mf in glob.glob(os.path.join(gd, name, "*.json")):
            try:
                with open(mf) as fh:
                    versions.append(json.load(fh))
            except (OSError, ValueError):
                pass
        versions.sort(key=lambda v: v["version"])
        if versions:
            out.append({"name": name, "versions": versions})
    return out


def artifact_path(group, name, version=0):
    """(bin path, meta) of a version; version 0 = latest."""
    d = os.path.join(group_dir(group), name)
    if not FILE_RE.match(name) or not os.path.isdir(d):
        return None, None
    nums = sorted(int(os.path.basename(p)[:-4]) for p in glob.glob(os.path.join(d, "*.bin")) if os.path.basename(p)[:-4].isdigit())
    if not nums:
        return None, None
    v = nums[-1] if not version else version
    if v not in nums:
        return None, None
    with open(os.path.join(d, f"{v}.json")) as fh:
        return os.path.join(d, f"{v}.bin"), json.load(fh)


_ARTIFACT_LOCK = threading.Lock()   # publishes run in worker threads: one at a time picks a version number


def artifact_store(group, name, src_path, by):
    """Move a fully received file into the store as the next version. Returns its metadata. Publishes of the same
    name at the same moment (two turtles in one run) each get their own version: nothing is overwritten (#13)."""
    d = os.path.join(group_dir(group), name)
    os.makedirs(d, mode=0o700, exist_ok=True)
    h = hashlib.sha256()
    with open(src_path, "rb") as fh:
        for chunk in iter(lambda: fh.read(MB), b""):
            h.update(chunk)
    size = os.path.getsize(src_path)
    with _ARTIFACT_LOCK:
        existing = [int(os.path.basename(p)[:-4]) for p in glob.glob(os.path.join(d, "*.bin")) if os.path.basename(p)[:-4].isdigit()]
        v = max(existing, default=0) + 1
        meta = {"name": name, "version": v, "size": size, "sha256": h.hexdigest(), "by": by, "time": int(time.time() * 1000)}
        os.replace(src_path, os.path.join(d, f"{v}.bin"))
        write_json_atomic(os.path.join(d, f"{v}.json"), meta)
    return meta


class Turtle:
    def __init__(self, tid, turtle, mode, slot, lockfd):
        self.id, self.turtle, self.mode, self.slot, self.lockfd = tid, turtle, mode, slot, lockfd
        self.started, self.ended, self.proc, self.master = int(time.time() * 1000), None, None, None
        self.console, self.ring, self.clients = bytearray(), bytearray(), set()
        self.files, self.tar, self.note = [], None, None
        self.paths, self.servers = [], []
        self.profile, self.profile_name = None, None
        self.token_last = 0.0
        self.github, self.gh_last = None, 0.0
        self.instance, self.group, self.mem, self.vcpus = None, None, 0, 2
        self.rows, self.cols = 24, 80
        self.state, self.booted, self.last_activity = "starting", False, time.time()
        self.api, self.cgroup, self.art_last = None, None, 0.0
        self.task, self.task_last = None, 0.0      # task: the Pi session (assignment id); task_id: the task it reports on
        self.reported_turn = False                 # a report was filed since the last Pi turn ended (for the log)
        self.task_id, self.peers, self.run = None, [], False
        self.inbox, self.handed, self.msg_times = [], set(), []   # messages for this turtle (workflow runs)
        self.gh_token, self.gh_tokens = None, []   # this VM's own GitHub tokens, revoked when it stops
        self.model_conn, self.model = None, None    # an OpenAI-compatible connection id and model (ADR 0033)
        self.gitlab = None                          # {gitlab: identity: "read"|"write"}: its GitLab grant (ADR 0045)
        self.gl_conns = set()                       # its open GitLab proxy connections, closed when it stops
        self.model_wait = False                     # a model call is waiting for a free stream of its server
        self.probe_token = None                     # Check model: what the model must read back
        # Capabilities (ADR 0034): the live grant table, action id -> {extension, permission, params}; the checked
        # manifest of each granted extension as it was at launch (a running turtle keeps its release); the workflow
        # run and step it works for, passed to the worker
        self.grants, self.cap_ext, self.cap_run, self.tools = {}, {}, None, []
        self.done = asyncio.Event()     # set when the VM has exited and its slot and files are released

    def feed(self, data):
        self.last_activity = time.time()
        if not self.booted and b"BT: boot-done" in self.console[-4096:] + data:
            self.booted = True
            if self.state == "starting":
                self.state = "running"
        if len(self.console) < LIMITS["console_max"]:
            self.console += data[: LIMITS["console_max"] - len(self.console)]
        self.ring += data
        if len(self.ring) > LIMITS["ring_max"]:
            del self.ring[: len(self.ring) - LIMITS["ring_max"]]
        for w in list(self.clients):
            try:
                w.write(data)
            except Exception:
                self.clients.discard(w)

    def summary(self):
        return {"id": self.id, "turtle": self.turtle, "mode": self.mode, "slot": self.slot, "state": self.state,
                "started": self.started, "ended": self.ended, "profile": self.profile, "profile_name": self.profile_name,
                "github": self.github, "gitlab": self.gitlab, "instance": self.instance, "group": self.group, "mem_mb": self.mem,
                "idle_s": int(time.time() - self.last_activity), "task": self.task, "attached": len(self.clients),
                "rows": self.rows, "cols": self.cols, "model_conn": self.model_conn, "model_wait": self.model_wait,
                "capabilities": sorted(self.grants), "tools": self.tools}


# ---------------- capabilities (ADR 0034) ----------------
ACTION_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}\.[a-z][a-z0-9_]{0,40}$")
RUN_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def grant_table(caps, manifests=None):
    """A turtle's grant table from the capabilities central command computed for it (profile ∩ step):
    [{"extension", "permission"?, "params"?}]. manifests: the extensions to use ({id: checked manifest}, a running
    turtle's own releases); None: the live releases, enabled ones only. Returns (grants {action id: {extension,
    permission, params}}, {id: checked manifest}, skipped [text]). Something malformed raises ValueError; an
    extension that isn't installed or enabled, or a permission it doesn't declare, is skipped (granted nothing)."""
    if caps is None:
        return {}, {}, []
    if not isinstance(caps, list) or len(caps) > 200:
        raise ValueError('a list of {"extension", "permission", "params"}')
    grants, exts, skipped, seen = {}, {}, [], set()
    for i, c in enumerate(caps):
        if not isinstance(c, dict) or set(c) - {"extension", "permission", "params"}:
            raise ValueError(f'[{i}]: {{"extension", "permission", "params"}} only')
        eid, pid, params = c.get("extension"), c.get("permission"), c.get("params")
        params = {} if params is None else params
        if not isinstance(eid, str) or not btext.ID_RE.match(eid):
            raise ValueError(f"[{i}]: bad extension id")
        if pid is not None and (not isinstance(pid, str) or not ACTION_RE.match(pid) or not pid.startswith(eid + ".")):
            raise ValueError(f"[{i}]: bad permission id")
        if not isinstance(params, dict):
            raise ValueError(f"[{i}]: params is an object")
        if (eid, pid) in seen:
            raise ValueError(f"{pid or eid} is listed twice")
        seen.add((eid, pid))
        ld = (btext.load(eid) if btext.enabled(eid) else None) if manifests is None else manifests.get(eid)
        if ld is None:
            skipped.append(eid + (f" ({pid})" if pid else ""))
            continue
        if pid is None:   # a guest tool: only whether its bundle is copied in (#80); it reaches nothing on the host
            if ld["manifest"]["kind"] == "guest":
                exts[eid] = ld
            else:
                skipped.append(f"{eid} (a connected service is granted by permission)")
            continue
        perm = next((p for p in ld["manifest"].get("permissions") or [] if p["id"] == pid), None)
        if perm is None:
            skipped.append(f"{eid} ({pid})")
            continue
        btext.validate(params, btext.params_schema(perm), ld["refs"], f"{pid} params")
        exts[eid] = ld
        for a in ld["manifest"].get("actions") or []:
            if a.get("permission") == pid:
                grants[a["id"]] = {"extension": eid, "permission": pid, "params": params}
    return grants, exts, skipped


def tool_name(action):
    """Pi tool name of an action (ADR 0034 §3): providers allow letters, digits, _ and -, so my-service.search -> my-service_search."""
    return action.replace(".", "_")


def inline_refs(schema, refs):
    """A copy of an action's input schema with each $ref (a file in schemas/, checked at install, never cyclic)
    replaced by that schema, so the guest gets one plain JSON Schema to give Pi."""
    if isinstance(schema, list):
        return [inline_refs(x, refs) for x in schema]
    if not isinstance(schema, dict):
        return schema
    if "$ref" in schema:
        return {**inline_refs(refs[schema["$ref"]], refs), **{k: v for k, v in schema.items() if k != "$ref"}}
    return {k: inline_refs(v, refs) for k, v in schema.items()}


def turtle_tools(grants, exts):
    """What a turtle's Pi gets from its capabilities (#80, ADR 0034 §3): (bundles {id: snapshot guest/ folder},
    grants.json content, tool names). Guest tools bring their bundle and register their own tools; a connected
    service's granted actions are registered by Box Turtle's adapter in the image, which calls port 1032. grants.json
    only decides which tools the model sees: the host's grant table is what enforces."""
    bundles, actions = {}, []
    for eid, ld in sorted(exts.items()):
        m = ld["manifest"]
        if m["kind"] != "guest":
            continue
        bundles[eid] = os.path.join(btext.snapshot_dir(eid, m["release"]), "guest")
        for a in m["actions"]:
            actions.append({"id": a["id"], "tool": tool_name(a["id"]), "title": a["title"], "via": "guest"})
    for aid, g in sorted(grants.items()):
        ld = exts[g["extension"]]
        a = next(x for x in ld["manifest"]["actions"] if x["id"] == aid)
        actions.append({"id": aid, "tool": tool_name(aid), "title": a["title"], "service": ld["manifest"]["title"],
                        **({"description": a["description"]} if a.get("description") else {}),
                        "effect": a["effect"], "input": inline_refs(a["input"], ld["refs"]), "via": "host"})
    return bundles, {"version": 1, "actions": actions}, [x["tool"] for x in actions]


def params_narrower(old, new):
    """Params only restrict (ADR 0034 §5): absent means not restricted. So new is at least as narrow as old when it
    keeps every param old set, with the same value, or for a list a subset of it. It may add params old left unset."""
    for k, v in old.items():
        if k not in new:
            return False
        n = new[k]
        if isinstance(v, list) and isinstance(n, list):
            if not all(any(btext._same(x, y) for y in v) for x in n):
                return False
        elif not btext._same(v, n):
            return False
    return True


def check_cap_run(r):
    """The workflow run and step a turtle works for, passed to workers with each call (or None)."""
    if r is None:
        return None
    if not isinstance(r, dict) or set(r) - {"id", "step"} or not isinstance(r.get("id"), str) or not RUN_RE.match(r["id"]) \
            or type(r.get("step")) is not int or not 1 <= r["step"] <= 1000:
        raise ValueError('capability_run: {"id": run id, "step": number}')
    return {"id": r["id"], "step": r["step"]}


def start_workers():
    """At start: the workers of enabled services (their units have no install target, so they don't start alone)."""
    try:
        st_all = btext.state()
    except (OSError, ValueError) as e:
        log(f"extensions: can't read their state ({e}); no workers started")
        return
    for eid, st in st_all.items():
        try:   # one broken extension never stops the supervisor from starting
            ld = btext.load(eid)
            if st.get("enabled") and ld and ld["manifest"]["kind"] == "service":
                note = btext.write_unit(eid)
                note = btext.unit_ctl("start", eid) or note
                log(f"extension {eid} {ld['manifest']['release']}: worker {'started' if not note else 'not started: ' + note}")
        except Exception as e:
            log(f"extension {eid}: worker not started ({e!r})")



class Supervisor:
    def __init__(self):
        self.turtles = {}
        self.stopping = False
        self.mgmt_proc = None
        self.cg = None
        self.limits = clamp_limits(self.load_limits_file(), host_memory()["mem_total_mb"])
        self.capacity = self.load_capacity()
        self.inst_lock = asyncio.Lock()
        self.disk_pending = set()   # workspaces whose turtle is starting: they count as running for disk (#123)
        self.gh_states = {}         # single-use GitHub manifest states -> (expiry, "turtle" | "merger")
        self.task_events = []       # task reports from turtles (bt-task), drained by central command
        self.cap_events = []        # capability calls (ADR 0034), drained by central command for Activity; never args
        self.msg_events = []        # messages sent and acknowledged by turtles (bt-message), drained by central command
        self.notify_times = []      # recent desktop notifications (rate limit)
        self.cred_problem = None    # last rejected renewal: the sign-in needs the owner's attention
        self.streams = btinf.Streams()   # model streams at once, per connection (ADR 0033)

    def cred_issue(self, out, minutes):
        """Issue a turtle auth.json; remember a rejected sign-in (code 4) so the dashboard can say so."""
        try:
            btcred.cmd_issue(out, minutes)
            self.cred_problem = None
        except btcred.CredError as e:
            if e.code == 4:
                self.cred_problem = str(e)
            raise

    # ---------------- limits and capacity ----------------
    @staticmethod
    def load_limits_file():
        try:
            with open(LIMITS_FILE) as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return {}

    def set_limits(self, req):
        total = host_memory()["mem_total_mb"]
        merged = {**self.load_limits_file(), **{k: v for k, v in (req or {}).items() if k in limit_bounds(total)}}
        self.limits = clamp_limits(merged, total)
        write_json_atomic(LIMITS_FILE, self.limits)
        log(f"limits set: {self.limits}")
        return {"ok": True, "limits": self.limits, "bounds": limit_bounds(total)}

    @staticmethod
    def load_capacity():
        try:
            with open(CAPACITY_FILE) as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return {}

    def cap_today(self):
        day = time.strftime("%Y-%m-%d")
        d = self.capacity.setdefault(day, {"peak_running": 0, "peak_committed_mb": 0, "peak_used_mb": 0, "refused": {}})
        for old in sorted(self.capacity)[:-30]:     # keep 30 days
            del self.capacity[old]
        return d

    def cap_sample(self):
        d = self.cap_today()
        running = [t for t in self.turtles.values() if t.ended is None]
        d["peak_running"] = max(d["peak_running"], len(running))
        d["peak_committed_mb"] = max(d["peak_committed_mb"], self.committed_mb())
        used = sum(rss_mb(t.proc.pid) for t in running if t.proc)
        d["peak_used_mb"] = max(d["peak_used_mb"], used)
        try:
            write_json_atomic(CAPACITY_FILE, self.capacity)
        except OSError:
            pass

    def cap_refused(self, reason):
        d = self.cap_today()
        d["refused"][reason] = d["refused"].get(reason, 0) + 1
        self.cap_sample()

    def budget_mb(self):
        total = host_memory()["mem_total_mb"]
        return total - self.limits["reserve_mb"] - (MGMT_MEM_MB + VMM_OVERHEAD_MB) - SUPERVISOR_MB

    def committed_mb(self):
        return sum(t.mem + VMM_OVERHEAD_MB for t in self.turtles.values() if t.ended is None)

    def admit(self, mem):
        """Raise Refused if a VM with `mem` MB can't start now. Order: memory, disk (slots are checked at take)."""
        need = mem + VMM_OVERHEAD_MB
        if self.committed_mb() + need > self.budget_mb():
            raise Refused("memory", f"not enough memory budget for another {mem} MB turtle; it will start when one stops")
        if host_memory()["mem_available_mb"] - need < MIN_FREE_MEM_MB:
            raise Refused("memory", "this computer is low on free memory; the turtle will start when memory frees up")
        if disk_free() < MIN_FREE_DISK_LAUNCH:
            raise Refused("disk", "less than 2 GB of free disk; free some space")

    def capacity_report(self, probe_mb=512):
        mem = host_memory()
        budget, committed = self.budget_mb(), self.committed_mb()
        try:
            self.admit(probe_mb)
            nxt = None if self.free_slots() else "no_slot"
        except Refused as e:
            nxt = e.reason
        per = probe_mb + VMM_OVERHEAD_MB
        fit = max(budget // per, 0)
        today = self.cap_today()
        slots = len(tap_slots())
        return {"budget_mb": budget, "committed_mb": committed, "available_mb": mem["mem_available_mb"],
                "total_mb": mem["mem_total_mb"], "disk_free_gb": round(disk_free() / GB, 1),
                "next_refusal": nxt, "probe_mb": probe_mb, "memory_fits": fit, "slots": slots,
                "more_slots_would_fit": fit > slots and today["refused"].get("no_slot", 0) > 0,
                "today": today}

    # ---------------- slots ----------------
    def take_slot(self):
        for n in tap_slots():
            fd = os.open(os.path.join(RT, f"slot-{n}.lock"), os.O_WRONLY | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return n, fd
            except BlockingIOError:
                os.close(fd)
        return None, None

    def free_slots(self):
        free = 0
        for n in tap_slots():
            fd = os.open(os.path.join(RT, f"slot-{n}.lock"), os.O_WRONLY | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(fd, fcntl.LOCK_UN)
                free += 1
            except BlockingIOError:
                pass
            finally:
                os.close(fd)
        return free

    # ---------------- instances ----------------
    async def instance_create(self, req):
        size = req.get("size_gb")
        size = LIMITS["ws_default_gb"] if size is None else size
        group = req.get("group")
        if not isinstance(size, int) or isinstance(size, bool) or not LIMITS["ws_min_gb"] <= size <= LIMITS["ws_max_gb"]:
            return {"ok": False, "error": f"size_gb must be {LIMITS['ws_min_gb']}..{LIMITS['ws_max_gb']}"}
        if not isinstance(group, str) or not ID_RE.match(group) or group.startswith("job-"):
            return {"ok": False, "error": "bad group"}
        async with self.inst_lock:
            headroom, why = self.disk_room(size * GB)
            if headroom < MIN_FREE_DISK_RESERVE:
                self.cap_refused("disk")
                return {"ok": False, "reason": "disk", "error": f"not enough disk for a {size} GB workspace: {why}"}
            iid = "i-" + secrets.token_hex(4)
            d = inst_dir(iid)
            os.makedirs(d, mode=0o700)
            try:
                empty = tempfile.mkdtemp(dir=RT)
                try:
                    await asyncio.to_thread(make_disk, os.path.join(d, "work.ext4"), "bt-work", empty, f"{size}G")
                finally:
                    os.rmdir(empty)
                meta = {"id": iid, "size_gb": size, "group": group, "created": int(time.time() * 1000)}
                write_json_atomic(os.path.join(d, "meta.json"), meta)
            except Exception as e:
                shutil.rmtree(d, ignore_errors=True)
                return {"ok": False, "error": f"could not create the workspace: {e}"}
        log(f"instance {iid} created ({size} GB, group {group})")
        return {"ok": True, "instance": meta}

    def disk_room(self, need):
        """(bytes left after `need`, and what holds the disk in words) (#123). A running workspace (or one whose turtle
        is starting) may still grow to its full size, so its unwritten part is reserved; a stopped one can't grow and
        counts only what it holds, which disk_free already leaves out. Shared files keep room up to their quota."""
        growth = kept = 0
        runs = {}
        for m in inst_all():
            used = disk_used(os.path.join(inst_dir(m["id"]), "work.ext4"))
            if self.instance_busy(m["id"]) or m["id"] in self.disk_pending:
                growth += max(0, m["size_gb"] * GB - used)
            else:
                kept += used
                if str(m.get("group") or "").startswith("r-"):
                    runs[m["group"]] = runs.get(m["group"], 0) + used
        art = max(0, self.limits["artifact_total_mb"] * MB - disk_used(ARTIFACTS))
        free = disk_free()
        left = free - growth - art - need
        gb = lambda b: f"{b / GB:.0f} GB" if b >= GB else f"{b / MB:.0f} MB"
        why = (f"{gb(free)} free; running turtles may still write {gb(growth)} and shared files {gb(art)}, and 5 GB must stay "
               f"free. Stopped turtles' workspaces hold {gb(kept)}"
               + (f", {gb(sum(runs.values()))} of it from {len(runs)} workflow run{'s' if len(runs) != 1 else ''}" if runs else "")
               + ": delete finished runs (Workflows, a run, Delete run) or free disk")
        return left, why

    def instance_busy(self, iid):
        return any(t.instance == iid and t.ended is None for t in self.turtles.values())

    async def instance_delete(self, req):
        iid = req.get("id")
        if not inst_load(iid):
            return {"ok": False, "error": "no such instance"}
        if self.instance_busy(iid):
            return {"ok": False, "reason": "instance_busy", "error": "stop the turtle first"}
        async with self.inst_lock:
            shutil.rmtree(inst_dir(iid), ignore_errors=True)
        log(f"instance {iid} deleted")
        return {"ok": True}

    def instance_list(self):
        out = []
        for m in inst_all():
            out.append({**m, "used_mb": disk_used(os.path.join(inst_dir(m["id"]), "work.ext4")) // MB,
                        "running": self.instance_busy(m["id"])})
        return {"ok": True, "instances": out}

    # ---------------- turtle VMs ----------------
    async def launch(self, req, netcheck=None):
        """Start a turtle VM. netcheck (self-test only, never from the control API): list of "ip:port" targets the
        guest tries to connect to; "HOST" is replaced by this slot's host-side tap address."""
        try:
            return await self._launch(req, netcheck)
        except Refused as e:
            self.cap_refused(e.reason)
            return {"ok": False, "reason": e.reason, "error": str(e)}
        finally:
            self.disk_pending.discard(req.get("instance"))

    async def _launch(self, req, netcheck):
        turtle = req.get("turtle") or "pi-base"
        mode = req.get("mode")
        if turtle not in turtle_names():
            return {"ok": False, "error": f"unknown turtle {turtle!r}"}
        if mode not in ("job", "interactive", "login", "probe"):   # probe: Check model, from probe_model() only
            return {"ok": False, "error": "mode must be job or interactive"}
        mem = req.get("mem_mb") or 512
        if not isinstance(mem, int) or not LIMITS["mem_min"] <= mem <= self.limits["vm_mem_max_mb"]:
            return {"ok": False, "error": f"mem_mb must be {LIMITS['mem_min']}..{self.limits['vm_mem_max_mb']}"}
        rows, cols = req.get("rows") or 24, req.get("cols") or 80
        if not (isinstance(rows, int) and isinstance(cols, int) and 5 <= rows <= 300 and 20 <= cols <= 500):
            return {"ok": False, "error": "bad terminal size"}
        task = req.get("task") or ""
        files = req.get("files") or []
        profile = req.get("profile")
        iid = req.get("instance")
        inst = None
        if iid is not None:
            inst = inst_load(iid)
            if not inst or mode != "interactive":
                return {"ok": False, "error": "unknown instance (instances run in interactive mode)"}
            for t in self.turtles.values():
                if t.instance == iid and t.ended is None:
                    return {"ok": False, "reason": "instance_busy", "error": "this turtle is already running", "running_id": t.id}
            # A stopped workspace starting again may grow back to its full size (#123): that growth needs room
            async with self.inst_lock:
                grow = max(0, inst["size_gb"] * GB - disk_used(os.path.join(inst_dir(iid), "work.ext4")))
                headroom, why = self.disk_room(grow)
                if headroom < MIN_FREE_DISK_RESERVE:
                    raise Refused("disk", f"not enough disk to start this turtle (its {inst['size_gb']} GB workspace may grow): {why}")
                self.disk_pending.add(iid)
        decoded = []
        if profile is not None:
            if mode != "interactive" or not isinstance(profile, dict):
                return {"ok": False, "error": "profiles run in interactive mode"}
            pid, pname = profile.get("id"), profile.get("name")
            if not isinstance(pid, str) or not NAME_RE.match(pid):
                return {"ok": False, "error": "bad profile id"}
            if not isinstance(pname, str) or not 0 < len(pname) <= LIMITS["profile_name_max"]:
                return {"ok": False, "error": "bad profile name"}
            for k in ("append_system", "agents_md"):
                if not isinstance(profile.get(k) or "", str) or len(profile.get(k) or "") > LIMITS["prompt_max"]:
                    return {"ok": False, "error": f"{k} must be text of at most {LIMITS['prompt_max']} characters"}
            if inst is None:
                for t in self.turtles.values():
                    if t.profile == pid and t.ended is None:
                        return {"ok": False, "error": f"profile {pname!r} is already running", "running_id": t.id}
            gh = profile.get("github")
            if gh:
                if not isinstance(gh, dict) or gh.get("access") not in ("read", "write"):
                    return {"ok": False, "error": "github access must be read or write"}
                if isinstance(gh.get("repos"), list) and any(repo_provider(x) == "gitlab" for x in gh["repos"]):
                    return {"ok": False, "error": "GitLab projects go in profile.gitlab, not profile.github"}
                try:
                    gh = {"repos": btgithub.check_repos(gh.get("repos")), "access": gh["access"]}
                except btgithub.GitHubError as e:
                    return {"ok": False, "error": f"GitHub: {e}"}
            try:
                settings, model_conn = pi_settings(profile.get("settings"))
            except ValueError as e:
                return {"ok": False, "reason": "model" if "connection" in str(e) else None, "error": f"profile {e}"}
            try:
                grants, cap_ext, skipped = grant_table(profile.get("capabilities"))
                cap_run = check_cap_run(profile.get("capability_run"))
            except ValueError as e:
                return {"ok": False, "error": f"capabilities: {e}"}
            gl = profile.get("gitlab")
            if gl:
                if not isinstance(gl, dict) or gl.get("access") not in ("read", "write"):
                    return {"ok": False, "error": "gitlab access must be read or write"}
                repos = gl.get("repos")
                if (not isinstance(repos, list) or not 0 < len(repos) <= 20
                        or not all(isinstance(x, str) and GITLAB_ID_RE.match(x) and not x.endswith(".git") for x in repos)):
                    return {"ok": False, "error": "gitlab repos: 1 to 20 gitlab:group/project identities"}
                gl = {"repos": list(dict.fromkeys(repos)), "access": gl["access"]}
            profile = {**profile, "github": gh or None, "gitlab": gl or None, "pi_settings": settings, "model_conn": model_conn,
                       "grants": grants, "cap_ext": cap_ext, "cap_run": cap_run, "cap_skipped": skipped}
        assignment = req.get("assignment")
        if assignment is not None:
            if inst is None or not isinstance(assignment, dict):
                return {"ok": False, "error": "an assignment needs a turtle instance"}
            # id: the Pi session (one per task, or one per turtle per workflow run); task: what bt-task reports on
            aid, title, message = assignment.get("id"), assignment.get("title"), assignment.get("message")
            task_id = assignment.get("task", aid)
            if not isinstance(aid, str) or not TASK_RE.match(aid):
                return {"ok": False, "error": "bad assignment id"}
            if task_id is not None and (not isinstance(task_id, str) or not TASK_RE.match(task_id)):
                return {"ok": False, "error": "bad assignment task"}
            if not isinstance(title, str) or not 0 < len(title) <= 200 or not isinstance(message, str) or len(message) > LIMITS["task_max"]:
                return {"ok": False, "error": f"assignment: title 1..200 and message up to {LIMITS['task_max']} characters"}
            peers = assignment.get("peers")
            if peers is not None and (not isinstance(peers, list) or len(peers) > MSG["peers_max"] or any(
                    not isinstance(x, str) or not 0 < len(x) <= 60 or CONTROL_CHARS.search(x) for x in peers)):
                return {"ok": False, "error": "assignment: bad peers"}
            clean = {"id": aid, "task": task_id, "title": title, "message": message, "resume": assignment.get("resume") is True,
                     "run": peers is not None, "peers": peers or []}
            if "first" in assignment:   # central command composed the first message (or null: start idle in the session)
                first = assignment["first"]
                if first is not None and (not isinstance(first, str) or len(first) > LIMITS["task_max"] + 8000):
                    return {"ok": False, "error": "assignment: first message too long"}
                clean["first"] = first
            assignment = clean
        probe = None
        if mode == "probe":
            try:
                settings, conn = pi_settings(req.get("settings"))
            except ValueError as e:
                return {"ok": False, "reason": "model", "error": str(e)}
            if not conn:
                return {"ok": False, "error": "Check model needs a model server's model"}
            probe = {"pi_settings": settings, "model_conn": conn, "token": "bt-" + secrets.token_hex(8)}
        if mode == "job" and (not isinstance(task, str) or not task.strip() or len(task) > LIMITS["task_max"]):
            return {"ok": False, "error": f"a job needs a task of 1..{LIMITS['task_max']} characters"}
        if mode == "job" or profile is not None:
            if not isinstance(files, list) or len(files) > LIMITS["files_max"]:
                return {"ok": False, "error": "too many files"}
            total = 0
            for f in files:
                name = f.get("name") if isinstance(f, dict) else None
                if not isinstance(name, str) or not FILE_RE.match(name) or name == "task.txt":
                    return {"ok": False, "error": f"bad file name {name!r}"}
                try:
                    data = base64.b64decode(f.get("b64") or "", validate=True)
                except Exception:
                    return {"ok": False, "error": f"bad file data for {name}"}
                total += len(data)
                if total > LIMITS["files_bytes"]:
                    return {"ok": False, "error": "input files over 10 MB"}
                decoded.append((name, data))
        self.admit(mem)
        slot, lockfd = self.take_slot()
        if slot is None:
            raise Refused("no_slot", "all slots are in use; the turtle will start when one stops")
        tid = f"{turtle[:12]}-{secrets.token_hex(3)}"
        t = Turtle(tid, turtle, mode, slot, lockfd)
        t.mem = mem
        t.rows, t.cols = rows, cols      # the VM's terminal size is fixed at boot; the browser matches it
        t.instance = iid
        t.group = inst["group"] if inst else (f"job-{tid}" if mode == "job" else None)
        stage = tempfile.mkdtemp(dir=RT, prefix=f"stage-{tid}-")
        try:
            sdir, wdir = os.path.join(stage, "secrets"), os.path.join(stage, "work")
            os.makedirs(sdir), os.makedirs(wdir)
            model_conn = (profile or probe or {}).get("model_conn")
            if mode != "login" and not model_conn:   # a turtle on another model connection gets no ChatGPT token
                try:
                    await asyncio.to_thread(self.cred_issue, os.path.join(sdir, "auth.json"), 45)
                except btcred.CredError as e:
                    raise RuntimeError("ChatGPT is not connected: sign in on the Connections page first" if e.code == 3 else f"credentials: {e}")
            if inst is None:
                seed = os.path.join(TURTLES, turtle, "work-seed")
                if os.path.isdir(seed):
                    shutil.copytree(seed, wdir, dirs_exist_ok=True)
                if mode == "job":
                    with open(os.path.join(wdir, "task.txt"), "w") as fh:
                        fh.write(task + "\n")
                for name, data in decoded:
                    with open(os.path.join(wdir, name), "wb") as fh:
                        fh.write(data)
            elif decoded:  # durable workspace: inputs travel on the seed disk; the guest copies them to /work/inputs
                os.makedirs(os.path.join(sdir, "inputs"))
                for name, data in decoded:
                    with open(os.path.join(sdir, "inputs", name), "wb") as fh:
                        fh.write(data)
            if profile is not None:
                t.profile, t.profile_name = profile["id"], profile["name"]
                t.grants, t.cap_ext, t.cap_run = profile["grants"], profile["cap_ext"], profile["cap_run"]
                for k, fname in (("append_system", "APPEND_SYSTEM.md"), ("agents_md", "AGENTS.md")):
                    if (profile.get(k) or "").strip():
                        with open(os.path.join(sdir, fname), "w") as fh:
                            fh.write(profile[k])
                bundles, grants_json, tools = turtle_tools(t.grants, t.cap_ext)
                if grants_json["actions"]:   # guest bundles and the list of its tools (#80); the guest copies them to /agent
                    xdir = os.path.join(sdir, "extensions")
                    os.makedirs(xdir)
                    for eid, src in bundles.items():
                        await asyncio.to_thread(copy_bundle, src, os.path.join(xdir, eid))
                    with open(os.path.join(xdir, "grants.json"), "w") as fh:
                        json.dump(grants_json, fh)
                    t.tools = tools
                settings = profile.get("pi_settings")
                if settings and "defaultTools" in settings and t.tools:   # a profile that picks Pi's tools also gets these
                    settings = {**settings, "defaultTools": settings["defaultTools"] + t.tools}
                if settings:
                    with open(os.path.join(sdir, "settings.json"), "w") as fh:
                        json.dump(settings, fh)
                if model_conn:   # Pi's custom provider: this connection, through the proxy (ADR 0033)
                    with open(os.path.join(sdir, "models.json"), "w") as fh:
                        json.dump(model_conn["models_json"], fh)
                    t.model_conn, t.model = model_conn["conn"]["id"], model_conn["model"]
                gitconfig = ""
                if profile.get("github"):   # a token of this VM's own, for exactly these repositories (revoked at stop)
                    gh = profile["github"]
                    try:
                        tok = await asyncio.to_thread(btgithub.mint_fresh, gh["repos"], gh["access"])
                        ident = btgithub.identity()
                    except btgithub.GitHubError as e:
                        raise RuntimeError(f"GitHub: {e}")
                    t.github, t.gh_token = gh, tok
                    t.gh_tokens.append(tok["token"])
                    with open(os.path.join(sdir, "github-token"), "w") as fh:
                        fh.write(tok["token"])
                    with open(os.path.join(sdir, "github-repos"), "w") as fh:
                        fh.write("\n".join(gh["repos"]) + "\n")
                    gitconfig += (f"[user]\n\tname = {ident['name']}\n\temail = {ident['email']}\n"
                                  "[credential \"https://github.com\"]\n\thelper = bt\n")
                if profile.get("gitlab"):   # GitLab through the host proxy: the turtle never holds a token (ADR 0045)
                    gl = profile["gitlab"]
                    try:
                        seed = await asyncio.to_thread(btgitlab.turtle_seed, gl["repos"], gl["access"])
                    except btgitlab.GitLabError as e:
                        raise RuntimeError(f"GitLab: {e}")
                    t.gitlab = seed["grant"]
                    with open(os.path.join(sdir, "gitlab-repos"), "w") as fh:
                        fh.write(seed["repos"])
                    for name, text in seed["files"].items():
                        with open(os.path.join(sdir, name), "w") as fh:
                            fh.write(text)
                    gitconfig += seed["gitconfig"]
                if gitconfig:
                    with open(os.path.join(sdir, "gitconfig"), "w") as fh:
                        fh.write(gitconfig + "[init]\n\tdefaultBranch = main\n[push]\n\tautoSetupRemote = true\n")
            if probe:   # Check model: Pi's settings and models.json as a turtle would get them, and the token to read
                with open(os.path.join(sdir, "settings.json"), "w") as fh:
                    json.dump(probe["pi_settings"], fh)
                with open(os.path.join(sdir, "models.json"), "w") as fh:
                    json.dump(model_conn["models_json"], fh)
                with open(os.path.join(sdir, "probe-token"), "w") as fh:
                    fh.write(probe["token"] + "\n")
                t.model_conn, t.model, t.probe_token = model_conn["conn"]["id"], model_conn["model"], probe["token"]
            if assignment:   # the guest starts Pi in this assignment's own session
                t.task, t.task_id = assignment["id"], assignment["task"]
                t.peers, t.run = assignment["peers"], assignment["run"]
                with open(os.path.join(sdir, "task.json"), "w") as fh:
                    json.dump(assignment, fh)
            t.secrets = os.path.join(RT, f"secrets-{tid}.ext4")
            t.cfg = os.path.join(RT, f"vm-{tid}.json")
            t.vsock = os.path.join(RT, f"tv-{tid}.sock")
            t.api = os.path.join(RT, f"api-{tid}.sock")
            t.paths = [t.secrets, t.cfg, t.vsock, t.api] + [t.vsock + f"_{p}" for p in (1025, 1026, 1027, 1028, 1029, 1030, 1031, 1032, 1033)]
            seed_mb = 8 + 2 * (sum(len(d) for _, d in decoded) + dir_bytes(os.path.join(sdir, "extensions"))) // MB
            await asyncio.to_thread(make_disk, t.secrets, "bt-secrets", sdir, f"{seed_mb}M")
            if inst is not None:
                t.work = os.path.join(inst_dir(iid), "work.ext4")
            else:
                os.makedirs(JOBS, mode=0o700, exist_ok=True)
                t.work = os.path.join(JOBS, f"work-{tid}.ext4")
                t.paths.append(t.work)
                await asyncio.to_thread(make_disk, t.work, "bt-work", wdir, JOB_WORK_SIZE)
            if netcheck:  # a listener on the host's side of this tap; the firewall must keep the guest out
                srv = await asyncio.start_server(lambda r, w: w.close(), f"10.200.{slot}.1", 0)
                t.servers.append(srv)
                port = srv.sockets[0].getsockname()[1]
                netcheck = [x.replace("HOST", f"10.200.{slot}.1:{port}") for x in netcheck]
        except Exception as e:
            self.cleanup(t)
            return {"ok": False, "error": str(e)}
        finally:
            shutil.rmtree(stage, ignore_errors=True)
        bt_mode = mode if mode in ("job", "probe") else "interactive"
        bt_cred = "login" if mode == "login" else "inject"
        cfg = {
            "boot-source": {"kernel_image_path": KERNEL, "boot_args":
                f"console=ttyS0 reboot=k panic=1 pci=off quiet ip=10.200.{slot}.2::10.200.{slot}.1:255.255.255.252::eth0:off "
                f"bt_dns=8.8.8.8 bt_mode={bt_mode} bt_cred={bt_cred} bt_tokens={int(mode not in ('login', 'probe'))} bt_model={int(bool(t.model_conn))} bt_gitlab={int(bool(t.gitlab))} "
                f"bt_rows={rows} bt_cols={cols} init=/init-turtle.sh"
                + (f" bt_netcheck={','.join(netcheck)}" if netcheck else "")},
            "drives": [
                {"drive_id": "rootfs", "path_on_host": os.path.join(TURTLES, turtle, "rootfs.ext4"), "is_root_device": True, "is_read_only": True},
                {"drive_id": "work", "path_on_host": t.work, "is_root_device": False, "is_read_only": False},
                {"drive_id": "secrets", "path_on_host": t.secrets, "is_root_device": False, "is_read_only": True},
            ],
            "network-interfaces": [{"iface_id": "eth0", "guest_mac": f"06:00:AC:10:{slot:02x}:02", "host_dev_name": f"bt-tap{slot}"}],
            "machine-config": {"vcpu_count": t.vcpus, "mem_size_mib": mem},
            # Each VM has its own vsock socket. The host answers only the ports below on it; the management API
            # (mgmt.vsock_1024) is a different socket no turtle can reach.
            "vsock": {"guest_cid": 3, "uds_path": t.vsock},
        }
        handlers = []
        if mode == "login":
            handlers.append((1029, self.handle_signin))           # sign-in VMs: hand the new sign-in back, nothing else
        else:
            if t.model_conn:
                handlers.append((1031, self.handle_model))        # its one model connection, through the proxy
            else:
                handlers.append((1025, self.handle_token))        # fresh ChatGPT access token
            if t.github:
                handlers.append((1026, self.handle_gh_token))     # GitHub token for this turtle's repositories
            if t.gitlab:
                handlers.append((1033, self.handle_gitlab))       # its GitLab projects, through the host proxy
            if t.group:
                handlers.append((1027, self.handle_artifact))     # shared files of this turtle's group
            if t.task:
                handlers.append((1028, self.handle_task))         # the turtle reports on its task (bt-task)
            if t.task:
                handlers.append((1030, self.handle_message))      # messages: within its workflow run (bt-message); Continue
            if t.grants:
                handlers.append((1032, self.handle_cap))          # its granted actions of connected services (ADR 0034)
        try:
            for port, h in handlers:
                srv = await asyncio.start_unix_server(lambda r, w, t=t, h=h: h(t, r, w), path=t.vsock + f"_{port}",
                                                      limit=CAP_LINE_MAX if port == 1032 else 64 * 1024)
                os.chmod(t.vsock + f"_{port}", 0o600)
                t.servers.append(srv)
            write_private(t.cfg, json.dumps(cfg))
            t.cgroup = self.cg.create(f"vm-{tid}", mem, t.vcpus) if self.cg else None
            argv = Cgroups.wrap(t.cgroup, [FIRECRACKER, "--api-sock", t.api, "--config-file", t.cfg])
            if mode in ("job", "probe"):
                t.proc = await asyncio.create_subprocess_exec(*argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                                              stderr=subprocess.STDOUT, start_new_session=True)
                asyncio.create_task(self.pump_pipe(t))
            else:
                master, slave = pty.openpty()
                tty.setraw(slave)  # keys reach Pi unchanged (Enter stays \r)
                t.proc = await asyncio.create_subprocess_exec(*argv, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
                os.close(slave)
                t.master = master
                os.set_blocking(master, False)
                asyncio.get_running_loop().add_reader(master, self.pump_pty, t)
        except Exception as e:
            self.cleanup(t)
            return {"ok": False, "error": f"could not start the VM: {e}"}
        self.turtles[tid] = t
        asyncio.create_task(self.watch(t))
        asyncio.create_task(self.boot_watchdog(t))
        self.cap_sample()
        log(f"launched {tid} ({mode}, {turtle}, slot {slot}, {mem} MB"
            f"{', instance ' + iid if iid else ''}{', profile ' + t.profile if t.profile else ''}"
            f"{', task ' + t.task if t.task else ''})")
        if profile and profile["cap_skipped"]:
            log(f"{tid}: not granted at launch (not installed, disabled or unknown): {', '.join(profile['cap_skipped'])}")
        return {"ok": True, "id": tid, "slot": slot, **({"capabilities_skipped": profile["cap_skipped"]} if profile and profile["cap_skipped"] else {})}

    async def boot_watchdog(self, t):
        await asyncio.sleep(BOOT_TIMEOUT_S)
        if t.ended is None and not t.booted:
            t.state = "failed"
            t.note = f"did not start within {BOOT_TIMEOUT_S} s"
            log(f"{t.id}: {t.note}; killing")
            try:
                t.proc.kill()
            except ProcessLookupError:
                pass

    async def handle_token(self, t, reader, writer):
        """Answer a turtle's token request: an auth.json with a fresh access token and blank refresh tokens."""
        try:
            now = time.time()
            if t.ended is not None or now - t.token_last < LIMITS["token_min_interval_s"]:
                return
            t.token_last = now
            fd, tmp = tempfile.mkstemp(dir=RT, prefix=f"token-{t.id}-")
            os.close(fd)
            try:
                await asyncio.to_thread(self.cred_issue, tmp, LIMITS["token_min_minutes"])
                with open(tmp, "rb") as fh:
                    writer.write(fh.read())
                await writer.drain()
            except btcred.CredError as e:
                log(f"token request from {t.id} failed: {e}")
            finally:
                os.unlink(tmp)
        except Exception as e:
            log(f"token channel error ({t.id}): {e!r}")
        finally:
            writer.close()

    async def handle_model(self, t, reader, writer):
        """A turtle's request to its model connection (ADR 0033). The connection is read fresh from the host's
        store: a deleted connection stops working at once, and a changed key applies to the next request."""
        c = btinf.get(t.model_conn) if t.ended is None else None
        if c is None:
            btinf._reply(writer, 503, "this turtle's model connection was removed")
            writer.close()
            return
        await btinf.proxy(c, t.model, self.streams, reader, writer, log, t.id,
                          on_wait=lambda w: setattr(t, "model_wait", w))

    async def handle_gitlab(self, t, reader, writer):
        """A turtle's request to GitLab (ADR 0045). The grant is read for each request: a stopped turtle or a
        narrowed grant applies at once, and stopping closes the connections still open."""
        t.gl_conns.add(writer)
        try:
            await btgitlab.proxy(lambda: (t.gitlab or None) if t.ended is None else None,
                                 f"http://127.0.0.1:{btgitlab.GUEST_PORT}", reader, writer, log, t.id)
        finally:
            t.gl_conns.discard(writer)

    def gitlab_close(self, t):
        for w in list(t.gl_conns):
            try:
                w.transport.abort()
            except Exception:
                pass
        t.gl_conns.clear()

    async def gitlab_rotation_loop(self):
        """Rotate GitLab tokens before they expire (ADR 0045): soon after start, then twice a day. Every hour, ask GitLab
        whether a made token was revoked or expired, so Connections shows it (#168)."""
        await asyncio.sleep(90)
        n = 0
        while True:
            if n % 12 == 0:
                try:
                    r = await asyncio.to_thread(btgitlab.rotate_due)
                    if r["rotated"]:
                        log(f"GitLab: rotated {', '.join(r['rotated'])}")
                    for f in r["failed"]:
                        log(f"GitLab: rotation failed: {f}")
                except btgitlab.GitLabError as e:
                    log(f"GitLab: rotation check failed: {e}")
                except Exception as e:
                    log(f"GitLab: rotation error {e!r}")
            await self.gitlab_check_tokens()
            n += 1
            await asyncio.sleep(3600)

    async def gitlab_check_tokens(self):
        self.gl_checked = time.monotonic()
        try:
            r = await asyncio.to_thread(btgitlab.check_tokens)
            for x in r["dead"]:
                log(f"GitLab: token refused (revoked or expired): {x}")
        except btgitlab.GitLabError as e:
            log(f"GitLab: token check failed: {e}")
        except Exception as e:
            log(f"GitLab: token check error {e!r}")

    async def gitlab_control(self, op, req):
        """Connections → GitLab: status, connect, sync (make or revoke project tokens), disconnect."""
        try:
            if op == "gitlab_status":
                # Connections asks often; GitLab is asked about the made tokens at most every 5 minutes (#168)
                if time.monotonic() - getattr(self, "gl_checked", -1e9) > 300:
                    await self.gitlab_check_tokens()
                return await asyncio.to_thread(btgitlab.status)
            if op == "gitlab_connect":
                r = await asyncio.to_thread(btgitlab.connect, {k: req[k] for k in ("url", "ca", "ip", "setup_token") if k in req})
                if r.get("address_changed"):   # nothing made at the old address may be used again
                    for t in self.turtles.values():
                        if t.gitlab:
                            t.gitlab = None
                            self.gitlab_close(t)
                log(f"GitLab: connected to {r['url']}{' (address changed: old tokens forgotten)' if r.get('address_changed') else ''}")
                return r
            if op == "gitlab_sync":
                repos = req.get("repos")
                if not isinstance(repos, list) or not all(isinstance(x, str) and x.startswith(GITLAB_PREFIX) for x in repos):
                    return {"ok": False, "error": "repos: a list of gitlab: projects"}
                r = await asyncio.to_thread(btgitlab.sync, repos)
                for t in self.turtles.values():   # a project no longer approved: its turtles lose it now
                    if t.gitlab and any(x not in repos for x in t.gitlab):
                        t.gitlab = {k: v for k, v in t.gitlab.items() if k in repos} or None
                        self.gitlab_close(t)
                return r
            if op == "gitlab_narrow":   # a profile's GitLab grant changed: its running turtles keep only what both allow
                pid, repos, access = req.get("profile"), req.get("repos"), req.get("access")
                if not isinstance(pid, str) or not isinstance(repos, list) or access not in ("read", "write", None):
                    return {"ok": False, "error": "profile, repos and access (read, write or none)"}
                narrowed = []
                for t in self.turtles.values():
                    if t.profile != pid or t.ended is not None or not t.gitlab:
                        continue
                    new = btgitlab.narrow(t.gitlab, repos, access)
                    if new != t.gitlab:
                        t.gitlab = new or None
                        self.gitlab_close(t)
                        narrowed.append(t.id)
                return {"ok": True, "narrowed": narrowed}
            if op == "gitlab_disconnect":
                for t in self.turtles.values():
                    if t.gitlab:
                        t.gitlab = None
                        self.gitlab_close(t)
                r = await asyncio.to_thread(btgitlab.disconnect)
                log("GitLab: disconnected")
                return r
        except btgitlab.GitLabError as e:
            return {"ok": False, "error": str(e), "kind": e.kind}
        return {"ok": False, "error": "unknown GitLab request"}

    async def handle_gh_token(self, t, reader, writer):
        """Answer a turtle's GitHub token request: a token limited to the turtle's own repositories and access."""
        try:
            now = time.time()
            if t.ended is not None or not t.github or now - t.gh_last < LIMITS["token_min_interval_s"]:
                return
            t.gh_last = now
            try:
                tok = t.gh_token
                if not tok or tok["expires"] - now < 15 * 60:
                    tok = await asyncio.to_thread(btgithub.mint_fresh, t.github["repos"], t.github["access"])
                    if t.ended is not None:   # stopped meanwhile: don't leave a live token behind
                        await asyncio.to_thread(btgithub.revoke, tok["token"])
                        return
                    t.gh_token = tok
                    t.gh_tokens.append(tok["token"])
                writer.write(tok["token"].encode())
                await writer.drain()
            except btgithub.GitHubError as e:
                log(f"GitHub token request from {t.id} failed: {e}")
        except Exception as e:
            log(f"GitHub token channel error ({t.id}): {e!r}")
        finally:
            writer.close()

    async def handle_signin(self, t, reader, writer):
        """A sign-in VM hands back Pi's auth.json once, when Pi exits. Validated and stored by bt-cred."""
        try:
            if t.note:
                return
            data = b""
            while len(data) <= 256 * 1024:
                chunk = await asyncio.wait_for(reader.read(65536), 30)
                if not chunk:
                    break
                data += chunk
            if len(data) > 256 * 1024:
                t.note = "sign-in not stored: too large"
                return
            fd, tmp = tempfile.mkstemp(dir=RT, prefix="signin-")
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(data)
                try:
                    empty = not json.loads(data or b"{}")
                except ValueError:
                    empty = False
                if empty:
                    t.note = "no sign-in was made"
                else:
                    await asyncio.to_thread(btcred.cmd_import, tmp)
                    self.cred_problem = None
                    t.note = "sign-in stored on the host"
            except btcred.CredError as e:
                t.note = f"sign-in not stored: {e}"
            finally:
                os.unlink(tmp)
            log(f"{t.id}: {t.note}")
        except Exception as e:
            log(f"sign-in channel error ({t.id}): {e!r}")
        finally:
            writer.close()

    async def handle_task(self, t, reader, writer):
        """A turtle reports on its task: one JSON line {"state": done|blocked|failed, "message": "..."}."""
        try:
            if t.ended is not None:
                return
            try:
                req = json.loads(await asyncio.wait_for(reader.readline(), 30))
                state, message = req.get("state"), req.get("message") or ""
            except Exception:
                writer.write(b'{"ok": false, "error": "malformed report"}\n')
                return
            if state not in TASK_STATES + MODEL_STATES or not isinstance(message, str) or len(message) > 4000:
                writer.write(b'{"ok": false, "error": "state must be done, blocked, failed or rework; message up to 4000 characters"}\n')
                return
            kind, retries = req.get("kind"), req.get("retries", 0)
            if state == "model_failed" and (kind not in MODEL_KINDS or type(retries) is not int or not 0 <= retries <= 10):
                writer.write(b'{"ok": false, "error": "model_failed: kind must be service, signin, limit, model_missing or other"}\n')
                return
            if state in MODEL_STATES and req.get("handoff") is not None:
                writer.write(b'{"ok": false, "error": "no hand-off with a model report"}\n')
                return
            if state == "rework" and not t.run:
                writer.write(b'{"ok": false, "error": "rework is only for workflow steps"}\n')
                return
            now = time.time()
            if state != "settled" and now - t.task_last < 2:   # settled: once per Pi run, and never delays a report
                writer.write(b'{"ok": false, "error": "too many reports; wait a moment"}\n')
                return
            if state != "settled":
                t.task_last = now
            handoff = None
            if req.get("handoff") is not None:
                try:
                    handoff = await self.check_handoff(t, req["handoff"], state)
                except ValueError as e:
                    writer.write(json.dumps({"ok": False, "error": f"hand-off not accepted: {e}"}).encode() + b"\n")
                    return
            turn_reported, t.reported_turn = t.reported_turn, state != "settled"
            self.task_events = self.task_events[-499:] + [{"task": t.task_id, "session": t.task, "vm": t.id, "instance": t.instance,
                                                          "state": state, "message": message, "handoff": handoff,
                                                          **({"kind": kind, "retries": retries} if state == "model_failed" else {}),
                                                          "time": int(now * 1000)}]
            log(f"{t.id}: task {t.task_id or t.task} {('turn ended after its report' if turn_reported else 'turn ended without a report') if state == 'settled' else 'reported ' + state}{' with a hand-off' if handoff else ''}")
            writer.write(json.dumps({"ok": True, **({"handoff": handoff} if handoff else {})}).encode() + b"\n")
        except Exception as e:
            log(f"task channel error ({t.id}): {e!r}")
        finally:
            try:
                await writer.drain()
            except Exception:
                pass
            writer.close()

    async def check_handoff(self, t, h, state):
        """A typed hand-off (ADR 0022): code as repository + branch + exact commit (checked on GitHub), shared files
        pinned to a version (versions never change). Only the turtle's own repositories and its own run's files."""
        if state not in ("done", "rework") or not t.run:
            raise ValueError("a hand-off goes with done or rework, in a workflow step")
        if not isinstance(h, dict) or set(h) - {"repo", "branch", "commit", "files"}:
            raise ValueError("fields: repo, branch, commit, files")
        out = {}
        if any(h.get(k) for k in ("repo", "branch", "commit")):
            repo, branch, commit = h.get("repo"), h.get("branch"), h.get("commit")
            gl = repo_provider(repo) == "gitlab"
            if gl and not t.gitlab:
                raise ValueError("this turtle has no GitLab projects")
            if gl and repo not in t.gitlab:
                raise ValueError(f"{repo!r} is not one of this turtle's GitLab projects ({', '.join(t.gitlab)})")
            if not gl and not t.github:
                raise ValueError("this turtle has no GitHub repositories")
            if not gl and repo not in t.github["repos"]:
                raise ValueError(f"{repo!r} is not one of this turtle's repositories ({', '.join(t.github['repos'])})")
            if not isinstance(branch, str) or not BRANCH_RE.match(branch):
                raise ValueError("give the branch the work is on (--branch NAME)")
            if not isinstance(commit, str) or not SHA_RE.match(commit):
                raise ValueError("give the full 40-character commit SHA (git rev-parse HEAD)")
            try:
                mod = btgitlab if gl else btgithub
                ok, why = await asyncio.wait_for(asyncio.to_thread(mod.commit_exists, repo, commit, branch), 40)
            except (btgithub.GitHubError, btgitlab.GitLabError, asyncio.TimeoutError) as e:
                raise ValueError(f"couldn't check the commit with {'GitLab' if gl else 'GitHub'} ({e or 'timeout'}); try again")
            if not ok:
                raise ValueError(why)
            out.update(repo=repo, branch=branch, commit=commit)
        files = h.get("files") or []
        if not isinstance(files, list) or len(files) > 20:
            raise ValueError("at most 20 files")
        pinned = []
        for f in files:
            name, version = (f.get("name"), f.get("version") or 0) if isinstance(f, dict) else (None, None)
            if not isinstance(name, str) or not FILE_RE.match(name) or not isinstance(version, int) or version < 0:
                raise ValueError(f"bad file {f!r}")
            path, meta = artifact_path(t.group, name, version)
            if not path:
                raise ValueError(f"{name}{' version ' + str(version) if version else ''} is not in this workflow's shared files (bt-artifact publish it first)")
            pinned.append({"name": name, "version": meta["version"], "sha256": meta["sha256"], "size": meta["size"]})
        if pinned:
            out["files"] = pinned
        return out or None

    async def handle_message(self, t, reader, writer):
        """Messages between the turtles of one workflow run (ADR 0022). One JSON line per connection:
        {"op": "send", "to": NAME, "text": ...}   queued for central command, which checks membership and delivers it
        {"op": "inbox"}                            messages waiting for this turtle (each handed out once per VM)
        {"op": "ack", "ids": [...]}                these reached the conversation"""
        try:
            if t.ended is not None:
                return
            try:
                req = json.loads(await asyncio.wait_for(reader.readline(), 30))
                op = req.get("op")
            except Exception:
                writer.write(b'{"ok": false, "error": "malformed request"}\n')
                return
            now = time.time()
            if op == "send" and not t.run:
                resp = {"ok": False, "error": "messages to other turtles are only for workflow runs"}
            elif op == "send":
                to, text = req.get("to"), req.get("text")
                peer = next((p for p in t.peers if isinstance(to, str) and p.casefold() == to.strip().casefold()), None)
                if peer is None:
                    log(f"{t.id}: message to {str(to)[:60]!r} refused (not in this workflow run)")
                    self.msg_events = self.msg_events[-499:] + [{"type": "refused", "vm": t.id, "instance": t.instance,
                        "session": t.task, "to": str(to)[:60], "time": int(now * 1000)}]
                    resp = {"ok": False, "error": f"You can't message {str(to)[:60]!r} in this workflow run. You can message: {', '.join(t.peers) or 'nobody'}"}
                elif not isinstance(text, str) or not text.strip() or len(text) > MSG["text_max"]:
                    resp = {"ok": False, "error": f"message: 1 to {MSG['text_max']} characters"}
                else:
                    t.msg_times = [x for x in t.msg_times if now - x < MSG["window_s"]]
                    if t.msg_times and now - t.msg_times[-1] < MSG["min_interval_s"] or len(t.msg_times) >= MSG["window_max"]:
                        resp = {"ok": False, "error": "too many messages; wait a little, or finish the work and hand it off"}
                    else:
                        t.msg_times.append(now)
                        mid = "m-" + secrets.token_hex(6)
                        self.msg_events = self.msg_events[-499:] + [{"type": "send", "id": mid, "vm": t.id, "instance": t.instance,
                            "session": t.task, "to": peer, "text": text, "time": int(now * 1000)}]
                        log(f"{t.id}: message {mid} to {peer}")
                        resp = {"ok": True, "id": mid, "note": f"Box Turtle delivers it into {peer}'s conversation (starting {peer} if needed). Replies arrive in your conversation."}
            elif op == "inbox":
                items = [x for x in t.inbox if x["id"] not in t.handed][:20]
                t.handed.update(x["id"] for x in items)
                resp = {"ok": True, "messages": items}
            elif op == "ack":
                ids = [i for i in (req.get("ids") or [])[:50] if isinstance(i, str) and MSG_ID_RE.match(i)]
                t.inbox = [x for x in t.inbox if x["id"] not in ids]
                for i in ids:
                    self.msg_events = self.msg_events[-499:] + [{"type": "ack", "id": i, "vm": t.id, "time": int(now * 1000)}]
                resp = {"ok": True}
            else:
                resp = {"ok": False, "error": "op must be send, inbox or ack"}
            writer.write(json.dumps(resp).encode() + b"\n")
        except Exception as e:
            log(f"message channel error ({t.id}): {e!r}")
        finally:
            try:
                await writer.drain()
            except Exception:
                pass
            writer.close()

    def inbox_put(self, req):
        """Central command hands a running turtle with a task messages: from other turtles or its next step (workflow
        runs), or "try again" when the person continues after a model failure (ADR 0028)."""
        t = self.turtles.get(req.get("vm") if isinstance(req.get("vm"), str) else "")
        if not t or t.ended is not None or not t.task:
            return {"ok": False, "error": "not a running turtle with a task"}
        items = req.get("items")
        if not isinstance(items, list) or not items or len(items) > 50:
            return {"ok": False, "error": "items: 1 to 50"}
        have = {x["id"] for x in t.inbox} | t.handed
        for it in items:
            if not isinstance(it, dict) or not isinstance(it.get("id"), str) or not MSG_ID_RE.match(it["id"]) or \
                    not isinstance(it.get("text"), str) or not 0 < len(it["text"]) <= LIMITS["task_max"] + MSG["text_max"]:
                return {"ok": False, "error": "bad item"}
        added = [{"id": it["id"], "text": it["text"]} for it in items if it["id"] not in have]
        if len(t.inbox) + len(added) > MSG["inbox_max"]:
            return {"ok": False, "error": "inbox full"}
        t.inbox += added
        return {"ok": True, "added": len(added)}

    async def handle_artifact(self, t, reader, writer):
        """Shared files for the turtle's own group: publish | list | fetch. Header: one JSON line; publish then
        sends exactly `size` bytes; fetch answers a JSON line followed by the bytes."""
        tmp = None
        try:
            if t.ended is not None:
                return
            try:
                req = json.loads(await asyncio.wait_for(reader.readline(), 30))
                op = req.get("op")
            except Exception:
                writer.write(b'{"ok": false, "error": "malformed request"}\n')
                return
            now = time.time()
            if now - t.art_last < LIMITS["artifact_req_interval_s"]:
                writer.write(b'{"ok": false, "error": "too many requests; wait a second"}\n')
                return
            t.art_last = now
            group = t.group
            if op == "list":
                writer.write(json.dumps({"ok": True, "group": group, "artifacts": artifact_list(group)}).encode() + b"\n")
            elif op == "fetch":
                name, version = req.get("name"), req.get("version") or 0
                if not isinstance(name, str) or not FILE_RE.match(name) or not isinstance(version, int) or version < 0:
                    writer.write(b'{"ok": false, "error": "bad name or version"}\n')
                    return
                path, meta = artifact_path(group, name, version)
                if not path:
                    writer.write(b'{"ok": false, "error": "no such artifact"}\n')
                    return
                writer.write(json.dumps({"ok": True, **meta}).encode() + b"\n")
                with open(path, "rb") as fh:
                    for chunk in iter(lambda: fh.read(MB), b""):
                        writer.write(chunk)
                        await writer.drain()
            elif op == "publish":
                name, size = req.get("name"), req.get("size")
                lim = self.limits
                if not isinstance(name, str) or not FILE_RE.match(name):
                    writer.write(b'{"ok": false, "error": "bad name"}\n')
                    return
                if not isinstance(size, int) or not 0 <= size <= lim["artifact_max_mb"] * MB:
                    writer.write(json.dumps({"ok": False, "error": f"size must be 0..{lim['artifact_max_mb']} MB"}).encode() + b"\n")
                    return
                if disk_used(group_dir(group)) + size > lim["artifact_group_mb"] * MB:
                    writer.write(b'{"ok": false, "error": "this group\'s shared file quota is full"}\n')
                    return
                if disk_used(ARTIFACTS) + size > lim["artifact_total_mb"] * MB:
                    writer.write(b'{"ok": false, "error": "the shared file store is full"}\n')
                    return
                os.makedirs(group_dir(group), mode=0o700, exist_ok=True)
                fd, tmp = tempfile.mkstemp(dir=group_dir(group), prefix=".upload-")
                left = size
                with os.fdopen(fd, "wb") as fh:
                    while left:
                        chunk = await asyncio.wait_for(reader.read(min(left, MB)), 120)
                        if not chunk:
                            break
                        fh.write(chunk)
                        left -= len(chunk)
                if left:
                    writer.write(b'{"ok": false, "error": "upload ended early"}\n')
                    return
                meta = await asyncio.to_thread(artifact_store, group, name, tmp, t.instance or t.id)
                tmp = None
                log(f"{t.id} published {name} v{meta['version']} ({meta['size']} bytes) to {group}")
                writer.write(json.dumps({"ok": True, **meta}).encode() + b"\n")
            else:
                writer.write(b'{"ok": false, "error": "unknown op"}\n')
        except Exception as e:
            log(f"artifact channel error ({t.id}): {e!r}")
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            try:
                await writer.drain()
            except Exception:
                pass
            writer.close()

    async def pump_pipe(self, t):
        while True:
            data = await t.proc.stdout.read(65536)
            if not data:
                break
            t.feed(data)

    def pump_pty(self, t):
        try:
            data = os.read(t.master, 65536)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            asyncio.get_running_loop().remove_reader(t.master)
            return
        t.feed(data)

    async def watch(self, t):
        rc = await t.proc.wait()
        await asyncio.sleep(0.2)
        if t.master is not None:
            try:
                asyncio.get_running_loop().remove_reader(t.master)
                os.close(t.master)
            except OSError:
                pass
            t.master = None
        t.ended = int(time.time() * 1000)
        if t.state != "failed":
            t.state = "stopped"
        if t.mode == "job":
            try:
                self.collect_job_result(t)
            except Exception as e:
                t.note = f"could not collect results: {e}"
        for w in list(t.clients):
            try:
                w.close()
            except Exception:
                pass
        t.clients.clear()
        self.cleanup(t)
        t.done.set()
        log(f"stopped {t.id} (firecracker exit {rc}){' - ' + t.note if t.note else ''}")

    def collect_job_result(self, t):
        """A job publishes /work as result.tar to its private job group before powering off. Keep those bytes
        (never parsed here) until central command fetches the result, then drop the group."""
        path, meta = artifact_path(t.group, "result.tar")
        if path:
            if meta["size"] > LIMITS["tar_max"]:
                t.note = "output files over 20 MB; not kept"
            else:
                with open(path, "rb") as fh:
                    t.tar = fh.read()
        shutil.rmtree(group_dir(t.group), ignore_errors=True)

    def cleanup(self, t):
        self.gitlab_close(t)
        if t.gh_tokens:   # this VM's GitHub tokens stop working now, not when they expire (ADR 0022)
            toks, t.gh_tokens = t.gh_tokens, []
            asyncio.get_running_loop().create_task(self.revoke_tokens(t.id, toks))
        for srv in t.servers:
            srv.close()
        t.servers = []
        for p in t.paths:
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass
        if t.lockfd is not None:
            os.close(t.lockfd)
            t.lockfd = None
        Cgroups.remove(t.cgroup)
        t.cgroup = None

    async def revoke_tokens(self, tid, toks):
        n = 0
        for tok in toks:
            try:
                await asyncio.to_thread(btgithub.revoke, tok)
                n += 1
            except Exception as e:
                log(f"{tid}: could not revoke a GitHub token: {e}")
        if n:
            log(f"{tid}: revoked {n} GitHub token{'s' if n > 1 else ''}")

    def result(self, tid):
        t = self.turtles.get(tid)
        if not t:
            return {"ok": False, "error": "unknown id (already collected or expired)"}
        if t.ended is None:
            return {"ok": True, "done": False, "state": t.state}
        text = t.console.decode("utf-8", "replace").replace("\r", "")
        answer = "\n".join(l[8:] for l in text.splitlines() if l.startswith("BT-OUT: "))
        m = re.search(r"BT: job exit=(\d+)", text)
        del self.turtles[tid]
        return {"ok": True, "done": True, "mode": t.mode, "ended": t.ended, "state": t.state, "instance": t.instance,
                "exit_code": int(m.group(1)) if m else None, "answer": answer if t.mode == "job" else None,
                "console": text[-200_000:], "note": t.note,
                "tar_b64": base64.b64encode(t.tar).decode() if t.tar else None}

    async def api_put(self, sock, path, body):
        r, w = await asyncio.open_unix_connection(sock)
        data = json.dumps(body).encode()
        w.write(f"PUT {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        await w.drain()
        await asyncio.wait_for(r.readline(), 5)
        w.close()

    async def stop(self, tid, note=None):
        """Clean stop: Ctrl+Alt+Del (the guest saves and unmounts /work, then powers off); killed after 15 s."""
        t = self.turtles.get(tid)
        if not t or t.ended is not None:
            return {"ok": False, "error": "not running"}
        if note and not t.note:
            t.note = note
        t.state = "stopping"
        try:
            await self.api_put(t.api, "/actions", {"action_type": "SendCtrlAltDel"})
            await asyncio.wait_for(asyncio.shield(t.proc.wait()), STOP_GRACE_S)
        except Exception:
            try:
                t.proc.terminate()
                await asyncio.wait_for(asyncio.shield(t.proc.wait()), 5)
            except asyncio.TimeoutError:
                t.proc.kill()
            except ProcessLookupError:
                pass
        try:  # reply only once the slot is free again, so an immediate launch can use it
            await asyncio.wait_for(t.done.wait(), 10)
        except asyncio.TimeoutError:
            pass
        return {"ok": True}

    async def idle_loop(self):
        while True:
            await asyncio.sleep(60)
            now = time.time()
            for t in list(self.turtles.values()):
                if t.ended is not None or t.state not in ("running", "starting"):
                    continue
                if t.mode in ("job", "probe"):   # no terminal; a probe stops itself after 3 minutes
                    if now - t.started / 1000 >= JOB_MAX_S:
                        log(f"{t.id}: job ran for {JOB_MAX_S // 3600} hours; stopping")
                        asyncio.create_task(self.stop(t.id, f"stopped after {JOB_MAX_S // 3600} hours (job time limit)"))
                elif now - t.last_activity >= IDLE_STOP_S:
                    log(f"{t.id}: no terminal activity for {IDLE_STOP_S // 60} minutes; stopping")
                    asyncio.create_task(self.stop(t.id, f"stopped after {IDLE_STOP_S // 60} minutes without terminal activity"))
            self.cap_sample()

    async def selftest(self):
        """Boot a job turtle with a fixed one-line task. Checks: the model answers through the subscription; the
        guest reaches the internet; it cannot reach this host or the local network; shared files work."""
        checks = []
        lan = None
        gw = await asyncio.to_thread(default_gateway)
        if gw:
            for port in (53, 80, 443):
                if await asyncio.to_thread(tcp_open, gw, port):
                    lan = f"{gw}:{port}"
                    break
        targets = ["1.1.1.1:443", "HOST"] + ([lan] if lan else [])
        r = await self.launch({"turtle": "pi-base", "mode": "job", "mem_mb": 512,
                               "task": "Reply with the single word OK and nothing else."}, netcheck=targets)
        if not r.get("ok"):
            return {"ok": False, "error": r.get("error"), "checks": checks}
        t = self.turtles[r["id"]]
        try:
            await asyncio.wait_for(asyncio.shield(t.proc.wait()), 180)
        except asyncio.TimeoutError:
            await self.stop(t.id)
        for _ in range(100):  # watch() collects results after the VM exits
            if t.ended is not None and t.lockfd is None:
                break
            await asyncio.sleep(0.1)
        res = self.result(t.id)
        text = res.get("console", "")
        conn = dict(re.findall(r"BT: connect (\S+) = (\S+)", text))
        host_target = next((k for k in conn if k.startswith("10.200.")), None)
        checks.append({"name": "Turtle boots and the model answers", "pass": res.get("exit_code") == 0 and bool((res.get("answer") or "").strip()),
                       "detail": (res.get("answer") or "").strip()[:200] or "no answer"})
        checks.append({"name": "Turtle publishes its results", "pass": bool(res.get("tar_b64")),
                       "detail": "result.tar received" if res.get("tar_b64") else (res.get("note") or "nothing published")})
        checks.append({"name": "Turtle reaches the internet", "pass": conn.get("1.1.1.1:443") == "OPEN",
                       "detail": f"1.1.1.1:443 {conn.get('1.1.1.1:443', 'not tested')}"})
        checks.append({"name": "Turtle cannot reach this computer", "pass": bool(host_target) and conn.get(host_target) != "OPEN",
                       "detail": f"{host_target or 'host'} {conn.get(host_target, 'not tested') if host_target else 'not tested'}"})
        if lan:
            checks.append({"name": "Turtle cannot reach the local network", "pass": conn.get(lan) not in (None, "OPEN"),
                           "detail": f"{lan} (open from this computer) {conn.get(lan, 'not tested')} from the turtle"})
        else:
            checks.append({"name": "Turtle cannot reach the local network", "pass": None,
                           "detail": "not verifiable: no open port found on the default gateway"})
        return {"ok": all(c["pass"] is not False for c in checks), "checks": checks}

    # ---------------- control API (from central command) ----------------
    async def artifact_control(self, op, req):
        group = req.get("group")
        if not isinstance(group, str) or not ID_RE.match(group):
            return {"ok": False, "error": "bad group"}
        if op == "artifact_list":
            return {"ok": True, "group": group, "artifacts": artifact_list(group)}
        name, version = req.get("name"), req.get("version") or 0
        if op == "artifact_delete" and name is None:
            shutil.rmtree(group_dir(group), ignore_errors=True)
            return {"ok": True}
        if not isinstance(name, str) or not FILE_RE.match(name) or not isinstance(version, int) or version < 0:
            return {"ok": False, "error": "bad name or version"}
        path, meta = artifact_path(group, name, version)
        if not path:
            return {"ok": False, "error": "no such artifact"}
        if op == "artifact_fetch":
            if meta["size"] > LIMITS["artifact_fetch_ctl_max"]:
                return {"ok": False, "error": "too large to fetch through central command (over 20 MB)"}
            with open(path, "rb") as fh:
                return {"ok": True, **meta, "b64": base64.b64encode(fh.read()).decode()}
        if op == "artifact_copy":
            to = req.get("to_group")
            if not isinstance(to, str) or not ID_RE.match(to) or to.startswith("job-"):
                return {"ok": False, "error": "bad to_group"}
            if disk_used(group_dir(to)) + meta["size"] > self.limits["artifact_group_mb"] * MB or \
                    disk_used(ARTIFACTS) + meta["size"] > self.limits["artifact_total_mb"] * MB:
                return {"ok": False, "error": "shared file quota is full"}
            os.makedirs(group_dir(to), mode=0o700, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=group_dir(to), prefix=".copy-")
            os.close(fd)
            shutil.copyfile(path, tmp)
            new = await asyncio.to_thread(artifact_store, to, name, tmp, f"copy of {group}/{name} v{meta['version']}")
            log(f"copied {group}/{name} v{meta['version']} to {to}")
            return {"ok": True, **new}
        if op == "artifact_delete":
            os.unlink(path)
            os.unlink(path[:-4] + ".json")
            try:
                os.rmdir(os.path.dirname(path))
            except OSError:
                pass
            return {"ok": True}
        return {"ok": False, "error": "unknown op"}

    def github_manifest(self, app="turtle"):
        """A manifest for creating one of Box Turtle's GitHub Apps from the dashboard (the turtle app, or the merger app
        that alone may update a locked main: ADR 0024), with a single-use state (1 hour) that remembers which."""
        if app not in ("turtle", "merger", "backup"):
            return {"ok": False, "error": "app must be turtle, merger or backup"}
        now = time.time()
        self.gh_states = {k: v for k, v in self.gh_states.items() if v[0] > now}
        if len(self.gh_states) >= 10:
            return {"ok": False, "error": "too many GitHub setups started; wait an hour or finish one"}
        state = secrets.token_urlsafe(24)
        self.gh_states[state] = (now + 3600, app)
        base = f"http://{RELAY[0]}:{RELAY[1]}/connections/github"
        m = btgithub.manifest(f"{base}/callback", f"{base}/installed", secrets.token_hex(3), app)
        return {"ok": True, "post_url": f"https://github.com/settings/apps/new?state={state}", "manifest": json.dumps(m)}

    async def github_convert(self, req):
        """GitHub sent the browser back with a one-time code. Only a state this host issued is accepted (once)."""
        state, code = req.get("state"), req.get("code")
        expires, app = self.gh_states.pop(state, (0, None)) if isinstance(state, str) else (0, None)
        if expires < time.time():
            return {"ok": False, "error": "this GitHub setup link has expired or was already used; start again"}
        try:
            r = await asyncio.to_thread(btgithub.convert, code, app)
        except btgithub.GitHubError as e:
            return {"ok": False, "error": f"GitHub: {e}"}
        log(f"GitHub {APP_LABEL[app]} {r['app']} created and its key stored on this host")
        return {"ok": True, "kind": app, **r}

    async def backup(self, op, req):
        """Opt-in backups to the owner's private repository (ADR 0025), on GitHub or (#159) a private GitLab project:
        provider says which, GitHub by default. The destination is checked by bt-github or bt-gitlab before every use; a
        push is scanned for secrets here first, whichever the provider, and refused whole on a match."""
        prov = req.get("provider") or "github"
        if prov not in ("github", "gitlab"):
            return {"ok": False, "error": "provider: github or gitlab"}
        mod = btgitlab if prov == "gitlab" else btgithub
        try:
            if op == "backup_status":
                return {"ok": True, "provider": prov, **(await asyncio.to_thread(mod.backup_status))}
            if op == "backup_versions":
                return {"ok": True, **(await asyncio.to_thread(mod.backup_versions))}
            if op == "backup_fetch":
                r = await asyncio.to_thread(mod.backup_fetch, req.get("commit"))
                return {"ok": True, **r, "files": {k: base64.b64encode(v).decode() for k, v in r["files"].items()}}
            now = time.time()
            if now - getattr(self, "backup_last", 0) < 30:
                return {"ok": False, "wait": True, "error": "a backup was just made; try again in half a minute"}
            files, message = req.get("files"), req.get("message")
            if not isinstance(files, dict) or not isinstance(message, str) or not all(isinstance(v, str) for v in files.values()):
                return {"ok": False, "error": "malformed backup"}
            try:
                files = {k: base64.b64decode(v, validate=True) for k, v in files.items()}
            except ValueError:
                return {"ok": False, "error": "malformed backup"}
            found = secret_scan(files)
            if found:
                log(f"backup refused: {len(found)} possible secret(s), first in {found[0][0]}")
                return {"ok": False, "secrets": [{"file": f, "kind": k} for f, k in found[:20]],
                        "error": f"possible secret in the backup ({found[0][1]} in {found[0][0]}); nothing was uploaded"}
            self.backup_last = now
            r = await asyncio.to_thread(mod.backup_push, files, CONTROL_CHARS.sub(" ", message))
            log(f"backup to {r['repo']}: " + (f"commit {r['commit'][:12]}" if r["changed"] and r.get("commit") else "no changes"))
            return {"ok": True, **r}
        except (btgithub.GitHubError, btgitlab.GitLabError) as e:
            log(f"{op} refused: {e}")
            return {"ok": False, "error": str(e)}

    async def github_lock(self, req):
        """Lock a repository's main branch so that only the merger app (your approvals) and repository admins can
        update it. At most one every 5 seconds; logged."""
        repo = req.get("repo")
        now = time.time()
        if now - getattr(self, "lock_last", 0) < 5:
            return {"ok": False, "error": "one at a time; try again in a few seconds"}
        self.lock_last = now
        try:
            r = await asyncio.to_thread(btgithub.lock_main, repo)
        except btgithub.GitHubError as e:
            log(f"lock of main in {str(repo)[:140]} refused: {e}")
            return {"ok": False, "error": str(e)}
        log(f"locked {r['branch']} in {r['repo']}: only approved merges update it")
        return {"ok": True, **r}

    async def github_merge(self, req):
        """Merge the pull request the owner approved. Exact tested commit only (GitHub checks it at merge time), only
        an open PR into the default branch, at most one merge per 10 seconds; every merge is logged."""
        repo, number, sha = req.get("repo"), req.get("number"), req.get("commit")
        if not isinstance(number, int) or isinstance(number, bool) or not 0 < number < 10**9:
            return {"ok": False, "error": "bad pull request number"}
        if not isinstance(sha, str) or not SHA_RE.match(sha):
            return {"ok": False, "error": "give the full 40-character commit SHA"}
        now = time.time()
        if now - getattr(self, "merge_last", 0) < 10:
            return {"ok": False, "error": "one merge at a time; try again in a few seconds"}
        self.merge_last = now
        try:
            r = await asyncio.to_thread(btgithub.merge, repo, number, sha)
        except btgithub.GitHubError as e:
            log(f"merge of {repo}#{number} refused: {e}")
            return {"ok": False, "error": str(e)}
        log(f"merged {repo}#{number} at {sha[:12]} ({r['method']}) after the owner's approval")
        return {"ok": True, **r}

    async def gitlab_merge(self, req):
        """Merge the GitLab merge request the owner approved (#157): the exact tested commit, only into the default
        branch, only when main reads back as locked right now; shares github_merge's one-per-10-seconds pace."""
        repo, number, sha = req.get("repo"), req.get("number"), req.get("commit")
        if repo_provider(repo) != "gitlab":
            return {"ok": False, "error": "not a GitLab project"}
        if not isinstance(number, int) or isinstance(number, bool) or not 0 < number < 10**9:
            return {"ok": False, "error": "bad merge request number"}
        if not isinstance(sha, str) or not SHA_RE.match(sha):
            return {"ok": False, "error": "give the full 40-character commit SHA"}
        now = time.time()
        if now - getattr(self, "merge_last", 0) < 10:
            return {"ok": False, "error": "one merge at a time; try again in a few seconds"}
        self.merge_last = now
        try:
            r = await asyncio.to_thread(btgitlab.merge, repo, number, sha)
        except btgitlab.GitLabError as e:
            log(f"merge of {repo}!{number} refused: {e}")
            return {"ok": False, "error": str(e), "kind": e.kind}
        log(f"merged {repo}!{number} at {sha[:12]} ({r['method']}) after the owner's approval")
        return {"ok": True, **r}

    async def gitlab_lock(self, req):
        """Lock main on GitLab: only when the owner pressed Lock main. At most one every 5 seconds; logged."""
        repo = req.get("repo")
        if repo_provider(repo) != "gitlab":
            return {"ok": False, "error": "not a GitLab project"}
        now = time.time()
        if now - getattr(self, "lock_last", 0) < 5:
            return {"ok": False, "error": "one at a time; try again in a few seconds"}
        self.lock_last = now
        try:
            r = await asyncio.to_thread(btgitlab.lock_main, repo)
        except btgitlab.GitLabError as e:
            log(f"lock of main in {str(repo)[:140]} refused: {e}")
            return {"ok": False, "error": str(e)}
        log(f"locked {r['branch']} in {r['repo']}: only approved merges update it")
        return {"ok": True, **r}

    async def gitlab_review(self, op, req):
        """The approval gate's read-only GitLab requests and the tidy-up after a merge (#157). Merger token only."""
        repo = req.get("repo")
        try:
            if op == "gitlab_protection":
                repos = req.get("repos")
                if not isinstance(repos, list) or not 0 < len(repos) <= 20 or not all(repo_provider(x) == "gitlab" for x in repos):
                    return {"ok": False, "error": "repos: 1 to 20 gitlab: projects"}
                return {"ok": True, "repos": await asyncio.to_thread(btgitlab.protection, repos)}
            if repo_provider(repo) != "gitlab":
                return {"ok": False, "error": "not a GitLab project"}
            if op == "gitlab_mr":
                branch = req.get("branch")
                if not isinstance(branch, str) or not BRANCH_RE.match(branch):
                    return {"ok": False, "error": "bad branch"}
                return {"ok": True, "pr": await asyncio.to_thread(btgitlab.merge_request, repo, branch)}
            if op == "gitlab_branches_cleanup":
                brs = req.get("branches")
                if not isinstance(brs, list) or not all(isinstance(x, str) and BRANCH_RE.match(x) for x in brs):
                    return {"ok": False, "error": "bad branch names"}
                return {"ok": True, **(await asyncio.to_thread(btgitlab.branches_cleanup, repo, req.get("merged"), brs))}
        except btgitlab.GitLabError as e:
            return {"ok": False, "error": str(e), "kind": e.kind}
        return {"ok": False, "error": "unknown GitLab request"}

    async def gitlab_triggers(self, op, req):
        """Triggers on GitLab projects (#158): the same requests and answers as the github_ ones, with the project's
        turtle token. Read only, except gitlab_issue_update (notes on the issue that started a run)."""
        repo = req.get("repo")
        if repo_provider(repo) != "gitlab" or not GITLAB_ID_RE.match(repo):
            return {"ok": False, "error": "not a GitLab project"}
        fn = {"gitlab_poll": lambda: btgitlab.poll(repo, req.get("what"), req.get("etag"), req.get("since_id"),
                                                   req.get("since_time"), req.get("labels")),
              "gitlab_issue": lambda: btgitlab.issue(repo, req.get("number"), req.get("blockers") is True),
              "gitlab_label": lambda: btgitlab.label_exists(repo, req.get("label")),
              "gitlab_project_check": lambda: btgitlab.project_check(repo, req.get("milestone"), req.get("label")),
              "gitlab_milestone_find": lambda: btgitlab.milestone_find(repo, req.get("title")),
              "gitlab_project_read": lambda: btgitlab.project_read(repo, req.get("milestone"), req.get("label"),
                                                                   req.get("etags"), req.get("full") is True),
              "gitlab_issue_update": lambda: btgitlab.issue_update(repo, req.get("number"), req.get("comment"),
                                                                   req.get("close", False), req.get("remove_label"),
                                                                   req.get("close_tasks"))}[op]
        try:
            return {"ok": True, **(await asyncio.to_thread(fn))}
        except btgitlab.GitLabError as e:
            return {"ok": True, "status": "error", "error": str(e)}

    async def notify(self, req):
        """A desktop notification for the owner (central command asks when no dashboard tab is open).
        Plain text only, bounded, at most one every 5 seconds and 30 an hour."""
        title, body = req.get("title"), req.get("body") or ""
        if not isinstance(title, str) or not isinstance(body, str):
            return {"ok": False, "error": "title and body must be text"}
        title, body = CONTROL_CHARS.sub(" ", title)[:80].strip(), CONTROL_CHARS.sub(" ", body)[:300].strip()
        if not title:
            return {"ok": False, "error": "empty title"}
        now = time.time()
        self.notify_times = [x for x in self.notify_times if now - x < 3600]
        if len(self.notify_times) >= 30 or (self.notify_times and now - self.notify_times[-1] < 5):
            return {"ok": False, "error": "too many notifications; try again shortly"}
        self.notify_times.append(now)
        try:
            await asyncio.to_thread(desktop_notify, title, body, req.get("sound") is True)
        except Exception as e:
            return {"ok": False, "error": f"couldn't show a notification: {e}"}
        log(f"desktop notification: {title}")
        return {"ok": True}

    async def probe_model(self, req):
        """Check model (ADR 0033): a short-lived turtle runs Pi once against this model, through the same proxy and
        models.json as a real turtle, with only the read tool. Uses a slot for up to about 3 minutes."""
        settings = req.get("settings")
        if not isinstance(settings, dict) or not isinstance(settings.get("connection"), str) or settings.get("connection") == btinf.BUILTIN:
            return {"ok": False, "error": "Check model needs a model server's model"}
        settings = {k: settings.get(k) for k in ("connection", "model", "model_meta")}
        c = btinf.get(settings["connection"])
        t0 = time.time()
        r = await self.launch({"turtle": "pi-base", "mode": "probe", "mem_mb": 512, "settings": settings})
        if not r.get("ok"):
            if r.get("reason") == "no_slot":
                return {"ok": False, "reason": "no_slot", "error": "all turtle slots are in use; check again when one is free"}
            return {"ok": False, "reason": r.get("reason"), "error": r.get("error")}
        t = self.turtles[r["id"]]
        try:
            await asyncio.wait_for(asyncio.shield(t.proc.wait()), 240)
        except asyncio.TimeoutError:
            await self.stop(t.id, "Check model took too long")
        for _ in range(100):
            if t.ended is not None and t.lockfd is None:
                break
            await asyncio.sleep(0.1)
        token, model = t.probe_token, t.model
        res = self.result(t.id)
        line = next((l for l in reversed((res.get("console") or "").splitlines()) if l.startswith("BT-PROBE: ")), None)
        try:
            summary = json.loads(line[len("BT-PROBE: "):]) if line else None
        except ValueError:
            summary = None
        verdict = btinf.probe_verdict(summary, token, c["name"] if c else "the server", model)
        verdict["seconds"] = round(time.time() - t0)
        log(f"check model {model} on {c['name'] if c else settings['connection']}: "
            f"{'works' if verdict['ok'] else 'failed at ' + str(verdict['failed'])} ({verdict['seconds']} s)")
        return {"ok": True, "result": verdict}

    async def connections(self, op, req):
        """OpenAI-compatible model connections. Central command never gets a key back, only key_set."""
        try:
            if op == "conn_list":
                conns = btinf.list_public()
                for c in conns:
                    c["streams_active"], c["streams_waiting"] = self.streams.busy(c["id"])
                    c["turtles"] = sum(1 for t in self.turtles.values() if t.ended is None and t.model_conn == c["id"])
                return {"ok": True, "connections": conns}
            if op == "conn_put":
                body = {k: req.get(k) for k in ("id", "name", "base_url", "max_streams")}
                if "key" in req:
                    body["key"] = req["key"]
                if body["id"] is not None and not (isinstance(body["id"], str) and btinf.CONN_ID_RE.match(body["id"])):
                    return {"ok": False, "error": "bad connection id"}
                c = await asyncio.to_thread(btinf.put, body)
                log(f"model connection {c['name']} ({c['id']}) saved: {c['base_url']}, key {'set' if c['key_set'] else 'none'}")
                return {"ok": True, "connection": c}
            cid = req.get("id")
            if not isinstance(cid, str) or not btinf.CONN_ID_RE.match(cid):
                return {"ok": False, "error": "bad connection id"}
            if op == "conn_delete":
                removed = await asyncio.to_thread(btinf.delete, cid)
                if removed:
                    log(f"model connection {cid} removed")
                return {"ok": True, "removed": removed}
            models = await asyncio.to_thread(btinf.discover, cid)
            return {"ok": True, "models": models}
        except btinf.InferenceError as e:
            return {"ok": False, "kind": e.kind, "error": str(e)}

    # ---------------- capabilities (ADR 0034 §6) ----------------
    async def handle_cap(self, t, reader, writer):
        """A turtle's call to an action of a connected service. One JSON line each way:
        {"call": 12 hex, "action": "<ext>.<name>", "args": {...}} -> {"ok": true, "result": {...}} or
        {"ok": false, "error": <code>, "message": text}. Checked in this order, refusing at the first failure: the
        turtle hasn't ended; the action is in its live grant table; the extension is still installed and enabled;
        args match the action's input exactly. Then relayed to the extension's worker with the grant and turtle,
        never credentials, and its answer is checked against the declared output before it is passed on.
        Logged: action, turtle, run, outcome, size and time; never arguments or answers."""
        t0, action, outcome, size = time.monotonic(), None, "malformed", 0

        def refuse(code, msg):
            nonlocal outcome
            outcome = code
            return {"ok": False, "error": code, "message": msg}
        try:
            if t.ended is not None:
                return
            try:
                req = json.loads(await asyncio.wait_for(reader.readline(), 30))
            except Exception:
                req = None
            if not isinstance(req, dict) or set(req) - {"call", "action", "args"} or not isinstance(req.get("call"), str) \
                    or not CALL_RE.match(req["call"]) or not isinstance(req.get("action"), str):
                resp = refuse("invalid_args", 'A request is one JSON line: {"call": 12 hex digits, "action": "<extension>.<name>", "args": {...}}.')
            elif req["action"] not in t.grants:
                action = req["action"] if ACTION_RE.match(req["action"]) else None
                resp = refuse("not_granted", f"This turtle has no access to {action or 'that action'}." if t.grants else
                              "This turtle has no access to any service's actions now.")
            else:
                action = req["action"]
                g = t.grants[action]
                eid = g["extension"]
                ld = t.cap_ext[eid]
                spec = next(a for a in ld["manifest"]["actions"] if a["id"] == action)
                title = ld["manifest"]["title"]
                if not btext.enabled(eid):
                    resp = refuse("disabled", f"{title} is turned off in Box Turtle.")
                else:
                    try:
                        btext.validate(req.get("args", {}), spec["input"], ld["refs"], "args")
                        bad = None
                    except ValueError as e:
                        bad = str(e)
                    if bad:
                        resp = refuse("invalid_args", bad)
                    else:
                        resp, size = await self.cap_relay(t, eid, title, spec, ld, req, g)
                        outcome = "ok" if resp["ok"] else resp["error"]
            writer.write(json.dumps(resp).encode() + b"\n")
            await writer.drain()
        except Exception as e:
            outcome = "error"
            log(f"capability channel error ({t.id}): {type(e).__name__}")
        finally:
            writer.close()
            if outcome != "malformed" or action:
                ms = int((time.monotonic() - t0) * 1000)
                run = f", run {t.cap_run['id']} step {t.cap_run['step']}" if t.cap_run else ""
                log(f"{t.id}: {action or 'an action it was not granted'} -> {outcome} ({size} bytes, {ms} ms{run})")
                g = t.grants.get(action) if action else None
                self.cap_events = self.cap_events[-499:] + [{
                    "vm": t.id, "instance": t.instance, "action": action, "extension": g["extension"] if g else None,
                    "outcome": outcome, "bytes": size, "ms": ms, "run": t.cap_run, "time": int(time.time() * 1000)}]

    async def cap_relay(self, t, eid, title, spec, ld, req, g):
        """Send one granted call to the extension's worker and check its answer. Returns (answer, answer bytes)."""
        msg = {"call": req["call"], "action": spec["id"], "args": req.get("args", {}),
               "grant": {"permission": g["permission"], "params": g["params"]},
               "turtle": {"id": t.id, "name": t.profile_name}, "run": t.cap_run}
        try:
            r, w = await asyncio.open_unix_connection(btext.socket_path(eid), limit=CAP_LINE_MAX)
        except (FileNotFoundError, ConnectionRefusedError):
            return {"ok": False, "error": "unavailable", "message": f"{title} isn't running on the host right now."}, 0
        try:
            w.write(json.dumps(msg).encode() + b"\n")
            await w.drain()
            line = await asyncio.wait_for(r.readline(), CAP_CALL_WAIT)   # a hung worker can't hold the call (#182)
        except asyncio.TimeoutError:
            return {"ok": False, "error": "failed", "message": f"{title} didn't answer within {CAP_CALL_WAIT} seconds."}, 0
        except (OSError, ValueError, asyncio.LimitOverrunError):
            line = b""
        finally:
            w.close()
        fail = {"ok": False, "error": "failed", "message": f"{title} gave an answer Box Turtle couldn't accept."}
        try:
            ans = json.loads(line)
        except ValueError:
            return fail, len(line)
        if not isinstance(ans, dict) or not isinstance(ans.get("ok"), bool):
            return fail, len(line)
        if ans["ok"]:
            if set(ans) - {"ok", "result"}:
                return fail, len(line)
            try:
                btext.validate(ans.get("result"), spec["output"], ld["refs"], "result")
            except ValueError:
                return fail, len(line)
            return {"ok": True, "result": ans["result"]}, len(line)
        code, text = ans.get("error"), ans.get("message")
        if code not in CAP_ERRORS or code == "approval_denied":
            code = "failed"
        if not isinstance(text, str) or not 0 < len(text) <= 2000 or btext.CONTROL_RE.search(text):
            text = f"{title} couldn't do that."
        return {"ok": False, "error": code, "message": text}, len(line)

    def cap_grants(self, req):
        """Narrow or clear a running turtle's grants at once: revocation. Anything wider is refused and nothing changes;
        to add access, the turtle is relaunched. After a full revocation port 1032 stays open, answering not_granted."""
        t = self.turtles.get(req.get("id") if isinstance(req.get("id"), str) else "")
        if not t or t.ended is not None:
            return {"ok": False, "error": "no running turtle with that id"}
        if not isinstance(req.get("grants"), list):
            return {"ok": False, "error": 'grants: a list of {"extension", "permission", "params"} ([] clears them)'}
        try:
            new, _, _ = grant_table(req["grants"], t.cap_ext)
        except ValueError as e:
            return {"ok": False, "error": f"grants: {e}"}
        wider = sorted(a for a, g in new.items() if a not in t.grants or t.grants[a]["permission"] != g["permission"]
                       or not params_narrower(t.grants[a]["params"], g["params"]))
        if wider:
            return {"ok": False, "error": f"cap_grants only narrows; widening needs a relaunch ({', '.join(wider[:10])})"}
        removed = sorted(set(t.grants) - set(new))
        changed = sorted(a for a in new if new[a]["params"] != t.grants[a]["params"])
        t.grants = new
        if removed or changed:
            log(f"{t.id}: grants narrowed{': removed ' + ', '.join(removed) if removed else ''}"
                f"{'; narrower params for ' + ', '.join(changed) if changed else ''}")
        return {"ok": True, "capabilities": sorted(new)}

    async def ext_recheck(self, eid, ty, version, ref):
        """Ask the worker whether a trigger's event still counts: {"recheck": {...}} -> {"ok": true, "result":
        {"current": bool}}. Logged: type and outcome only."""
        msg = {"call": os.urandom(6).hex(), "recheck": {"type": ty, "version": version, "ref": ref}}
        try:
            r, w = await asyncio.open_unix_connection(btext.socket_path(eid), limit=CAP_LINE_MAX)
        except (FileNotFoundError, ConnectionRefusedError):
            return {"ok": False, "error": "its worker isn't running", "status": "unavailable"}
        try:
            w.write(json.dumps(msg).encode() + b"\n")
            await w.drain()
            line = await asyncio.wait_for(r.readline(), 60)
        except (OSError, ValueError, asyncio.LimitOverrunError, asyncio.TimeoutError):
            line = b""
        finally:
            w.close()
        try:
            ans = json.loads(line)
            current = ans["result"]["current"] if ans.get("ok") is True else None
        except (ValueError, KeyError, TypeError, AttributeError):
            current = None
        if not isinstance(current, bool):
            log(f"extension {eid}: recheck {ty} -> failed")
            return {"ok": False, "error": "its worker gave no usable answer", "status": "error"}
        log(f"extension {eid}: recheck {ty} -> {'current' if current else 'not current'}")
        return {"ok": True, "current": current}

    async def ext_control(self, op, req):
        """Installed extensions for central command: list, enable or disable, remove. Installing is a host command."""
        try:
            if op == "ext_list":
                exts = await asyncio.to_thread(btext.list_public)
                for e in exts:
                    e["turtles"] = [{"vm": t.id, "instance": t.instance} for t in self.turtles.values() if t.ended is None
                                    and (any(g["extension"] == e["id"] for g in t.grants.values()) or e["id"] in (t.cap_ext or {}))]
                return {"ok": True, "extensions": exts}
            eid = req.get("id")
            if not isinstance(eid, str) or not btext.ID_RE.match(eid):
                return {"ok": False, "error": "bad extension id"}
            if op == "ext_set":
                if not isinstance(req.get("enabled"), bool):
                    return {"ok": False, "error": "enabled: true or false"}
                r = await asyncio.to_thread(btext.set_enabled, eid, req["enabled"])
                log(f"extension {eid} {'enabled' if r['enabled'] else 'disabled'}{': ' + r['worker'] if r['worker'] else ''}")
                return {"ok": True, **r}
            if op == "ext_remove":
                if req.get("forget") not in (None, True, False):
                    return {"ok": False, "error": "forget: true or false"}
                r = await asyncio.to_thread(btext.remove, eid, bool(req.get("forget")))
                log(f"extension {eid} removed" + (" with its data and credentials" if r.get("forgot") else " (its data and credentials folders are kept)"))
                return {"ok": True, **r}
            if op == "ext_events":   # trigger events from a service's outbox (ADR 0034 §7): read, then acknowledge
                after, ack = req.get("after"), req.get("ack")
                if not (after is None or (type(after) is int and after >= 0)) or not (ack is None or (type(ack) is int and ack >= 0)):
                    return {"ok": False, "error": "after and ack: whole numbers, 0 or more"}
                if not btext.enabled(eid):
                    return {"ok": False, "error": "disabled", "status": "disabled"}
                try:
                    r = await asyncio.to_thread(btext.read_events, eid, after, ack)
                except btext.ExtError:
                    raise
                except Exception as e:   # the worker's outbox can't be read: retried, and only the kind of failure is logged
                    log(f"extension {eid}: couldn't read its outbox ({type(e).__name__})")
                    return {"ok": False, "error": "its event outbox can't be read", "status": "error"}
                if r["rejected"]:
                    log(f"extension {eid}: skipped {sum(r['rejected'].values())} event(s) that don't match its manifest "
                        f"({', '.join(sorted(r['rejected']))})")
                return {"ok": True, **r}
            if op == "ext_recheck":   # before a queued run starts: is the event still current? (the worker decides)
                ty, ref = req.get("type"), req.get("ref")
                ld = btext.load(eid)
                trig = ld and next((t for t in ld["manifest"].get("triggers") or [] if t["type"] == ty
                                    and t["version"] == req.get("version")), None)
                if not trig or not isinstance(ref, str) or not 0 < len(ref) <= btext.REF_MAX:
                    return {"ok": False, "error": "no such trigger type, or a bad ref"}
                if not btext.enabled(eid):
                    return {"ok": False, "error": "disabled", "status": "disabled"}
                return await self.ext_recheck(eid, ty, req["version"], ref)
            return {"ok": False, "error": f"unknown op {op}"}
        except btext.ExtError as e:
            return {"ok": False, "error": str(e)}


    async def handle_control(self, reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), 30)
            try:
                req = json.loads(line)
                op = req.get("op") if isinstance(req, dict) else None
            except Exception:
                op, req = None, {}
            if op == "attach":
                return await self.attach(req, reader, writer)
            if isinstance(op, str) and op.startswith("github_") and gitlab_named(req):
                resp = {"ok": False, "error": GITLAB_OFF}   # ADR 0045: GitLab projects go through bt-gitlab
            elif op == "list":
                resp = {"ok": True, "turtles": turtle_names(),
                        "vms": [t.summary() for t in self.turtles.values() if t.ended is None],
                        "slots": {"total": len(tap_slots()), "free": self.free_slots()},
                        "api": API_VERSION, "host": host_memory(), "capacity": self.capacity_report(),
                        "models": turtle_models(), "tools": list(PI_TOOLS),
                        "limit_bounds": limit_bounds(host_memory()["mem_total_mb"]),
                        "limits": self.limits}
            elif op == "launch":
                resp = await self.launch({k: req.get(k) for k in ("turtle", "mode", "task", "files", "mem_mb", "rows", "cols", "profile", "instance", "assignment")} | {"mode": req.get("mode") if req.get("mode") in ("job", "interactive") else None})
            elif op == "task_events":
                resp, self.task_events = {"ok": True, "events": self.task_events}, []
            elif op == "cap_events":
                resp, self.cap_events = {"ok": True, "events": self.cap_events}, []
            elif op == "message_events":
                resp, self.msg_events = {"ok": True, "events": self.msg_events}, []
            elif op == "inbox_put":
                resp = self.inbox_put(req)
            elif op == "login_start":
                resp = await self.launch({"turtle": "pi-base", "mode": "login", "mem_mb": 512, "rows": req.get("rows"), "cols": req.get("cols")})
            elif op == "stop" and isinstance(req.get("id"), str):
                resp = await self.stop(req["id"])
            elif op == "result" and isinstance(req.get("id"), str):
                resp = self.result(req["id"])
            elif op == "instance_create":
                resp = await self.instance_create(req)
            elif op == "instance_delete":
                resp = await self.instance_delete(req)
            elif op == "instance_list":
                resp = self.instance_list()
            elif op in ("artifact_list", "artifact_fetch", "artifact_copy", "artifact_delete"):
                resp = await self.artifact_control(op, req)
            elif op == "set_limits":
                resp = self.set_limits(req.get("limits") if isinstance(req.get("limits"), dict) else {})
            elif op == "notify":
                resp = await self.notify(req)
            elif op == "diagnostics":
                resp = {"ok": True, "log": list(LOG_RING), "versions": await asyncio.to_thread(versions)}
            elif op == "versions":
                resp = {"ok": True, "versions": await asyncio.to_thread(versions)}
            elif op == "reset_limits":
                try:
                    os.unlink(LIMITS_FILE)
                except FileNotFoundError:
                    pass
                self.limits = clamp_limits({}, host_memory()["mem_total_mb"])
                log("limits reset to automatic")
                resp = {"ok": True, "limits": self.limits}
            elif op == "selftest":
                resp = await self.selftest()
            elif op == "github_protection":
                try:
                    resp = {"ok": True, "repos": await asyncio.to_thread(btgithub.protection, req.get("repos"))}
                except btgithub.GitHubError as e:
                    resp = {"ok": False, "error": str(e)}
            elif op == "github_pr":   # the approval gate: the pull request for a handed-off branch (read only)
                repo, branch = req.get("repo"), req.get("branch")
                if not isinstance(branch, str) or not BRANCH_RE.match(branch):
                    resp = {"ok": False, "error": "bad branch"}
                else:
                    try:
                        resp = {"ok": True, "pr": await asyncio.to_thread(btgithub.pull_request, repo, branch)}
                    except btgithub.GitHubError as e:
                        resp = {"ok": False, "error": str(e)}
            elif op == "github_poll":   # workflow triggers (ADR 0030): read-only, the token stays here
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.poll, req.get("repo"), req.get("what"), req.get("etag"),
                                                               req.get("since_id"), req.get("since_time")))}
            elif op == "github_issue":   # the check when an automatic run reaches the front of the line
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.issue, req.get("repo"), req.get("number"), req.get("blockers") is True))}
            elif op == "github_label":   # does a trigger's label exist (#102); read only
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.label_exists, req.get("repo"), req.get("label")))}
            elif op == "github_project_check":   # before a project trigger turns on (ADR 0043); read only
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.project_check, req.get("repo"), req.get("milestone"),
                                                               req.get("label")))}
            elif op == "github_milestone_find":   # a milestone by its title, for the trigger dialog (#175); read only
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.milestone_find, req.get("repo"), req.get("title")))}
            elif op == "github_project_read":   # a project trigger's issues and their blockers (ADR 0043, #129); read only
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.project_read, req.get("repo"), req.get("milestone"),
                                                               req.get("label"), req.get("etags"), req.get("full") is True))}
            elif op == "github_issue_update":   # notes on the issue that started a run (#113): comment, label, close
                resp = {"ok": True, **(await asyncio.to_thread(btgithub.issue_update, req.get("repo"), req.get("number"),
                                                               req.get("comment"), req.get("close", False), req.get("remove_label")))}
            elif op == "github_branches_cleanup":   # after an approved merge (#120): delete the run's merged branches
                brs = req.get("branches")
                if not isinstance(brs, list) or not all(isinstance(x, str) and BRANCH_RE.match(x) for x in brs):
                    resp = {"ok": False, "error": "bad branch names"}
                else:
                    resp = {"ok": True, **(await asyncio.to_thread(btgithub.branches_cleanup, req.get("repo"), req.get("merged"), brs))}
            elif op == "github_merge":   # only after the owner pressed Approve in the dashboard (ADR 0023)
                resp = await self.github_merge(req)
            elif op == "github_manifest":
                resp = self.github_manifest(req.get("app", "turtle"))
            elif op == "github_convert":
                resp = await self.github_convert(req)
            elif op == "github_disconnect":
                app = req.get("app", "turtle")
                if app not in APP_LABEL:
                    resp = {"ok": False, "error": "app must be turtle, merger or backup"}
                else:
                    resp = {"ok": True, **btgithub.disconnect(app)}
                    log(f"GitHub {APP_LABEL[app]} forgotten on this host")
            elif op in ("backup_status", "backup_push", "backup_versions", "backup_fetch"):   # only the owner's backups (ADR 0025)
                resp = await self.backup(op, req)
            elif op in ("backup_gitlab_set", "backup_gitlab_clear"):   # the owner chose (or stopped) a GitLab backup project (#159)
                try:
                    if op == "backup_gitlab_set":
                        repo = req.get("repo")
                        if repo_provider(repo) != "gitlab" or not GITLAB_ID_RE.match(repo):
                            raise btgitlab.GitLabError("give a GitLab project, gitlab:group/project")
                        resp = await asyncio.to_thread(btgitlab.backup_set, repo)
                        log(f"GitLab backup project set: {resp['backup']['repo']}")
                    else:
                        resp = await asyncio.to_thread(btgitlab.backup_clear)
                        log("GitLab backup project cleared")
                except btgitlab.GitLabError as e:
                    resp = {"ok": False, "error": str(e), "kind": e.kind}
            elif op == "github_lock":   # only when the owner pressed Lock main in the dashboard (ADR 0024)
                resp = await self.github_lock(req)
            elif op == "cred_disconnect":
                removed = await asyncio.to_thread(btcred.remove)
                self.cred_problem = None
                log("model sign-in removed from this host" if removed else "model sign-in: nothing to remove")
                resp = {"ok": True, "removed": removed}
            elif op in ("gitlab_status", "gitlab_connect", "gitlab_sync", "gitlab_disconnect", "gitlab_narrow"):   # ADR 0045
                resp = await self.gitlab_control(op, req)
            elif op in ("gitlab_mr", "gitlab_protection", "gitlab_branches_cleanup"):   # the approval gate (#157)
                resp = await self.gitlab_review(op, req)
            elif op in ("gitlab_poll", "gitlab_issue", "gitlab_label", "gitlab_project_check", "gitlab_project_read",
                        "gitlab_issue_update", "gitlab_milestone_find"):   # workflow triggers and project triggers on GitLab (#158)
                resp = await self.gitlab_triggers(op, req)
            elif op == "gitlab_merge":   # only after the owner pressed Approve in the dashboard (#157)
                resp = await self.gitlab_merge(req)
            elif op == "gitlab_lock":   # only when the owner pressed Lock main (#157)
                resp = await self.gitlab_lock(req)
            elif op == "github_status":
                try:
                    resp = {"ok": True, **(await asyncio.to_thread(btgithub.status_info))}
                except btgithub.GitHubError as e:
                    resp = {"ok": False, "error": str(e)}
            elif op == "conn_probe":   # Check model: a short-lived turtle, only this model, only the read tool
                resp = await self.probe_model(req)
            elif op in ("conn_list", "conn_put", "conn_delete", "conn_discover"):   # model connections (ADR 0033)
                resp = await self.connections(op, req)
            elif op == "cap_grants":   # narrow or clear a running turtle's grants at once (revocation, ADR 0034 §6)
                resp = self.cap_grants(req)
            elif op in ("ext_list", "ext_set", "ext_remove", "ext_events", "ext_recheck"):   # installed extensions; installing is a host command
                resp = await self.ext_control(op, req)
            elif op == "cred_status":
                try:
                    resp = {"ok": True, **btcred.status_info(), "needs_attention": self.cred_problem}
                except btcred.CredError as e:
                    resp = {"ok": False, "error": str(e)}
            else:
                resp = {"ok": False, "error": "unknown or malformed request"}
            writer.write(json.dumps(resp).encode() + b"\n")
            await writer.drain()
        except Exception as e:
            log(f"control error: {e!r}")
        finally:
            writer.close()

    async def attach(self, req, reader, writer):
        t = self.turtles.get(req.get("id") if isinstance(req.get("id"), str) else "")
        if not t or t.mode == "job" or t.ended is not None or t.master is None:
            writer.write(b'{"ok": false, "error": "no running interactive turtle with that id"}\n')
            await writer.drain()
            writer.close()
            return
        writer.write(json.dumps({"ok": True, "rows": t.rows, "cols": t.cols}).encode() + b"\n" + bytes(t.ring))
        t.clients.add(writer)
        try:
            while True:
                data = await reader.read(4096)
                if not data or t.master is None:
                    break
                t.last_activity = time.time()
                os.write(t.master, data)
        except (OSError, ConnectionError):
            pass
        finally:
            t.clients.discard(writer)
            writer.close()

    # ---------------- browser relay ----------------
    async def handle_relay(self, creader, cwriter):
        try:
            vreader, vwriter = await asyncio.open_unix_connection(MGMT_VSOCK)
            vwriter.write(b"CONNECT 8080\n")
            ack = await asyncio.wait_for(vreader.readline(), 5)
            if not ack.startswith(b"OK"):
                raise ConnectionError("central command not ready")
        except Exception:
            cwriter.write(b"HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n"
                          b"Box Turtle central command is starting. Reload in a few seconds.\n")
            await cwriter.drain()
            cwriter.close()
            return

        async def pipe(r, w):
            try:
                while data := await r.read(65536):
                    w.write(data)
                    await w.drain()
            except (ConnectionError, OSError):
                pass
            finally:
                w.close()
        await asyncio.gather(pipe(creader, vwriter), pipe(vreader, cwriter))

    # ---------------- central command VM ----------------
    def mgmt_prepare(self):
        os.makedirs(MGMT, mode=0o700, exist_ok=True)
        tok_path = os.path.join(MGMT, "app-token")
        if not os.path.exists(tok_path):
            with open(os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as fh:
                fh.write(secrets.token_urlsafe(32))
        token = open(tok_path).read().strip()
        write_private(os.path.join(MGMT, "app-url"), f"http://{RELAY[0]}:{RELAY[1]}/login?token={token}\n")
        if not os.path.exists(MGMT_DATA):
            empty = tempfile.mkdtemp(dir=RT)
            make_disk(MGMT_DATA, "bt-mgmt-data", empty, "1G")
            os.rmdir(empty)
            log(f"created central command data disk {MGMT_DATA}")
        cfg = {
            "boot-source": {"kernel_image_path": KERNEL, "boot_args":
                f"console=ttyS0 reboot=k panic=1 pci=off quiet init=/mgmt-init.sh bt_app_token={token}"},
            "drives": [
                {"drive_id": "rootfs", "path_on_host": MGMT_ROOTFS, "is_root_device": True, "is_read_only": True},
                {"drive_id": "data", "path_on_host": MGMT_DATA, "is_root_device": False, "is_read_only": False},
            ],
            "vsock": {"guest_cid": 3, "uds_path": MGMT_VSOCK},
            "machine-config": {"vcpu_count": MGMT_VCPUS, "mem_size_mib": MGMT_MEM_MB},
        }  # no "network-interfaces": central command has no network device
        path = os.path.join(RT, "mgmt.json")
        write_private(path, json.dumps(cfg))
        return path

    async def mgmt_loop(self):
        backoff = 2
        while not self.stopping:
            cfg = self.mgmt_prepare()
            for p in (MGMT_VSOCK, MGMT_API):
                if os.path.exists(p):
                    os.unlink(p)
            consolelog = open(os.path.join(MGMT, "console.log"), "ab")
            t0 = time.time()
            cgdir = self.cg.create("central", MGMT_MEM_MB, MGMT_VCPUS) if self.cg else None
            self.mgmt_proc = await asyncio.create_subprocess_exec(
                *Cgroups.wrap(cgdir, [FIRECRACKER, "--api-sock", MGMT_API, "--config-file", cfg]),
                stdin=subprocess.DEVNULL, stdout=consolelog, stderr=subprocess.STDOUT, start_new_session=True)
            log(f"central command VM started (pid {self.mgmt_proc.pid})")
            rc = await self.mgmt_proc.wait()
            consolelog.close()
            Cgroups.remove(cgdir)
            if self.stopping:
                break
            log(f"central command VM exited ({rc}); restarting in {backoff}s")
            await asyncio.sleep(backoff)
            backoff = 2 if time.time() - t0 > 60 else min(backoff * 2, 60)

    async def mgmt_stop(self):
        p = self.mgmt_proc
        if not p or p.returncode is not None:
            return
        try:  # clean stop: Ctrl+Alt+Del -> guest init unmounts /data and powers off
            await self.api_put(MGMT_API, "/actions", {"action_type": "SendCtrlAltDel"})
            await asyncio.wait_for(p.wait(), 15)
            log("central command VM stopped cleanly")
        except Exception:
            p.kill()
            log("central command VM killed")

    async def serve(self):
        os.makedirs(RT, mode=0o700, exist_ok=True)
        os.chmod(RT, 0o700)
        for d in (INSTANCES, ARTIFACTS, JOBS):
            os.makedirs(d, mode=0o700, exist_ok=True)
        missing = [p for p in (FIRECRACKER, KERNEL, MGMT_ROOTFS) if not os.path.exists(p)]
        if missing:
            sys.exit(f"bt-supervisor: missing {', '.join(missing)}. Run ./onboard.sh in the box-turtle folder.")
        if not os.access("/dev/kvm", os.R_OK | os.W_OK):
            sys.exit("bt-supervisor: /dev/kvm is missing or not usable by this user. See docs/troubleshooting.md.")
        self.lockfd = os.open(os.path.join(RT, "supervisor.lock"), os.O_WRONLY | os.O_CREAT, 0o600)
        try:
            fcntl.flock(self.lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("bt-supervisor: another supervisor is already running")
        sweep_stale()
        os.makedirs(btext.SOCK_DIR, mode=0o700, exist_ok=True)
        await asyncio.to_thread(start_workers)
        self.cg = Cgroups()
        if not tap_slots():
            log("warning: no bt-tapN network devices; turtles cannot start. Run ./onboard.sh.")
        if os.path.exists(CONTROL):
            os.unlink(CONTROL)
        control = await asyncio.start_unix_server(self.handle_control, path=CONTROL, limit=32 * 1024 * 1024)  # launch lines carry files
        os.chmod(CONTROL, 0o600)
        try:
            relay = await asyncio.start_server(self.handle_relay, *RELAY)
        except OSError as e:
            sys.exit(f"bt-supervisor: cannot listen on {RELAY[0]}:{RELAY[1]} ({e.strerror}). Is another program using it?")
        log(f"relay on http://{RELAY[0]}:{RELAY[1]}  (sign-in address: {os.path.join(MGMT, 'app-url')}); "
            f"memory budget {self.budget_mb()} MB, limits {self.limits}")
        loop = asyncio.get_running_loop()
        done = asyncio.Event()
        for s in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(s, done.set)
        mgmt = asyncio.create_task(self.mgmt_loop())
        asyncio.create_task(self.expire())
        asyncio.create_task(self.idle_loop())
        asyncio.create_task(self.gitlab_rotation_loop())
        await done.wait()
        log("shutting down")
        self.stopping = True
        relay.close()
        await asyncio.gather(*(self.stop(t.id) for t in list(self.turtles.values()) if t.ended is None))
        await self.mgmt_stop()
        control.close()
        await asyncio.wait([mgmt], timeout=5)

    async def expire(self):
        while True:
            await asyncio.sleep(600)
            now = time.time() * 1000
            for tid, t in list(self.turtles.items()):
                if t.ended and now - t.ended > LIMITS["keep_unfetched_s"] * 1000:
                    del self.turtles[tid]


def call(req_json):
    async def go():
        r, w = await asyncio.open_unix_connection(CONTROL, limit=64 * 1024 * 1024)
        w.write(req_json.encode() + b"\n")
        await w.drain()
        print((await r.readline()).decode().rstrip())
        w.close()
    asyncio.run(go())


def selftest_cli():
    async def go():
        r, w = await asyncio.open_unix_connection(CONTROL, limit=64 * 1024 * 1024)
        w.write(b'{"op":"selftest"}\n')
        await w.drain()
        resp = json.loads(await r.readline())
        w.close()
        return resp
    try:
        resp = asyncio.run(go())
    except (FileNotFoundError, ConnectionRefusedError):
        sys.exit("self-test: the supervisor is not running (systemctl --user status bt-supervisor)")
    for c in resp.get("checks", []):
        mark = {True: "PASS", False: "FAIL", None: "SKIP"}[c["pass"]]
        print(f"  {mark}  {c['name']}: {c['detail']}")
    if resp.get("error"):
        print(f"  FAIL  {resp['error']}")
    sys.exit(0 if resp.get("ok") else 1)


def ext_cli(args):
    """Install and manage extensions from the host (ADR 0034; owner, 2026-12-16). Works on the host's files
    directly, never through the control socket, so central command can't install anything."""
    try:
        if args[:1] == ["install"] and len(args) in (2, 3) and args[2:] in ([], ["--approve"]):
            r = btext.install(args[1], approve=args[2:] == ["--approve"])
            what = {"installed": "installed (disabled: enable it, then grant it to a profile)", "unchanged": "already installed",
                    "updated": f"updated from {r.get('from')}"}[r["action"]]
            print(f"{r['id']} {r['release']}: {what}")
            for x in r.get("widening") or []:
                print(f"  you approved: {x}")
            if r.get("worker"):
                print(f"  worker: {r['worker']}")
        elif args == ["list"]:
            exts = btext.list_public()
            for e in exts:
                print(f"{e['id']:<24} {e.get('release') or '?':<12} {e.get('kind', '?'):<8} {'enabled' if e['enabled'] else 'disabled':<9}"
                      f"{' worker ' + e['worker'] if e.get('worker') else ''}{' ' + e['error'] if e.get('error') else ''}")
            if not exts:
                print("no extensions installed")
        elif len(args) == 2 and args[0] in ("enable", "disable"):
            r = btext.set_enabled(args[1], args[0] == "enable")
            print(f"{r['id']}: {'enabled' if r['enabled'] else 'disabled'}{' (worker: ' + r['worker'] + ')' if r['worker'] else ''}")
        elif len(args) == 2 and args[0] == "remove":
            btext.remove(args[1])
            print(f"{args[1]}: removed (its data and credentials folders are kept)")
        else:
            print("usage: bt-supervisor.py ext install FOLDER [--approve] | list | enable ID | disable ID | remove ID", file=sys.stderr)
            return 2
    except btext.ExtError as e:
        print(f"bt-supervisor ext: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:2] == ["run"]:
        asyncio.run(Supervisor().serve())
    elif sys.argv[1:2] == ["call"] and len(sys.argv) == 3:
        call(sys.argv[2])
    elif sys.argv[1:] == ["selftest"]:
        selftest_cli()
    elif sys.argv[1:2] == ["ext"]:
        sys.exit(ext_cli(sys.argv[2:]))
    else:
        print(__doc__.strip().split("\n\n")[1], file=sys.stderr)
        sys.exit(2)
