#!/usr/bin/env python3
"""bt-supervisor.py: Box Turtle host supervisor. Python standard library only, no root.

Runs on the host as the user (systemd --user). It:
  * keeps the persistent management microVM running (no network device; vsock only);
  * relays the browser:  http://127.0.0.1:8770  ->  management VM vsock port 8080  (web app);
  * serves a small control API to the management VM on vsock port 1024 (host side: <uds_path>_1024):
      list | launch | stop | attach | result | cred_status | github_status | login_start | selftest
      (one JSON line in, one JSON line out; attach then switches the connection to a raw console byte stream)
  * launches ephemeral turtle microVMs (one per free bt-tapN slot) with an access token only (ADR 0009);
  * never gives a refresh token to any VM, and gives the management VM no credentials at all.

  python3 -I bt-supervisor.py run                 # run in the foreground (what the systemd unit does)
  python3 -I bt-supervisor.py call '{"op":"list"}' # talk to the control API from the host
  python3 -I bt-supervisor.py selftest            # boot a turtle, check the model answers and the network rules

Installed and started by onboard.sh. See docs/host-interface.md.
"""
import asyncio, base64, glob, importlib.util, io, json, os, pty, re, secrets, shutil, signal, socket, subprocess, \
    sys, tarfile, tempfile, time, tty, fcntl

API_VERSION = 1

HERE = os.path.dirname(os.path.abspath(__file__))
BT_HOME = os.environ.get("BT_HOME") or os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "box-turtle")
RT = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "box-turtle")
FIRECRACKER = os.path.join(BT_HOME, "runtime/firecracker/firecracker")
KERNEL = os.path.join(BT_HOME, "runtime/kernel/vmlinux")  # symlink to the pinned kernel (onboard.sh)
TURTLES = os.path.join(BT_HOME, "turtles")
MGMT = os.path.join(BT_HOME, "mgmt")
MGMT_ROOTFS, MGMT_DATA = os.path.join(MGMT, "rootfs.ext4"), os.path.join(MGMT, "data.ext4")
MGMT_VSOCK, MGMT_API = os.path.join(RT, "mgmt.vsock"), os.path.join(RT, "mgmt.api")
CONTROL = MGMT_VSOCK + "_1024"
RELAY = ("127.0.0.1", int(os.environ.get("BT_PORT", "8770")))
BT_CRED = os.environ.get("BT_CRED") or os.path.join(HERE, "bt-cred.py")
BT_GITHUB = os.environ.get("BT_GITHUB") or os.path.join(HERE, "bt-github.py")

MGMT_MEM_MB, MGMT_VCPUS = 384, 2
LIMITS = dict(mem_min=128, mem_max=1024, task_max=20000, files_max=50, files_bytes=10 * 1024 * 1024,
              console_max=1024 * 1024, ring_max=128 * 1024, tar_max=20 * 1024 * 1024, keep_unfetched_s=24 * 3600,
              prompt_max=100_000, profile_name_max=60, token_min_interval_s=30, token_min_minutes=20)
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
FILE_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$")
ID_RE = re.compile(r"^[a-z0-9-]{1,40}$")


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


btcred = load_module("btcred", BT_CRED)
btgithub = load_module("btgithub", BT_GITHUB)


def run(*cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def make_disk(path, label, src_dir, size):
    open(path, "w").close()
    run("mkfs.ext4", "-q", "-F", "-L", label, "-d", src_dir, path, size)


def tap_slots():
    return sorted(int(n[6:]) for n in os.listdir("/sys/class/net") if re.fullmatch(r"bt-tap\d+", n))


def turtle_names():
    if not os.path.isdir(TURTLES):
        return []
    return sorted(n for n in os.listdir(TURTLES) if NAME_RE.match(n) and os.path.isfile(os.path.join(TURTLES, n, "rootfs.ext4")))


def host_memory():
    """MemTotal and MemAvailable in MB."""
    info = {}
    with open("/proc/meminfo") as fh:
        for line in fh:
            k, v = line.split(":", 1)
            info[k] = int(v.split()[0]) // 1024
    return {"mem_total_mb": info.get("MemTotal"), "mem_available_mb": info.get("MemAvailable")}


def sweep_stale():
    """Remove per-run files left in the runtime folder by a supervisor that stopped without cleaning up."""
    n = 0
    for pat in ("work-*.ext4", "secrets-*.ext4", "vm-*.json", "tv-*.sock*", "token-*", "signin-*"):
        for p in glob.glob(os.path.join(RT, pat)):
            os.unlink(p)
            n += 1
    for pat in ("stage-*", "harvest-*", "tmp*"):
        for p in glob.glob(os.path.join(RT, pat)):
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


class Turtle:
    def __init__(self, tid, turtle, mode, slot, lockfd):
        self.id, self.turtle, self.mode, self.slot, self.lockfd = tid, turtle, mode, slot, lockfd
        self.started, self.ended, self.proc, self.master = int(time.time() * 1000), None, None, None
        self.console, self.ring, self.clients = bytearray(), bytearray(), set()
        self.files, self.tar, self.note = [], None, None
        self.paths = []
        self.profile, self.profile_name = None, None
        self.token_server, self.token_last = None, 0.0
        self.github, self.gh_server, self.gh_last = None, None, 0.0
        self.probe_server = None

    def feed(self, data):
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
        return {"id": self.id, "turtle": self.turtle, "mode": self.mode, "slot": self.slot,
                "started": self.started, "ended": self.ended, "profile": self.profile, "profile_name": self.profile_name,
                "github": self.github}


class Supervisor:
    def __init__(self):
        self.turtles = {}
        self.stopping = False
        self.mgmt_proc = None

    # ---------------- turtle VMs ----------------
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

    async def launch(self, req, netcheck=None):
        """Start a turtle VM. netcheck (self-test only, never from the control API): list of "ip:port" targets the
        guest tries to connect to; "HOST" is replaced by this slot's host-side tap address."""
        turtle = req.get("turtle") or "pi-base"
        mode = req.get("mode")
        if turtle not in turtle_names():
            return {"ok": False, "error": f"unknown turtle {turtle!r}"}
        if mode not in ("job", "interactive", "login"):
            return {"ok": False, "error": "mode must be job or interactive"}
        mem = req.get("mem_mb") or 256
        if not isinstance(mem, int) or not LIMITS["mem_min"] <= mem <= LIMITS["mem_max"]:
            return {"ok": False, "error": f"mem_mb must be {LIMITS['mem_min']}..{LIMITS['mem_max']}"}
        rows, cols = req.get("rows") or 24, req.get("cols") or 80
        if not (isinstance(rows, int) and isinstance(cols, int) and 5 <= rows <= 300 and 20 <= cols <= 500):
            return {"ok": False, "error": "bad terminal size"}
        task = req.get("task") or ""
        files = req.get("files") or []
        profile = req.get("profile")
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
            for t in self.turtles.values():
                if t.profile == pid and t.ended is None:
                    return {"ok": False, "error": f"profile {pname!r} is already running", "running_id": t.id}
            gh = profile.get("github")
            if gh:
                if not isinstance(gh, dict) or gh.get("access") not in ("read", "write"):
                    return {"ok": False, "error": "github access must be read or write"}
                try:
                    gh = {"repos": btgithub.check_repos(gh.get("repos")), "access": gh["access"]}
                except btgithub.GitHubError as e:
                    return {"ok": False, "error": f"GitHub: {e}"}
            profile = {**profile, "github": gh or None}
        if mode == "job" and (not isinstance(task, str) or not task.strip() or len(task) > LIMITS["task_max"]):
            return {"ok": False, "error": f"a job needs a task of 1..{LIMITS['task_max']} characters"}
        if mode == "job" or profile is not None:
            if not isinstance(files, list) or len(files) > LIMITS["files_max"]:
                return {"ok": False, "error": "too many files"}
            decoded, total = [], 0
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
        slot, lockfd = self.take_slot()
        if slot is None:
            return {"ok": False, "error": "all slots are in use; stop a turtle first"}
        tid = f"{turtle[:12]}-{secrets.token_hex(3)}"
        t = Turtle(tid, turtle, mode, slot, lockfd)
        stage = tempfile.mkdtemp(dir=RT, prefix=f"stage-{tid}-")
        try:
            sdir, wdir = os.path.join(stage, "secrets"), os.path.join(stage, "work")
            os.makedirs(sdir), os.makedirs(wdir)
            if mode != "login":
                try:
                    await asyncio.to_thread(btcred.cmd_issue, os.path.join(sdir, "auth.json"), 45)
                except btcred.CredError as e:
                    raise RuntimeError("not signed in: use the Sign-in page first" if e.code == 3 else f"credentials: {e}")
            seed = os.path.join(TURTLES, turtle, "work-seed")
            if os.path.isdir(seed):
                shutil.copytree(seed, wdir, dirs_exist_ok=True)
            if mode == "job":
                with open(os.path.join(wdir, "task.txt"), "w") as fh:
                    fh.write(task + "\n")
            for name, data in decoded:
                with open(os.path.join(wdir, name), "wb") as fh:
                    fh.write(data)
            if profile is not None:
                t.profile, t.profile_name = profile["id"], profile["name"]
                for k, fname in (("append_system", "APPEND_SYSTEM.md"), ("agents_md", "AGENTS.md")):
                    if (profile.get(k) or "").strip():
                        with open(os.path.join(sdir, fname), "w") as fh:
                            fh.write(profile[k])
                if profile.get("github"):
                    gh = profile["github"]
                    try:
                        tok = await asyncio.to_thread(btgithub.mint, gh["repos"], gh["access"])
                        ident = btgithub.identity()
                    except btgithub.GitHubError as e:
                        raise RuntimeError(f"GitHub: {e}")
                    t.github = gh
                    with open(os.path.join(sdir, "github-token"), "w") as fh:
                        fh.write(tok["token"])
                    with open(os.path.join(sdir, "github-repos"), "w") as fh:
                        fh.write("\n".join(gh["repos"]) + "\n")
                    with open(os.path.join(sdir, "gitconfig"), "w") as fh:
                        fh.write(f"[user]\n\tname = {ident['name']}\n\temail = {ident['email']}\n"
                                 "[credential \"https://github.com\"]\n\thelper = bt\n"
                                 "[init]\n\tdefaultBranch = main\n[push]\n\tautoSetupRemote = true\n")
            t.work = os.path.join(RT, f"work-{tid}.ext4")
            t.secrets = os.path.join(RT, f"secrets-{tid}.ext4")
            t.cfg = os.path.join(RT, f"vm-{tid}.json")
            t.vsock = os.path.join(RT, f"tv-{tid}.sock")
            t.paths = [t.work, t.secrets, t.cfg, t.vsock, t.vsock + "_1025", t.vsock + "_1026"]
            if netcheck:  # a listener on the host's side of this tap; the firewall must keep the guest out
                t.probe_server = await asyncio.start_server(lambda r, w: w.close(), f"10.200.{slot}.1", 0)
                port = t.probe_server.sockets[0].getsockname()[1]
                netcheck = [x.replace("HOST", f"10.200.{slot}.1:{port}") for x in netcheck]
            await asyncio.to_thread(make_disk, t.secrets, "bt-secrets", sdir, "4M")
            await asyncio.to_thread(make_disk, t.work, "bt-work", wdir, "64M")
        except Exception as e:
            self.cleanup(t)
            return {"ok": False, "error": str(e)}
        finally:
            shutil.rmtree(stage, ignore_errors=True)
        bt_mode = "job" if mode == "job" else "interactive"
        bt_cred = "login" if mode == "login" else "inject"
        cfg = {
            "boot-source": {"kernel_image_path": KERNEL, "boot_args":
                f"console=ttyS0 reboot=k panic=1 pci=off quiet ip=10.200.{slot}.2::10.200.{slot}.1:255.255.255.252::eth0:off "
                f"bt_dns=8.8.8.8 bt_mode={bt_mode} bt_cred={bt_cred} bt_tokens={int(mode != 'login')} "
                f"bt_rows={rows} bt_cols={cols} init=/init-turtle.sh"
                + (f" bt_netcheck={','.join(netcheck)}" if netcheck else "")},
            "drives": [
                {"drive_id": "rootfs", "path_on_host": os.path.join(TURTLES, turtle, "rootfs.ext4"), "is_root_device": True, "is_read_only": True},
                {"drive_id": "work", "path_on_host": t.work, "is_root_device": False, "is_read_only": False},
                {"drive_id": "secrets", "path_on_host": t.secrets, "is_root_device": False, "is_read_only": mode != "login"},
            ],
            "network-interfaces": [{"iface_id": "eth0", "guest_mac": f"06:00:AC:10:{slot:02x}:02", "host_dev_name": f"bt-tap{slot}"}],
            "machine-config": {"vcpu_count": 2, "mem_size_mib": mem},
        }
        if mode != "login":
            # Token-only channel: this VM's own vsock socket; the host answers only port 1025 with an access-token-only
            # auth.json. The management API (mgmt.vsock_1024) is a different socket this VM cannot reach.
            cfg["vsock"] = {"guest_cid": 3, "uds_path": t.vsock}
            t.token_server = await asyncio.start_unix_server(lambda r, w, t=t: self.handle_token(t, r, w), path=t.vsock + "_1025")
            os.chmod(t.vsock + "_1025", 0o600)
            if t.github:  # port 1026: GitHub token for this turtle's repositories only
                t.gh_server = await asyncio.start_unix_server(lambda r, w, t=t: self.handle_gh_token(t, r, w), path=t.vsock + "_1026")
                os.chmod(t.vsock + "_1026", 0o600)
        with open(os.open(t.cfg, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
            json.dump(cfg, fh)
        argv = [FIRECRACKER, "--no-api", "--config-file", t.cfg]
        loop = asyncio.get_running_loop()
        if mode == "job":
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
            loop.add_reader(master, self.pump_pty, t)
        self.turtles[tid] = t
        asyncio.create_task(self.watch(t))
        log(f"launched {tid} ({mode}, {turtle}, slot {slot}, {mem} MB{', profile ' + t.profile if t.profile else ''})")
        return {"ok": True, "id": tid, "slot": slot}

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
                await asyncio.to_thread(btcred.cmd_issue, tmp, LIMITS["token_min_minutes"])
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

    async def handle_gh_token(self, t, reader, writer):
        """Answer a turtle's GitHub token request: a token limited to the turtle's own repositories and access."""
        try:
            now = time.time()
            if t.ended is not None or not t.github or now - t.gh_last < LIMITS["token_min_interval_s"]:
                return
            t.gh_last = now
            try:
                tok = await asyncio.to_thread(btgithub.mint, t.github["repos"], t.github["access"])
                writer.write(tok["token"].encode())
                await writer.drain()
            except btgithub.GitHubError as e:
                log(f"GitHub token request from {t.id} failed: {e}")
        except Exception as e:
            log(f"GitHub token channel error ({t.id}): {e!r}")
        finally:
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
        try:
            if t.mode == "login":
                t.note = await asyncio.to_thread(self.harvest_login, t)
            else:
                await asyncio.to_thread(self.harvest_work, t)
        except Exception as e:
            t.note = f"could not collect results: {e}"
        for w in list(t.clients):
            try:
                w.close()
            except Exception:
                pass
        t.clients.clear()
        self.cleanup(t)
        log(f"stopped {t.id} (firecracker exit {rc}){' - ' + t.note if t.note else ''}")

    def harvest_work(self, t):
        out = tempfile.mkdtemp(dir=RT, prefix=f"harvest-{t.id}-")
        try:
            ls = subprocess.run(["debugfs", "-R", "ls -p /", t.work], capture_output=True, text=True).stdout
            for name in [l.split("/")[5] for l in ls.splitlines() if l.count("/") >= 6]:
                if name in (".", "..", "lost+found", ""):
                    continue
                subprocess.run(["debugfs", "-R", f"rdump /{name} {out}", t.work], capture_output=True)
            buf, size = io.BytesIO(), 0
            with tarfile.open(fileobj=buf, mode="w") as tf:
                for root, dirs, fnames in os.walk(out):
                    for fn in sorted(fnames):
                        p = os.path.join(root, fn)
                        rel = os.path.relpath(p, out)
                        size += os.path.getsize(p)
                        if size > LIMITS["tar_max"]:
                            t.note = "output files over 20 MB; not all were kept"
                            break
                        tf.add(p, arcname=rel)
                        t.files.append(rel)
            t.tar = buf.getvalue() if t.files else None
        finally:
            shutil.rmtree(out, ignore_errors=True)

    def harvest_login(self, t):
        got = subprocess.run(["debugfs", "-R", "cat /auth.json", t.secrets], capture_output=True).stdout
        try:
            empty = not json.loads(got or b"{}")
        except ValueError:
            empty = False
        if empty:
            return "no sign-in was made"
        fd, tmp = tempfile.mkstemp(dir=RT, prefix="signin-")
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(got)
            btcred.cmd_import(tmp)
            return "sign-in stored on the host"
        except btcred.CredError as e:
            return f"sign-in not stored: {e}"
        finally:
            os.unlink(tmp)

    def cleanup(self, t):
        for attr in ("token_server", "gh_server", "probe_server"):
            srv = getattr(t, attr)
            if srv is not None:
                srv.close()
                setattr(t, attr, None)
        for p in t.paths:
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass
        if t.lockfd is not None:
            os.close(t.lockfd)
            t.lockfd = None

    def result(self, tid):
        t = self.turtles.get(tid)
        if not t:
            return {"ok": False, "error": "unknown id (already collected or expired)"}
        if t.ended is None:
            return {"ok": True, "done": False}
        text = t.console.decode("utf-8", "replace").replace("\r", "")
        answer = "\n".join(l[8:] for l in text.splitlines() if l.startswith("BT-OUT: "))
        m = re.search(r"BT: job exit=(\d+)", text)
        del self.turtles[tid]
        return {"ok": True, "done": True, "mode": t.mode, "ended": t.ended,
                "exit_code": int(m.group(1)) if m else None, "answer": answer if t.mode == "job" else None,
                "console": text[-200_000:], "files": t.files, "note": t.note,
                "tar_b64": base64.b64encode(t.tar).decode() if t.tar else None}

    async def stop(self, tid):
        t = self.turtles.get(tid)
        if not t or t.ended is not None:
            return {"ok": False, "error": "not running"}
        t.proc.terminate()
        try:
            await asyncio.wait_for(t.proc.wait(), 5)
        except asyncio.TimeoutError:
            t.proc.kill()
        return {"ok": True}

    async def selftest(self):
        """Boot a job turtle with a fixed one-line task. Checks: the model answers through the subscription; the
        guest reaches the internet; it cannot reach this host or the local network."""
        checks = []
        lan = None
        gw = await asyncio.to_thread(default_gateway)
        if gw:
            for port in (53, 80, 443):
                if await asyncio.to_thread(tcp_open, gw, port):
                    lan = f"{gw}:{port}"
                    break
        targets = ["1.1.1.1:443", "HOST"] + ([lan] if lan else [])
        r = await self.launch({"turtle": "pi-base", "mode": "job", "mem_mb": 256,
                               "task": "Reply with the single word OK and nothing else."}, netcheck=targets)
        if not r.get("ok"):
            return {"ok": False, "error": r.get("error"), "checks": checks}
        t = self.turtles[r["id"]]
        try:
            await asyncio.wait_for(t.proc.wait(), 180)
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

    # ---------------- control API (from the management VM) ----------------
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
            if op == "list":
                resp = {"ok": True, "turtles": turtle_names(),
                        "vms": [t.summary() for t in self.turtles.values() if t.ended is None],
                        "slots": {"total": len(tap_slots()), "free": self.free_slots()},
                        "api": API_VERSION, "host": host_memory()}
            elif op == "launch":
                resp = await self.launch({k: req.get(k) for k in ("turtle", "mode", "task", "files", "mem_mb", "rows", "cols", "profile")} | {"mode": req.get("mode") if req.get("mode") in ("job", "interactive") else None})
            elif op == "login_start":
                resp = await self.launch({"turtle": "pi-base", "mode": "login", "rows": req.get("rows"), "cols": req.get("cols")})
            elif op == "stop" and isinstance(req.get("id"), str):
                resp = await self.stop(req["id"])
            elif op == "result" and isinstance(req.get("id"), str):
                resp = self.result(req["id"])
            elif op == "selftest":
                resp = await self.selftest()
            elif op == "github_status":
                try:
                    resp = {"ok": True, **(await asyncio.to_thread(btgithub.status_info))}
                except btgithub.GitHubError as e:
                    resp = {"ok": False, "error": str(e)}
            elif op == "cred_status":
                try:
                    resp = {"ok": True, **btcred.status_info()}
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
        writer.write(b'{"ok": true}\n' + bytes(t.ring))
        t.clients.add(writer)
        try:
            while True:
                data = await reader.read(4096)
                if not data or t.master is None:
                    break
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
                raise ConnectionError("management VM not ready")
        except Exception:
            cwriter.write(b"HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n"
                          b"The Box Turtle management VM is starting. Reload in a few seconds.\n")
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

    # ---------------- management VM ----------------
    def mgmt_prepare(self):
        os.makedirs(MGMT, mode=0o700, exist_ok=True)
        tok_path = os.path.join(MGMT, "app-token")
        if not os.path.exists(tok_path):
            with open(os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as fh:
                fh.write(secrets.token_urlsafe(32))
        token = open(tok_path).read().strip()
        with open(os.open(os.path.join(MGMT, "app-url"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
            fh.write(f"http://{RELAY[0]}:{RELAY[1]}/login?token={token}\n")
        if not os.path.exists(MGMT_DATA):
            empty = tempfile.mkdtemp(dir=RT)
            make_disk(MGMT_DATA, "bt-mgmt-data", empty, "1G")
            os.rmdir(empty)
            log(f"created management data disk {MGMT_DATA}")
        cfg = {
            "boot-source": {"kernel_image_path": KERNEL, "boot_args":
                f"console=ttyS0 reboot=k panic=1 pci=off quiet init=/mgmt-init.sh bt_app_token={token}"},
            "drives": [
                {"drive_id": "rootfs", "path_on_host": MGMT_ROOTFS, "is_root_device": True, "is_read_only": True},
                {"drive_id": "data", "path_on_host": MGMT_DATA, "is_root_device": False, "is_read_only": False},
            ],
            "vsock": {"guest_cid": 3, "uds_path": MGMT_VSOCK},
            "machine-config": {"vcpu_count": MGMT_VCPUS, "mem_size_mib": MGMT_MEM_MB},
        }  # no "network-interfaces": the management VM has no network device
        path = os.path.join(RT, "mgmt.json")
        with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
            json.dump(cfg, fh)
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
            self.mgmt_proc = await asyncio.create_subprocess_exec(
                FIRECRACKER, "--api-sock", MGMT_API, "--config-file", cfg,
                stdin=subprocess.DEVNULL, stdout=consolelog, stderr=subprocess.STDOUT, start_new_session=True)
            log(f"management VM started (pid {self.mgmt_proc.pid})")
            rc = await self.mgmt_proc.wait()
            consolelog.close()
            if self.stopping:
                break
            log(f"management VM exited ({rc}); restarting in {backoff}s")
            await asyncio.sleep(backoff)
            backoff = 2 if time.time() - t0 > 60 else min(backoff * 2, 60)

    async def mgmt_stop(self):
        p = self.mgmt_proc
        if not p or p.returncode is not None:
            return
        try:  # clean stop: Ctrl+Alt+Del -> guest init unmounts /data and powers off
            r, w = await asyncio.open_unix_connection(MGMT_API)
            body = b'{"action_type": "SendCtrlAltDel"}'
            w.write(b"PUT /actions HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
                    b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
            await w.drain()
            w.close()
            await asyncio.wait_for(p.wait(), 15)
            log("management VM stopped cleanly")
        except Exception:
            p.kill()
            log("management VM killed")

    async def serve(self):
        os.makedirs(RT, mode=0o700, exist_ok=True)
        os.chmod(RT, 0o700)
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
        log(f"relay on http://{RELAY[0]}:{RELAY[1]}  (sign-in address: {os.path.join(MGMT, 'app-url')})")
        loop = asyncio.get_running_loop()
        done = asyncio.Event()
        for s in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(s, done.set)
        mgmt = asyncio.create_task(self.mgmt_loop())
        asyncio.create_task(self.expire())
        await done.wait()
        log("shutting down")
        self.stopping = True
        relay.close()
        for t in list(self.turtles.values()):
            if t.ended is None:
                await self.stop(t.id)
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


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:2] == ["run"]:
        asyncio.run(Supervisor().serve())
    elif sys.argv[1:2] == ["call"] and len(sys.argv) == 3:
        call(sys.argv[2])
    elif sys.argv[1:] == ["selftest"]:
        selftest_cli()
    else:
        print(__doc__.strip().split("\n\n")[1], file=sys.stderr)
        sys.exit(2)
